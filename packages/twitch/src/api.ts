/**
 * Appels HTTP à Twitch : OAuth2 (`id.twitch.tv`) et API Helix (`api.twitch.tv`).
 *
 * L'App Access Token est géré ici : demandé au premier besoin, partagé entre les appels
 * simultanés, renouvelé avant son expiration (il ne se rafraîchit pas) et redemandé une fois
 * si Twitch répond 401. Aucun jeton n'est journalisé ni inclus dans un message d'erreur.
 */

import { systemClock, type Clock } from "@gamecore/server";
import { z } from "zod";
import { TWITCH_API, TWITCH_AUTH, type TwitchUser } from "./shared.js";

type Fetch = typeof globalThis.fetch;

export interface TwitchApiOptions {
  clientId: string;
  /** Secret de l'application : uniquement côté serveur, jamais dans le code du navigateur. */
  clientSecret: string;
  /** Adresses de Twitch (à changer uniquement pour les tests, vers un faux Twitch). */
  apiBase?: string;
  authBase?: string;
  fetch?: Fetch;
  /** Délai max d'un appel à Twitch (5 s par défaut). */
  timeoutMs?: number;
  clock?: Clock;
}

/** Erreur d'un échange avec Twitch : `status` est le code HTTP renvoyé par Twitch (502 s'il est injoignable). */
export class TwitchError extends Error {
  override readonly name = "TwitchError";
  readonly status: number;
  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}

export interface TwitchUserToken {
  accessToken: string;
  refreshToken: string | null;
  scopes: string[];
  expiresIn: number;
}

export interface TwitchChatSettings {
  /** Chat réservé aux emotes. */
  emoteMode: boolean;
  /** Chat réservé aux followers (depuis `followerMinutes`). */
  followerMode: boolean;
  followerMinutes: number | null;
  /** Chat réservé aux abonnés. */
  subscriberMode: boolean;
  slowMode: boolean;
  slowSeconds: number | null;
}

export interface TwitchStream {
  userId: string;
  title: string;
  viewerCount: number;
}

/** Ce qu'il est advenu d'un message envoyé : Twitch peut l'accepter sans le publier (AutoMod…). */
export interface SentMessage {
  sent: boolean;
  messageId: string | null;
  dropReason: string | null;
}

export interface Subscription {
  id: string;
  type: string;
  status: string;
  condition: Record<string, string>;
  conduitId: string | null;
}

const id = z.string().regex(/^\d{1,32}$/);
const tokenSchema = z.object({
  access_token: z.string().min(1).max(512),
  expires_in: z.number().int().nonnegative(),
  refresh_token: z.string().max(512).optional(),
  // Twitch renvoie un tableau, là où OAuth2 prévoit une chaîne : on accepte les deux.
  scope: z.union([z.array(z.string()), z.string().transform((s) => s.split(" ").filter(Boolean))]).optional(),
});
const page = <T extends z.ZodType>(item: T) =>
  z.object({ data: z.array(item), pagination: z.object({ cursor: z.string().optional() }).optional() });
const userSchema = z.object({
  id,
  login: z.string().min(1).max(64),
  display_name: z.string().max(64),
  profile_image_url: z.string().max(512).optional(),
});
const subscriptionSchema = z.object({
  id: z.string(),
  type: z.string(),
  status: z.string(),
  condition: z.record(z.string(), z.string()),
  transport: z.object({ conduit_id: z.string().optional() }),
});
const settingsSchema = z.object({
  emote_mode: z.boolean(),
  follower_mode: z.boolean(),
  follower_mode_duration: z.number().nullable().optional(),
  subscriber_mode: z.boolean(),
  slow_mode: z.boolean(),
  slow_mode_wait_time: z.number().nullable().optional(),
});

const UNREACHABLE = "Twitch ne répond pas, réessaie dans un instant.";
const UNEXPECTED = "Réponse inattendue de Twitch.";
/** L'App Access Token est renouvelé avant son expiration réelle. */
const TOKEN_MARGIN_MS = 10 * 60_000;
/** Nombre max d'identifiants par appel à Get Users et Get Streams. */
const BATCH = 100;

export type TwitchApi = ReturnType<typeof createTwitchApi>;

