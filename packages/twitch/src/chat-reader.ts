/**
 * Lecture du chat de plusieurs chaînes, par EventSub.
 *
 * Un App Access Token ne peut pas s'abonner directement par WebSocket : il faut un CONDUIT, dont
 * l'unique shard est notre session WebSocket. Avantage : les abonnements appartiennent au
 * conduit et survivent à une coupure, il suffit d'y rattacher la nouvelle session.
 *
 * ⚠️ Un conduit n'alimente qu'un seul lecteur à la fois : utiliser une application Twitch
 * distincte pour le développement, sinon elle vole les messages de la production.
 *
 * Pendant une coupure, les messages sont PERDUS (Twitch ne les rejoue pas) : `onStatus(false)`
 * permet de prévenir les joueurs. Le contenu des messages n'est jamais journalisé.
 */

import { systemClock, type Clock, type Logger } from "@gamecore/server";
import { z } from "zod";
import { TwitchError, type TwitchApi } from "./api.js";
import { TWITCH_EVENTSUB_WS, type TwitchChatMessage } from "./shared.js";

/** Sous-ensemble de l'API WebSocket standard utilisé ici. */
export interface WebSocketLike {
  addEventListener(type: "message", listener: (event: { data: unknown }) => void): void;
  addEventListener(type: "close" | "error", listener: () => void): void;
  close(): void;
}

export interface ChatReaderOptions {
  api: TwitchApi;
  /** Compte du bot, qui « lit » les chats (scopes `user:bot` et `user:read:chat`). */
  botUserId: string;
  logger: Logger;
  onMessage(message: TwitchChatMessage): void;
  /** La lecture fonctionne, ou est interrompue (pour tous les chats). */
  onStatus?(online: boolean): void;
  /** Ce compte a retiré son autorisation à l'application, ou l'accès à ce chat a été révoqué. */
  onRevoked?(userId: string): void;
  wsUrl?: string;
  /** Constructeur de WebSocket (celui de la plateforme par défaut). */
  createSocket?: (url: string) => WebSocketLike;
  clock?: Clock;
}

/**
 * - `active` : les messages de ce chat arrivent ;
 * - `unauthorized` : le streamer n'a pas (ou plus) accueilli le bot ;
 * - `unavailable` : Twitch ne répond pas, nouvel essai à la prochaine reconnexion.
 */
export type ChannelStatus = "active" | "unauthorized" | "unavailable";

const CHAT = "channel.chat.message";
const REVOKE = "user.authorization.revoke";
const SHARD_DISABLED = "conduit.shard.disabled";

const envelopeSchema = z.object({
  metadata: z.object({ message_id: z.string(), message_type: z.string(), message_timestamp: z.string() }),
  payload: z.object({
    session: z
      .object({
        id: z.string(),
        keepalive_timeout_seconds: z.number().nullable().optional(),
        reconnect_url: z.string().nullable().optional(),
      })
      .optional(),
    subscription: z.object({ type: z.string(), condition: z.record(z.string(), z.string()) }).optional(),
    event: z.unknown().optional(),
  }),
});
const chatEventSchema = z.object({
  broadcaster_user_id: z.string(),
  chatter_user_id: z.string(),
  chatter_user_login: z.string(),
  chatter_user_name: z.string(),
  message_id: z.string(),
  message: z.object({ text: z.string() }),
  source_broadcaster_user_id: z.string().nullable().optional(),
  source_message_id: z.string().nullable().optional(),
});

interface Channel {
  /** Qui a besoin de ce chat (identifiants de salons…) : on se désabonne quand il n'y a plus personne. */
  owners: Set<string>;
  subscriptionId: string | null;
  status: ChannelStatus;
  /** Opérations sur cette chaîne, l'une après l'autre : une arrivée et un départ ne se croisent pas. */
  tail: Promise<unknown>;
}

