/**
 * Faux Twitch pour les tests et le développement, sans accès à Internet : OAuth2, API Helix,
 * conduits et WebSocket EventSub, sur un seul port. Il applique les mêmes règles que Twitch
 * (code à usage unique, PKCE, autorisations du bot et du streamer, rattachement du shard en 10 s,
 * doublons refusés, limites d'envoi), pour qu'un test vert veuille dire quelque chose.
 *
 *   const twitch = await createFakeTwitch();
 *   const api = createTwitchApi({ ...twitch.credentials, apiBase: twitch.apiBase, authBase: twitch.authBase });
 *   twitch.grant("lea", ["channel:bot"]);
 *   twitch.say("lea", "viewer1", "3");
 *
 * Un compte est créé à sa première mention. Dans un navigateur, la page d'autorisation propose de
 * choisir un compte ; le cookie `fake_twitch_user` (ou `&as=pseudo`) évite de la montrer. Le
 * paquet `ws` doit être installé par l'appelant.
 */

import { createHash, randomBytes, randomUUID } from "node:crypto";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { WebSocketServer, type WebSocket } from "ws";

export interface FakeTwitchOptions {
  /** Port (libre par défaut). */
  port?: number;
  /** Durée de vie annoncée d'un App Access Token (s). */
  appTokenSeconds?: number;
  /** Délai de rattachement du shard (10 s, comme Twitch). */
  attachMs?: number;
  keepaliveSeconds?: number;
  /** Comptes proposés sur la page d'autorisation. */
  users?: readonly string[];
}

interface FakeUser {
  id: string;
  login: string;
  name: string;
  scopes: Set<string>;
  moderates: Set<string>;
  live: boolean;
  settings: Record<string, unknown>;
}
interface Sub {
  id: string;
  type: string;
  version: string;
  status: string;
  condition: Record<string, string>;
  transport: { method: "conduit"; conduit_id: string };
}

export interface SayOptions {
  /** Shared Chat : pseudos des autres chaînes qui reçoivent une copie. */
  sharedWith?: readonly string[];
  /** Livrer la notification deux fois. */
  twice?: boolean;
  /** Horodatage (ms), maintenant par défaut. */
  at?: number;
}

export type FakeTwitch = Awaited<ReturnType<typeof createFakeTwitch>>;