export function createTwitchApi(options: TwitchApiOptions) {
  const apiBase = options.apiBase ?? TWITCH_API;
  const authBase = options.authBase ?? TWITCH_AUTH;
  const clock = options.clock ?? systemClock;
  let appToken: { value: string; renewAt: number } | null = null;
  let pendingToken: Promise<string> | null = null;

  async function call(url: string, init: RequestInit): Promise<Response> {
    try {
      return await (options.fetch ?? globalThis.fetch)(url, {
        ...init,
        signal: AbortSignal.timeout(options.timeoutMs ?? 5000),
      });
    } catch {
      throw new TwitchError(502, UNREACHABLE);
    }
  }

  async function read<T>(res: Response, schema: z.ZodType<T>): Promise<T> {
    const parsed = schema.safeParse(await res.json().catch(() => null));
    if (!parsed.success) throw new TwitchError(502, UNEXPECTED);
    return parsed.data;
  }

  async function requestToken(params: Record<string, string>) {
    const res = await call(`${authBase}/token`, {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        client_id: options.clientId,
        client_secret: options.clientSecret,
        ...params,
      }),
    });
    if (res.status >= 500) throw new TwitchError(502, UNREACHABLE);
    if (!res.ok) throw new TwitchError(401, "Twitch a refusé l'autorisation (code invalide ou expiré).");
    return read(res, tokenSchema);
  }

  /** App Access Token en cours de validité (un seul appel à Twitch, même demandé dix fois en même temps). */
  async function getAppToken(): Promise<string> {
    if (appToken && clock.now() < appToken.renewAt) return appToken.value;
    pendingToken ??= requestToken({ grant_type: "client_credentials" })
      .then((t) => {
        const life = t.expires_in * 1000;
        appToken = {
          value: t.access_token,
          renewAt: clock.now() + Math.max(life - TOKEN_MARGIN_MS, life / 2),
        };
        return t.access_token;
      })
      .finally(() => (pendingToken = null));
    return pendingToken;
  }

  /** Appel à Helix. Sans `userToken`, au nom de l'application. */
  async function helix(
    method: string,
    path: string,
    init: { query?: Record<string, string | string[]>; body?: unknown; userToken?: string } = {},
  ): Promise<Response> {
    const query = new URLSearchParams();
    for (const [key, value] of Object.entries(init.query ?? {})) {
      for (const v of Array.isArray(value) ? value : [value]) query.append(key, v);
    }
    const url = `${apiBase}${path}${query.size > 0 ? `?${query}` : ""}`;
    const send = (token: string) =>
      call(url, {
        method,
        headers: {
          Authorization: `Bearer ${token}`,
          "Client-Id": options.clientId,
          ...(init.body !== undefined ? { "Content-Type": "application/json" } : {}),
        },
        body: init.body !== undefined ? JSON.stringify(init.body) : undefined,
      });
    if (init.userToken !== undefined) return ok(await send(init.userToken));
    const token = await getAppToken();
    const res = await send(token);
    if (res.status !== 401) return ok(res);
    // Jeton révoqué avant l'heure : on en redemande un, une seule fois.
    if (appToken?.value === token) appToken = null;
    return ok(await send(await getAppToken()));
  }

  async function ok(res: Response): Promise<Response> {
    if (res.ok) return res;
    if (res.status >= 500) throw new TwitchError(502, UNREACHABLE);
    // Message technique de Twitch (« subscription already exists »…) : utile aux journaux du serveur.
    const body = (await res.json().catch(() => null)) as { message?: unknown } | null;
    const reason = typeof body?.message === "string" ? ` : ${body.message.slice(0, 200)}` : "";
    throw new TwitchError(res.status, `Twitch a refusé la demande (${res.status})${reason}`);
  }

  const toUser = (u: z.infer<typeof userSchema>): TwitchUser => ({
    id: u.id,
    login: u.login,
    displayName: u.display_name.trim() || u.login,
    avatarUrl: u.profile_image_url || null,
  });

  async function batched<T>(
    ids: readonly string[],
    fetchPage: (ids: string[]) => Promise<T[]>,
  ): Promise<T[]> {
    const unique = [...new Set(ids)];
    const out: T[] = [];
    for (let i = 0; i < unique.length; i += BATCH) out.push(...(await fetchPage(unique.slice(i, i + BATCH))));
    return out;
  }

  return {
    clientId: options.clientId,
    getAppToken,

    // --- OAuth2 -------------------------------------------------------------------

    /** Page d'autorisation où envoyer le navigateur. `state` doit être lié à sa session. */
    authorizeUrl(params: {
      redirectUri: string;
      scopes: readonly string[];
      state: string;
      /** Défi PKCE (S256), voir `createTwitchLogin`. */
      codeChallenge?: string;
      /** Redemander l'accord, pour laisser choisir un autre compte (compte du bot…). */
      forceVerify?: boolean;
    }): string {
      const query = new URLSearchParams({
        response_type: "code",
        client_id: options.clientId,
        redirect_uri: params.redirectUri,
        scope: params.scopes.join(" "),
        state: params.state,
      });
      if (params.codeChallenge) {
        query.set("code_challenge", params.codeChallenge);
        query.set("code_challenge_method", "S256");
      }
      if (params.forceVerify) query.set("force_verify", "true");
      return `${authBase}/authorize?${query}`;
    },

    async exchangeCode(code: string, redirectUri: string, codeVerifier?: string): Promise<TwitchUserToken> {
      const t = await requestToken({
        grant_type: "authorization_code",
        code,
        redirect_uri: redirectUri,
        ...(codeVerifier ? { code_verifier: codeVerifier } : {}),
      });
      return {
        accessToken: t.access_token,
        refreshToken: t.refresh_token ?? null,
        scopes: t.scope ?? [],
        expiresIn: t.expires_in,
      };
    },

    /** Révoque un jeton dont on n'a plus besoin (sans retirer l'autorisation accordée). */
    async revokeToken(token: string): Promise<void> {
      const res = await call(`${authBase}/revoke`, {
        method: "POST",
        headers: { "Content-Type": "application/x-www-form-urlencoded" },
        body: new URLSearchParams({ client_id: options.clientId, token }),
      });
      // 400 : jeton déjà invalide, c'est le résultat voulu.
      if (!res.ok && res.status !== 400) throw new TwitchError(502, UNREACHABLE);
    },

    // --- Utilisateurs et chaînes -----------------------------------------------------

    /** L'utilisateur à qui appartient ce jeton. */
    async getTokenUser(userToken: string): Promise<TwitchUser> {
      const { data } = await read(await helix("GET", "/users", { userToken }), page(userSchema));
      if (!data[0]) throw new TwitchError(502, UNEXPECTED);
      return toUser(data[0]);
    },

    getUsers(ids: readonly string[]): Promise<TwitchUser[]> {
      return batched(ids, async (id) =>
        (await read(await helix("GET", "/users", { query: { id } }), page(userSchema))).data.map(toUser),
      );
    },

    /** Un compte à partir de son pseudo Twitch, ou `null`. */
    async getUserByLogin(login: string): Promise<TwitchUser | null> {
      if (!/^\w{1,25}$/.test(login)) return null;
      const res = await helix("GET", "/users", { query: { login: login.toLowerCase() } });
      const { data } = await read(res, page(userSchema));
      return data[0] ? toUser(data[0]) : null;
    },

    /** Parmi ces chaînes, celles qui sont en direct. */
    getStreams(userIds: readonly string[]): Promise<TwitchStream[]> {
      const schema = page(z.object({ user_id: id, title: z.string(), viewer_count: z.number() }));
      return batched(userIds, async (user_id) => {
        const res = await helix("GET", "/streams", { query: { user_id, first: "100" } });
        return (await read(res, schema)).data.map((s) => ({
          userId: s.user_id,
          title: s.title,
          viewerCount: s.viewer_count,
        }));
      });
    },

    /** Identifiants des chaînes que modère cet utilisateur (scope `user:read:moderated_channels`). */
    async getModeratedChannels(userToken: string, userId: string): Promise<string[]> {
      const schema = page(z.object({ broadcaster_id: id }));
      const out: string[] = [];
      let after: string | undefined;
      // Borne de sécurité : 50 pages de 100 chaînes.
      for (let i = 0; i < 50; i++) {
        const query: Record<string, string> = { user_id: userId, first: "100", ...(after ? { after } : {}) };
        const res = await read(await helix("GET", "/moderation/channels", { query, userToken }), schema);
        out.push(...res.data.map((c) => c.broadcaster_id));
        after = res.pagination?.cursor;
        if (!after) break;
      }
      return out;
    },

    // --- Chat --------------------------------------------------------------------------

    async getChatSettings(channelId: string): Promise<TwitchChatSettings> {
      const res = await helix("GET", "/chat/settings", { query: { broadcaster_id: channelId } });
      const s = (await read(res, page(settingsSchema))).data[0];
      if (!s) throw new TwitchError(502, UNEXPECTED);
      return {
        emoteMode: s.emote_mode,
        followerMode: s.follower_mode,
        followerMinutes: s.follower_mode_duration ?? null,
        subscriberMode: s.subscriber_mode,
        slowMode: s.slow_mode,
        slowSeconds: s.slow_mode_wait_time ?? null,
      };
    },

    /**
     * Envoie un message au nom du bot. Préférer `createChatSender`, qui respecte les limites de
     * débit : les dépasser rend le bot muet pendant une heure.
     */
    async sendChatMessage(channelId: string, botUserId: string, message: string): Promise<SentMessage> {
      const res = await helix("POST", "/chat/messages", {
        body: {
          broadcaster_id: channelId,
          sender_id: botUserId,
          message,
          // Shared Chat : ne pas répéter le message dans les chats des autres chaînes.
          for_source_only: true,
        },
      });
      const schema = page(
        z.object({
          message_id: z.string(),
          is_sent: z.boolean(),
          drop_reason: z.object({ code: z.string() }).nullable().optional(),
        }),
      );
      const m = (await read(res, schema)).data[0];
      if (!m) throw new TwitchError(502, UNEXPECTED);
      return { sent: m.is_sent, messageId: m.message_id || null, dropReason: m.drop_reason?.code ?? null };
    },

    // --- EventSub -----------------------------------------------------------------------

    async getConduits(): Promise<{ id: string; shardCount: number }[]> {
      const schema = page(z.object({ id: z.string(), shard_count: z.number() }));
      const { data } = await read(await helix("GET", "/eventsub/conduits"), schema);
      return data.map((c) => ({ id: c.id, shardCount: c.shard_count }));
    },

    async createConduit(shardCount = 1): Promise<string> {
      const res = await helix("POST", "/eventsub/conduits", { body: { shard_count: shardCount } });
      const { data } = await read(res, page(z.object({ id: z.string() })));
      if (!data[0]) throw new TwitchError(502, UNEXPECTED);
      return data[0].id;
    },

    /** Rattache une session WebSocket au shard 0 du conduit (dans les 10 s suivant son accueil). */
    async attachShard(conduitId: string, sessionId: string): Promise<void> {
      const res = await helix("PATCH", "/eventsub/conduits/shards", {
        body: {
          conduit_id: conduitId,
          shards: [{ id: "0", transport: { method: "websocket", session_id: sessionId } }],
        },
      });
      // Twitch répond 202 même si le shard est refusé : l'erreur est dans le corps.
      const schema = z.object({ errors: z.array(z.object({ code: z.string().optional() })).optional() });
      const { errors } = await read(res, schema);
      if (errors && errors.length > 0) {
        throw new TwitchError(409, `Shard refusé par Twitch (${errors[0]!.code ?? "raison inconnue"}).`);
      }
    },

    /** S'abonne à un événement livré par le conduit. Renvoie `null` si l'abonnement existe déjà. */
    async subscribe(
      type: string,
      condition: Record<string, string>,
      conduitId: string,
    ): Promise<string | null> {
      try {
        const res = await helix("POST", "/eventsub/subscriptions", {
          body: { type, version: "1", condition, transport: { method: "conduit", conduit_id: conduitId } },
        });
        return (await read(res, page(z.object({ id: z.string() })))).data[0]?.id ?? null;
      } catch (err) {
        if (err instanceof TwitchError && err.status === 409) return null;
        throw err;
      }
    },

    async unsubscribe(subscriptionId: string): Promise<void> {
      try {
        await helix("DELETE", "/eventsub/subscriptions", { query: { id: subscriptionId } });
      } catch (err) {
        // Déjà supprimé (autorisation retirée…) : c'est le résultat voulu.
        if (!(err instanceof TwitchError && err.status === 404)) throw err;
      }
    },

    async listSubscriptions(type: string): Promise<Subscription[]> {
      const out: Subscription[] = [];
      let after: string | undefined;
      for (let i = 0; i < 100; i++) {
        const query: Record<string, string> = { type, ...(after ? { after } : {}) };
        const res = await read(
          await helix("GET", "/eventsub/subscriptions", { query }),
          page(subscriptionSchema),
        );
        for (const s of res.data) {
          const { id, type, status, condition } = s;
          out.push({ id, type, status, condition, conduitId: s.transport.conduit_id ?? null });
        }
        after = res.pagination?.cursor;
        if (!after) break;
      }
      return out;
    },
  };
}