/** Notifications récentes gardées en mémoire pour écarter les doublons (EventSub peut livrer deux fois). */
const DEDUPE = 20_000;
const MAX_BACKOFF_MS = 30_000;
/** Délai pour recevoir l'accueil de Twitch après l'ouverture. */
const WELCOME_TIMEOUT_MS = 10_000;

export type ChatReader = ReturnType<typeof createChatReader>;

export function createChatReader(options: ChatReaderOptions) {
  const { api, botUserId, logger } = options;
  const clock = options.clock ?? systemClock;
  const createSocket = options.createSocket ?? ((url: string) => new WebSocket(url));
  const channels = new Map<string, Channel>();
  const seen = new Set<string>();

  let conduitId: string | null = null;
  let current: { socket: WebSocketLike; sessionId: string | null; watchdog: unknown } | null = null;
  let online = false;
  let stopped = true;
  let attempts = 0;
  let retry: unknown = null;

  const reason = (err: unknown) => (err instanceof TwitchError ? err.message : String(err));

  function setOnline(value: boolean): void {
    if (online === value) return;
    online = value;
    logger[value ? "info" : "warn"](value ? "lecture des chats active" : "lecture des chats interrompue");
    options.onStatus?.(value);
  }

  // --- Connexion ------------------------------------------------------------------

  function open(url: string): void {
    const previous = current;
    let link: NonNullable<typeof current>;
    try {
      link = { socket: createSocket(url), sessionId: null, watchdog: null };
    } catch (err) {
      logger.warn("connexion à EventSub impossible", { cause: String(err) });
      if (!previous) scheduleRetry();
      return;
    }
    const watch = (ms: number) => {
      clock.clearTimeout(link.watchdog);
      link.watchdog = clock.setTimeout(() => {
        logger.warn("EventSub ne répond plus");
        link.socket.close();
        lost();
      }, ms);
    };
    let dead = false;
    const lost = () => {
      if (dead) return;
      dead = true;
      clock.clearTimeout(link.watchdog);
      if (current !== link) return; // ancienne session, déjà remplacée
      current = null;
      setOnline(false);
      scheduleRetry();
    };
    // Tant que la nouvelle session n'est pas accueillie, l'ancienne continue de recevoir les messages.
    if (!previous) current = link;
    let keepalive = WELCOME_TIMEOUT_MS;
    watch(keepalive);
    link.socket.addEventListener("close", lost);
    link.socket.addEventListener("error", lost);
    link.socket.addEventListener("message", ({ data }) => {
      if (dead || typeof data !== "string") return;
      let json: unknown;
      try {
        json = JSON.parse(data);
      } catch {
        return;
      }
      const parsed = envelopeSchema.safeParse(json);
      if (!parsed.success) return;
      const { metadata, payload } = parsed.data;
      if (metadata.message_type === "session_welcome" && payload.session) {
        // Twitch promet un message au moins toutes les N secondes ; on laisse une marge.
        keepalive = (payload.session.keepalive_timeout_seconds ?? 10) * 1500 + 2000;
        link.sessionId = payload.session.id;
        watch(keepalive);
        void welcome(link, previous);
        return;
      }
      watch(keepalive);
      if (metadata.message_type === "session_reconnect" && payload.session?.reconnect_url) {
        if (current === link) open(payload.session.reconnect_url);
      } else if (metadata.message_type === "notification" || metadata.message_type === "revocation") {
        if (seen.has(metadata.message_id)) return;
        seen.add(metadata.message_id);
        if (seen.size > DEDUPE) seen.delete(seen.values().next().value!);
        const { subscription, event } = payload;
        if (!subscription) return;
        if (metadata.message_type === "revocation") revoked(subscription.type, subscription.condition);
        else notify(subscription.type, event, metadata.message_timestamp);
      }
    });
  }

  /** Accueil reçu : rattacher la session au conduit (10 s max), puis rétablir les abonnements. */
  async function welcome(link: NonNullable<typeof current>, previous: typeof current): Promise<void> {
    try {
      await attach(link.sessionId!);
      if (stopped || (current !== link && current !== previous)) return link.socket.close();
      current = link;
      if (previous) {
        clock.clearTimeout(previous.watchdog);
        previous.socket.close();
      }
      attempts = 0;
      setOnline(true);
      await Promise.all([...channels.keys()].map((id) => sync(id)));
    } catch (err) {
      logger.warn("rattachement au conduit impossible", { cause: reason(err) });
      link.socket.close();
      if (current === link) {
        current = null;
        clock.clearTimeout(link.watchdog);
        setOnline(false);
        scheduleRetry();
      }
    }
  }

  async function attach(sessionId: string): Promise<void> {
    for (let attempt = 0; ; attempt++) {
      const id = conduitId ?? (await findConduit());
      try {
        return await api.attachShard(id, sessionId);
      } catch (err) {
        // Conduit supprimé (inutilisé depuis 72 h) : ses abonnements ont disparu avec lui.
        if (attempt > 0 || !(err instanceof TwitchError) || err.status !== 404) throw err;
        conduitId = null;
      }
    }
  }

  /** Retrouve le conduit de l'application, ou le crée, et remet ses abonnements en ordre. */
  async function findConduit(): Promise<string> {
    const id = (await api.getConduits())[0]?.id ?? (await api.createConduit(1));
    for (const channel of channels.values()) channel.subscriptionId = null;
    await api.subscribe(REVOKE, { client_id: api.clientId }, id);
    await api.subscribe(SHARD_DISABLED, { client_id: api.clientId, conduit_id: id }, id);
    // Abonnements laissés par une exécution précédente du serveur : adoptés ou supprimés.
    for (const s of await api.listSubscriptions(CHAT)) {
      if (s.conduitId !== id) continue;
      const channel = channels.get(s.condition.broadcaster_user_id ?? "");
      const usable = s.status === "enabled" && s.condition.user_id === botUserId;
      if (channel && usable && channel.owners.size > 0) channel.subscriptionId = s.id;
      else await api.unsubscribe(s.id);
    }
    conduitId = id;
    return id;
  }

  function scheduleRetry(): void {
    if (stopped || retry !== null) return;
    const delay = Math.min(1000 * 2 ** attempts++, MAX_BACKOFF_MS);
    retry = clock.setTimeout(() => {
      retry = null;
      if (!stopped && !current) open(options.wsUrl ?? TWITCH_EVENTSUB_WS);
    }, delay);
  }

  // --- Événements -------------------------------------------------------------------

  function notify(type: string, event: unknown, timestamp: string): void {
    if (type === CHAT) {
      const parsed = chatEventSchema.safeParse(event);
      if (!parsed.success) {
        logger.warn("message de chat au format inattendu");
        return;
      }
      const e = parsed.data;
      options.onMessage({
        messageId: e.message_id,
        channelId: e.broadcaster_user_id,
        chatterId: e.chatter_user_id,
        chatterLogin: e.chatter_user_login,
        chatterName: e.chatter_user_name,
        text: e.message.text,
        at: parseTimestamp(timestamp, clock.now()),
        sourceChannelId: e.source_broadcaster_user_id ?? null,
        sourceMessageId: e.source_message_id ?? null,
      });
    } else if (type === REVOKE) {
      const userId = (event as { user_id?: unknown } | null)?.user_id;
      if (typeof userId === "string") forbid(userId);
    } else if (type === SHARD_DISABLED) {
      const e = event as { transport?: { session_id?: unknown } } | null;
      // Livré avec retard, il peut concerner une ancienne session : on ne réagit qu'à la nôtre.
      if (current?.sessionId && e?.transport?.session_id === current.sessionId) current.socket.close();
    }
  }

  function revoked(type: string, condition: Record<string, string>): void {
    if (type === CHAT && condition.broadcaster_user_id) forbid(condition.broadcaster_user_id);
  }

  function forbid(userId: string): void {
    const channel = channels.get(userId);
    if (channel) {
      channel.subscriptionId = null;
      channel.status = "unauthorized";
    }
    options.onRevoked?.(userId);
  }

  // --- Chaînes ------------------------------------------------------------------------

  /** Met l'abonnement d'une chaîne en accord avec les demandes (après les opérations en cours). */
  function sync(channelId: string): Promise<ChannelStatus> {
    const channel = channels.get(channelId);
    if (!channel) return Promise.resolve("unavailable");
    const run = channel.tail.then(async (): Promise<ChannelStatus> => {
      if (channel.owners.size === 0) {
        const { subscriptionId } = channel;
        channel.subscriptionId = null;
        if (subscriptionId) await api.unsubscribe(subscriptionId);
        // La chaîne reste connue pendant la suppression : un salon qui la redemande entre-temps
        // attend son tour, au lieu d'adopter un abonnement sur le point de disparaître.
        if (channel.owners.size === 0) channels.delete(channelId);
        return "unavailable";
      }
      if (channel.subscriptionId) return (channel.status = "active");
      if (!conduitId) return (channel.status = "unavailable");
      const condition = { broadcaster_user_id: channelId, user_id: botUserId };
      channel.subscriptionId =
        (await api.subscribe(CHAT, condition, conduitId)) ??
        (await api.listSubscriptions(CHAT)).find(
          (s) => s.conduitId === conduitId && s.condition.broadcaster_user_id === channelId,
        )?.id ??
        null;
      return (channel.status = channel.subscriptionId ? "active" : "unavailable");
    });
    const safe = run.catch((err: unknown): ChannelStatus => {
      channel.status =
        err instanceof TwitchError && (err.status === 401 || err.status === 403)
          ? "unauthorized"
          : "unavailable";
      logger.warn("abonnement au chat impossible", { channel: channelId, cause: reason(err) });
      return channel.status;
    });
    channel.tail = safe;
    return safe;
  }

  return {
    /** Se connecte à Twitch, et le reste jusqu'à `stop()`. */
    start(): void {
      if (!stopped) return;
      stopped = false;
      open(options.wsUrl ?? TWITCH_EVENTSUB_WS);
    },

    stop(): void {
      stopped = true;
      if (retry !== null) clock.clearTimeout(retry);
      retry = null;
      const link = current;
      current = null;
      if (link) {
        clock.clearTimeout(link.watchdog);
        link.socket.close();
      }
      setOnline(false);
    },

    /**
     * `owner` (un salon) a besoin de ce chat. Sans effet s'il l'a déjà, sauf si l'abonnement
     * avait échoué : on réessaie alors (le streamer vient d'accueillir le bot, par exemple).
     */
    join(channelId: string, owner: string): Promise<ChannelStatus> {
      let channel = channels.get(channelId);
      if (!channel) {
        channel = { owners: new Set(), subscriptionId: null, status: "unavailable", tail: Promise.resolve() };
        channels.set(channelId, channel);
      }
      channel.owners.add(owner);
      return sync(channelId);
    },

    /** `owner` n'a plus besoin de ce chat. */
    async leave(channelId: string, owner: string): Promise<void> {
      if (channels.get(channelId)?.owners.delete(owner)) await sync(channelId);
    },

    status(channelId: string): ChannelStatus | null {
      const channel = channels.get(channelId);
      return channel ? channel.status : null;
    },

    get online(): boolean {
      return online;
    },
  };
}

/** Horodatage RFC 3339 à la nanoseconde : `Date` ne garantit que la milliseconde. */
function parseTimestamp(text: string, fallback: number): number {
  const ms = Date.parse(text.replace(/(\.\d{3})\d+/, "$1"));
  return Number.isFinite(ms) ? ms : fallback;
}