export async function createFakeTwitch(options: FakeTwitchOptions = {}) {
  const credentials = { clientId: "fake-client", clientSecret: "fake-secret" };
  const users = new Map<string, FakeUser>();
  const codes = new Map<
    string,
    { login: string; redirectUri: string; scopes: string[]; challenge: string | null }
  >();
  /** Jeton → compte, ou `null` pour l'application. */
  const tokens = new Map<string, { login: string | null; scopes: string[] }>();
  const sessions = new Map<string, { socket: WebSocket; openedAt: number; timer: NodeJS.Timeout }>();
  const subs = new Map<string, Sub>();
  const sent: { channel: string; text: string; at: number }[] = [];
  let conduit: { id: string; session: string | null } | null = null;
  const stats = { tokenRequests: 0, rateLimited: 0, lost: 0 };

  function user(login: string): FakeUser {
    const key = login.toLowerCase();
    let u = users.get(key);
    if (!u) {
      // Identifiant stable d'une exécution à l'autre, dérivé du pseudo.
      const id = String(
        100_000_000 + (createHash("sha256").update(key).digest().readUInt32BE(0) % 800_000_000),
      );
      u = { id, login: key, name: login, scopes: new Set(), moderates: new Set(), live: false, settings: {} };
      users.set(key, u);
    }
    return u;
  }
  const byId = (id: string | null | undefined) => [...users.values()].find((u) => u.id === id);
  for (const login of options.users ?? []) user(login);

  // --- EventSub --------------------------------------------------------------------

  const envelope = (type: string, payload: unknown, extra: Record<string, string> = {}, at = Date.now()) =>
    JSON.stringify({
      metadata: {
        message_id: randomUUID(),
        message_type: type,
        // Twitch horodate à la nanoseconde.
        message_timestamp: new Date(at).toISOString().replace("Z", "123456Z"),
        ...extra,
      },
      payload,
    });

  function welcome(socket: WebSocket): void {
    const id = randomBytes(16).toString("base64url");
    const keepalive = options.keepaliveSeconds ?? 10;
    const timer = setTimeout(() => {
      if (conduit?.session !== id) socket.close(4003, "connection unused");
    }, options.attachMs ?? 10_000);
    sessions.set(id, { socket, openedAt: Date.now(), timer });
    const beat = setInterval(() => socket.send(envelope("session_keepalive", {})), keepalive * 1000);
    socket.on("close", () => {
      clearTimeout(timer);
      clearInterval(beat);
      sessions.delete(id);
    });
    const session = { id, status: "connected", keepalive_timeout_seconds: keepalive, reconnect_url: null };
    socket.send(envelope("session_welcome", { session }));
  }

  /** Livre un événement au shard ; perdu s'il est coupé, comme chez Twitch. */
  function push(kind: "notification" | "revocation", sub: Sub, event?: unknown, o: SayOptions = {}): void {
    const link = conduit?.session ? sessions.get(conduit.session) : undefined;
    if (!link) {
      stats.lost++;
      return;
    }
    const subscription = { ...sub, created_at: new Date().toISOString(), cost: 0 };
    const extra = { subscription_type: sub.type, subscription_version: "1" };
    const data = envelope(kind, { subscription, event }, extra, o.at);
    link.socket.send(data);
    if (o.twice) link.socket.send(data);
  }

  const enabled = (type: string, match: (c: Record<string, string>) => boolean = () => true) =>
    [...subs.values()].filter((s) => s.type === type && s.status === "enabled" && match(s.condition));

  // --- HTTP -------------------------------------------------------------------------

  const json = (res: ServerResponse, status: number, body?: unknown) => {
    res.writeHead(status, { "Content-Type": "application/json", "Cache-Control": "no-store" });
    res.end(body === undefined ? undefined : JSON.stringify(body));
  };
  const fail = (res: ServerResponse, status: number, message: string) =>
    json(res, status, { error: "Error", status, message });

  function authorize(req: IncomingMessage, res: ServerResponse, url: URL): void {
    const p = url.searchParams;
    const redirectUri = p.get("redirect_uri") ?? "";
    if (p.get("client_id") !== credentials.clientId || p.get("response_type") !== "code" || !redirectUri)
      return fail(res, 400, "invalid request");
    const back = new URL(redirectUri);
    back.searchParams.set("state", p.get("state") ?? "");
    const as = p.get("as") ?? /fake_twitch_user=(\w+)/.exec(req.headers.cookie ?? "")?.[1];
    if (!as) {
      const link = (login: string) => {
        const to = new URL(url);
        to.searchParams.set("as", login);
        return `<li><a href="${(to.pathname + to.search).replace(/&/g, "&amp;")}">${login}</a></li>`;
      };
      const scopes = (p.get("scope") ?? "").replace(/[^\w: ]/g, "") || "aucune";
      res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
      res.end(
        `<!doctype html><title>Faux Twitch</title><h1>Faux Twitch</h1><p>Autorisations : ${scopes}</p>` +
          `<ul>${[...users.keys()].map(link).join("")}${link("refuser")}</ul>`,
      );
      return;
    }
    if (as === "refuser") {
      back.searchParams.set("error", "access_denied");
    } else {
      const code = randomBytes(15).toString("hex");
      const scopes = (p.get("scope") ?? "").split(" ").filter(Boolean);
      codes.set(code, { login: user(as).login, redirectUri, scopes, challenge: p.get("code_challenge") });
      back.searchParams.set("code", code);
    }
    res.writeHead(302, { Location: back.toString() }).end();
  }

  function token(res: ServerResponse, form: URLSearchParams): void {
    if (
      form.get("client_id") !== credentials.clientId ||
      form.get("client_secret") !== credentials.clientSecret
    )
      return fail(res, 403, "invalid client secret");
    stats.tokenRequests++;
    const access_token = randomBytes(15).toString("hex");
    if (form.get("grant_type") === "client_credentials") {
      tokens.set(access_token, { login: null, scopes: [] });
      const expires_in = options.appTokenSeconds ?? 5_000_000;
      return json(res, 200, { access_token, expires_in, token_type: "bearer" });
    }
    const code = form.get("code") ?? "";
    const grant = codes.get(code);
    codes.delete(code); // usage unique
    const verifier = form.get("code_verifier") ?? "";
    const pkce =
      !grant?.challenge || createHash("sha256").update(verifier).digest("base64url") === grant.challenge;
    if (!grant || !pkce || form.get("redirect_uri") !== grant.redirectUri)
      return fail(res, 400, "Invalid authorization code");
    for (const s of grant.scopes) user(grant.login).scopes.add(s);
    tokens.set(access_token, { login: grant.login, scopes: grant.scopes });
    json(res, 200, {
      access_token,
      expires_in: 14_000,
      refresh_token: "ne-doit-jamais-sortir-du-serveur",
      scope: grant.scopes,
      token_type: "bearer",
    });
  }

  /** Le bot peut-il lire (ou écrire) dans ce chat, au nom de l'application ? */
  function botAllowed(botId: string | undefined, channelId: string | undefined, scope: string): boolean {
    const bot = byId(botId);
    const channel = byId(channelId);
    if (!bot || !channel || !bot.scopes.has("user:bot") || !bot.scopes.has(scope)) return false;
    return bot === channel || channel.scopes.has("channel:bot") || bot.moderates.has(channel.id);
  }

  function helix(req: IncomingMessage, res: ServerResponse, url: URL, body: Record<string, unknown>): void {
    const auth = tokens.get((req.headers.authorization ?? "").replace(/^Bearer /, ""));
    if (!auth || req.headers["client-id"] !== credentials.clientId)
      return fail(res, 401, "Invalid OAuth token");
    const q = url.searchParams;
    const route = `${req.method} ${url.pathname.replace(/^\/helix/, "")}`;
    const appOnly = route.includes("/eventsub/") || route.endsWith("/chat/messages");
    if (appOnly && auth.login !== null) return fail(res, 401, "App access token required");

    switch (route) {
      case "GET /users": {
        const wanted = [...q.getAll("id").map(byId), ...q.getAll("login").map((l) => users.get(l))];
        const found = wanted.length > 0 ? wanted : [auth.login ? user(auth.login) : undefined];
        const data = found.flatMap((u) =>
          u
            ? [
                {
                  id: u.id,
                  login: u.login,
                  display_name: u.name,
                  profile_image_url: `https://static-cdn.jtvnw.net/fake/${u.login}.png`,
                },
              ]
            : [],
        );
        return json(res, 200, { data });
      }
      case "GET /streams": {
        const live = q
          .getAll("user_id")
          .map(byId)
          .filter((u) => u?.live);
        const data = live.map((u) => ({ user_id: u!.id, title: `Stream de ${u!.name}`, viewer_count: 42 }));
        return json(res, 200, { data, pagination: {} });
      }
      case "GET /moderation/channels": {
        const u = auth.login ? user(auth.login) : undefined;
        if (!u || u.id !== q.get("user_id") || !auth.scopes.includes("user:read:moderated_channels"))
          return fail(res, 401, "Missing scope: user:read:moderated_channels");
        // Pagination de 2 en 2 pour que les tests la traversent.
        const all = [...u.moderates];
        const from = Number(q.get("after") ?? 0);
        const next = from + 2 < all.length ? { cursor: String(from + 2) } : {};
        const data = all.slice(from, from + 2).map((id) => ({ broadcaster_id: id }));
        return json(res, 200, { data, pagination: next });
      }
      case "GET /chat/settings": {
        const u = byId(q.get("broadcaster_id"));
        if (!u) return fail(res, 404, "broadcaster not found");
        const defaults = {
          emote_mode: false,
          follower_mode: false,
          follower_mode_duration: null,
          subscriber_mode: false,
          slow_mode: false,
          slow_mode_wait_time: null,
        };
        return json(res, 200, { data: [{ broadcaster_id: u.id, ...defaults, ...u.settings }] });
      }
      case "POST /chat/messages": {
        const channel = body.broadcaster_id as string;
        const bot = body.sender_id as string;
        if (!botAllowed(bot, channel, "user:write:chat")) return fail(res, 403, "not allowed to send");
        const now = Date.now();
        const mine = sent.filter((m) => m.at > now - 30_000);
        const tooFast = mine.some((m) => m.channel === byId(channel)!.login && m.at > now - 1000);
        if (!byId(bot)!.moderates.has(channel) && (tooFast || mine.length >= 20)) {
          stats.rateLimited++;
          return fail(res, 429, "rate limited");
        }
        sent.push({ channel: byId(channel)!.login, text: body.message as string, at: now });
        return json(res, 200, { data: [{ message_id: randomUUID(), is_sent: true }] });
      }
      case "GET /eventsub/conduits":
        return json(res, 200, { data: conduit ? [{ id: conduit.id, shard_count: 1 }] : [] });
      case "POST /eventsub/conduits":
        conduit = { id: randomUUID(), session: null };
        return json(res, 200, { data: [{ id: conduit.id, shard_count: 1 }] });
      case "PATCH /eventsub/conduits/shards": {
        if (!conduit || body.conduit_id !== conduit.id) return fail(res, 404, "conduit not found");
        const shard = (body.shards as { id: string; transport: { session_id: string } }[])[0]!;
        const session = sessions.get(shard.transport.session_id);
        const late = session && Date.now() - session.openedAt > (options.attachMs ?? 10_000);
        if (!session || late) {
          const errors = [{ id: shard.id, code: "invalid_parameter", message: "session not found" }];
          return json(res, 202, { data: [], errors });
        }
        conduit.session = shard.transport.session_id;
        return json(res, 202, { data: [{ ...shard, status: "enabled" }], errors: [] });
      }
      case "GET /eventsub/subscriptions":
        return json(res, 200, {
          data: [...subs.values()].filter((s) => s.type === q.get("type")),
          pagination: {},
        });
      case "POST /eventsub/subscriptions": {
        const { type, version, condition, transport } = body as unknown as Sub;
        if (!conduit || transport.conduit_id !== conduit.id) return fail(res, 404, "conduit not found");
        if (type === "channel.chat.message") {
          if (!botAllowed(condition.user_id, condition.broadcaster_user_id, "user:read:chat"))
            return fail(res, 403, "subscription missing proper authorization");
        } else if (condition.client_id !== credentials.clientId) return fail(res, 403, "wrong client");
        const same = enabled(type, (c) => JSON.stringify(c) === JSON.stringify(condition));
        if (same.length > 0) return fail(res, 409, "subscription already exists");
        const sub: Sub = { id: randomUUID(), type, version, status: "enabled", condition, transport };
        subs.set(sub.id, sub);
        return json(res, 202, { data: [sub] });
      }
      case "DELETE /eventsub/subscriptions":
        return subs.delete(q.get("id") ?? "") ? json(res, 204) : fail(res, 404, "not found");
      default:
        return fail(res, 404, "not found");
    }
  }

  const server = createServer((req, res) => {
    void (async () => {
      const url = new URL(req.url ?? "/", "http://localhost");
      let raw = "";
      for await (const chunk of req as AsyncIterable<Buffer>) raw += chunk.toString("utf8");
      if (url.pathname === "/healthz") return json(res, 200, { ok: true });
      if (url.pathname === "/oauth2/authorize") return authorize(req, res, url);
      if (url.pathname === "/oauth2/token") return token(res, new URLSearchParams(raw));
      if (url.pathname === "/oauth2/revoke") {
        const known = tokens.delete(new URLSearchParams(raw).get("token") ?? "");
        return known ? json(res, 200) : fail(res, 400, "Invalid token");
      }
      const body = raw ? (JSON.parse(raw) as Record<string, unknown>) : {};
      if (url.pathname.startsWith("/helix/")) return helix(req, res, url, body);
      // Télécommande pour les tests lancés dans un autre processus (Playwright).
      if (url.pathname === "/fake/say") {
        control.say(body.channel as string, body.user as string, body.text as string, body);
        return json(res, 200, {});
      }
      if (url.pathname === "/fake/grant") {
        control.grant(body.user as string, body.scopes as string[]);
        return json(res, 200, {});
      }
      if (url.pathname === "/fake/drop") {
        control.drop();
        return json(res, 200, {});
      }
      if (url.pathname === "/fake/sent") return json(res, 200, sent);
      fail(res, 404, "not found");
    })().catch(() => fail(res, 500, "fake error"));
  });
  const wss = new WebSocketServer({ server, path: "/ws" });
  wss.on("connection", welcome);
  await new Promise<void>((resolve) => server.listen(options.port ?? 0, "127.0.0.1", resolve));
  const port = (server.address() as AddressInfo).port;

  const control = {
    credentials,
    port,
    apiBase: `http://127.0.0.1:${port}/helix`,
    authBase: `http://127.0.0.1:${port}/oauth2`,
    wsUrl: `ws://127.0.0.1:${port}/ws`,
    stats,
    /** Messages envoyés par le bot. */
    sent,
    /** Crée le compte au besoin ; renvoie son identifiant. */
    id: (login: string) => user(login).id,
    /** Accorde des autorisations sans passer par la page OAuth2. */
    grant(login: string, scopes: readonly string[]): void {
      for (const s of scopes) user(login).scopes.add(s);
    },
    setModerator(login: string, channels: readonly string[]): void {
      user(login).moderates = new Set(channels.map((c) => user(c).id));
    },
    setLive: (login: string, live: boolean) => void (user(login).live = live),
    /** Réglages du chat, au format de l'API (`{ subscriber_mode: true }`). */
    setChatSettings: (login: string, settings: Record<string, unknown>) =>
      void (user(login).settings = settings),
    /** Quelqu'un écrit dans un chat. */
    say(channel: string, from: string, text: string, o: SayOptions = {}): void {
      const source = user(channel);
      const chatter = user(from);
      const sourceMessageId = randomUUID();
      for (const target of [source, ...(o.sharedWith ?? []).map(user)]) {
        const copy = target !== source;
        const event = {
          broadcaster_user_id: target.id,
          broadcaster_user_login: target.login,
          broadcaster_user_name: target.name,
          chatter_user_id: chatter.id,
          chatter_user_login: chatter.login,
          chatter_user_name: chatter.name,
          message_id: copy ? randomUUID() : sourceMessageId,
          message: { text, fragments: [{ type: "text", text }] },
          message_type: "text",
          source_broadcaster_user_id: copy ? source.id : null,
          source_message_id: copy ? sourceMessageId : null,
          is_source_only: o.sharedWith ? false : null,
        };
        for (const s of enabled("channel.chat.message", (c) => c.broadcaster_user_id === target.id))
          push("notification", s, event, o);
      }
    },
    /** Le compte retire toutes ses autorisations à l'application. */
    revoke(login: string): void {
      const u = user(login);
      u.scopes.clear();
      for (const s of enabled("channel.chat.message", (c) => c.broadcaster_user_id === u.id)) {
        s.status = "authorization_revoked";
        push("revocation", s);
        subs.delete(s.id);
      }
      for (const s of enabled("user.authorization.revoke"))
        push("notification", s, { client_id: credentials.clientId, user_id: u.id, user_login: u.login });
    },
    /** Coupe brutalement la session EventSub. */
    drop(): void {
      for (const { socket } of sessions.values()) socket.terminate();
    },
    /** Demande poliment au client de changer de connexion, comme lors d'une maintenance. */
    askReconnect(): void {
      const link = conduit?.session ? sessions.get(conduit.session) : undefined;
      const session = { id: conduit?.session, status: "reconnecting", reconnect_url: control.wsUrl };
      link?.socket.send(envelope("session_reconnect", { session }));
    },
    /** Supprime le conduit (inutilisé depuis 72 h). */
    deleteConduit(): void {
      conduit = null;
      subs.clear();
    },
    /** Invalide les App Access Tokens en cours. */
    expireAppTokens(): void {
      for (const [t, info] of tokens) if (info.login === null) tokens.delete(t);
    },
    /** Chaînes dont le chat est suivi. */
    subscribed: () =>
      enabled("channel.chat.message").map((s) => byId(s.condition.broadcaster_user_id)!.login),
    sessions: () => sessions.size,
    async close(): Promise<void> {
      for (const { socket } of sessions.values()) socket.terminate();
      wss.close();
      server.closeAllConnections();
      await new Promise((resolve) => server.close(resolve));
    },
  };
  return control;
}
