/**
 * `GameServer` : point d'entrée unique des transports, et gardien de la sécurité.
 *
 * Chaque message reçu traverse, dans l'ordre :
 *   1. un contrôle de taille (`maxMessageBytes`) ;
 *   2. un limiteur de débit anti-inondation, AVANT toute analyse ;
 *   3. l'analyse JSON puis la validation stricte par le schéma du protocole ;
 *   4. un second limiteur pour les messages « coûteux » (tout sauf les entrées de manette) ;
 *   5. le routage vers le salon, qui vérifie les droits (host, joueur…) et les règles.
 * Les infractions répétées (messages illisibles, débit dépassé…) ferment la connexion.
 *
 * Les tentatives d'entrée ratées (code inconnu, jeton invalide) sont comptées par adresse
 * IP : au-delà de `failedJoinsPerMinute`, l'adresse doit patienter. Deviner le code d'une
 * partie privée devient ainsi irréaliste.
 */

import {
  BOT_PROVIDER,
  DEFAULT_AVATAR_POLICY,
  DEFAULT_LIMITS,
  GameError,
  INTERNAL_ERROR_MESSAGE,
  byteLength,
  clientMessageSchema,
  generateRoomCode,
  generateToken,
  hashToken,
  isRoomCode,
  normalizeRoomCode,
  randomSeed,
  resolveSettings,
  sanitizeAvatar,
  sanitizeDisplayName,
  seedFromString,
  type AnyGame,
  type AvatarPolicy,
  type ClientMessage,
  type Limits,
  type ServerMessage,
  type Welcome,
} from "@gamecore/core";
import { systemClock, type Clock } from "./clock.js";
import type { Authenticator, Connection, ConnectionMeta } from "./connection.js";
import { consoleLogger, type Logger } from "./logger.js";
import type { ServerModule } from "./modules/module.js";
import { SlidingWindowCounter, TokenBucket } from "./rate-limit.js";
import { Room, type Identity } from "./room.js";

export interface GameServerOptions {
  /** Le jeu servi par ce serveur. */
  game: AnyGame;
  /** Modules activés (manettes, chat…). */
  modules?: readonly ServerModule[];
  /** Limites de sécurité (voir `DEFAULT_LIMITS`). */
  limits?: Partial<Limits>;
  clock?: Clock;
  logger?: Logger;
  /**
   * Vérifie une preuve d'identité (`credential` du message `join`), par exemple un jeton
   * Discord. Sans cette fonction, seuls les invités sont acceptés.
   */
  authenticate?: Authenticator;
  /** Refuser les invités : une identité vérifiée est obligatoire. */
  requireAuth?: boolean;
  /**
   * Autorise la création d'un salon à la volée quand un client rejoint (avec `create: true`)
   * un code qui n'existe pas encore. Sert aux Discord Activities, où l'instance de
   * l'Activity tient lieu de salon (le premier arrivé en devient l'host). Reçoit l'identité
   * déjà vérifiée : réserver par exemple cette possibilité aux comptes Discord.
   */
  createOnJoin?: (code: string, identity: Identity, meta: ConnectionMeta) => boolean | Promise<boolean>;
  /** Avatars autorisés (emojis et hôtes HTTPS), voir `sanitizeAvatar`. */
  avatarPolicy?: AvatarPolicy;
  /** Délai avant de libérer la place d'un membre déconnecté hors partie (2 min par défaut). */
  lobbyGraceMs?: number;
  /** Délai avant de fermer un salon vide (10 min par défaut). */
  emptyRoomTtlMs?: number;
  /** Nombre max de salons simultanés (1000 par défaut). */
  maxRooms?: number;
  /** Salons créés par minute et par adresse IP (10 par défaut). */
  roomsPerMinutePerIp?: number;
  /** Les clients peuvent-ils créer des salons ? (Oui par défaut.) */
  allowCreate?: boolean;
  allowSpectators?: boolean;
  /** Un écran sans jeton d'administration peut-il se brancher ? (Oui par défaut : vue publique.) */
  allowAnonymousScreens?: boolean;
  /**
   * Appareils simultanés par membre (1 par défaut : le dernier arrivé remplace le précédent). Avec
   * 2, un joueur peut diffuser depuis son PC et jouer sur sa tablette. Il faut une identité
   * vérifiée (`authenticate`) : c'est elle qui relie les deux appareils au même membre.
   */
  maxDevicesPerMember?: number;
  /** Bots max par salon (8 par défaut ; le jeu doit déclarer une stratégie `bots`). */
  maxBotsPerRoom?: number;
  /** Infractions tolérées par minute avant de fermer la connexion (10 par défaut). */
  maxViolationsPerMinute?: number;
}

interface Client {
  conn: Connection;
  room: Room | null;
  /** Anti-inondation, avant analyse : tous les messages. */
  floodBucket: TokenBucket;
  /** Messages coûteux (tout sauf les entrées de manette). */
  messageBucket: TokenBucket;
  violations: number[];
}

/** Code WebSocket « violation de politique ». */
const POLICY_VIOLATION = 1008;

export class GameServer {
  readonly game: AnyGame;
  readonly limits: Limits;

  private readonly clients = new Map<string, Client>();
  private readonly rooms = new Map<string, Room>();
  private readonly disposals = new Map<string, unknown>();
  /** Salons en cours de création à la volée (voir `createOnJoin`). */
  private readonly creating = new Map<string, Promise<Room>>();
  private readonly failedJoins: SlidingWindowCounter;
  private readonly createdRooms: SlidingWindowCounter;
  private readonly clock: Clock;
  private readonly logger: Logger;
  private readonly options: GameServerOptions;

  constructor(options: GameServerOptions) {
    this.options = options;
    this.game = options.game;
    this.limits = { ...DEFAULT_LIMITS, ...options.limits };
    this.clock = options.clock ?? systemClock;
    this.logger = options.logger ?? consoleLogger;
    const now = () => this.clock.now();
    this.failedJoins = new SlidingWindowCounter(this.limits.failedJoinsPerMinute, 60_000, now);
    this.createdRooms = new SlidingWindowCounter(options.roomsPerMinutePerIp ?? 10, 60_000, now);
    const names = (options.modules ?? []).map((m) => m.name);
    if (new Set(names).size !== names.length) throw new Error("Deux modules portent le même nom.");
  }

  // --- API des transports ----------------------------------------------------

  /** Une nouvelle connexion est ouverte. */
  connect(conn: Connection): void {
    if (this.clients.has(conn.id)) this.disconnect(conn.id);
    const now = () => this.clock.now();
    const { messagesPerSecond, messageBurst, inputsPerSecond } = this.limits;
    this.clients.set(conn.id, {
      conn,
      room: null,
      floodBucket: new TokenBucket(messagesPerSecond + inputsPerSecond, messageBurst + inputsPerSecond, now),
      messageBucket: new TokenBucket(messagesPerSecond, messageBurst, now),
      violations: [],
    });
  }

  /**
   * Un message est arrivé. La promesse se résout une fois le message entièrement traité
   * (utile aux tests) ; un transport peut l'ignorer, elle ne rejette jamais.
   */
  async receive(connectionId: string, raw: unknown): Promise<void> {
    const client = this.clients.get(connectionId);
    if (!client) return;

    if (typeof raw !== "string")
      return this.violation(client, "BAD_REQUEST", "Format de message non pris en charge.");
    // `raw.length` (unités UTF-16) minore la taille en octets : test rapide avant le calcul exact.
    if (raw.length > this.limits.maxMessageBytes || byteLength(raw) > this.limits.maxMessageBytes) {
      return this.violation(client, "PAYLOAD_TOO_LARGE", "Message trop volumineux.");
    }
    if (!client.floodBucket.take())
      return this.violation(client, "RATE_LIMITED", "Trop de messages, ralentis !");

    let json: unknown;
    try {
      json = JSON.parse(raw);
    } catch {
      return this.violation(client, "BAD_REQUEST", "Message illisible.");
    }
    const parsed = clientMessageSchema.safeParse(json);
    if (!parsed.success) return this.violation(client, "BAD_REQUEST", "Message invalide.", requestIdOf(json));
    const message = parsed.data;
    const ref = "id" in message ? message.id : undefined;

    if (message.t !== "input" && !client.messageBucket.take()) {
      return this.violation(client, "RATE_LIMITED", "Trop de messages, ralentis !", ref);
    }

    try {
      const data = await this.dispatch(client, message);
      if (ref !== undefined) this.send(client, { t: "ack", ref, data });
    } catch (err) {
      const error = err instanceof GameError ? err : new GameError("INTERNAL", INTERNAL_ERROR_MESSAGE);
      if (!(err instanceof GameError)) {
        this.logger.error("erreur inattendue", {
          type: message.t,
          cause: err instanceof Error ? err.stack : String(err),
        });
      }
      this.send(client, { t: "error", ref, code: error.code, message: error.message });
    }
  }

  /** La connexion est fermée. Le membre garde sa place quelque temps (voir `lobbyGraceMs`). */
  disconnect(connectionId: string): void {
    const client = this.clients.get(connectionId);
    if (!client) return;
    this.clients.delete(connectionId);
    client.room?.detach(connectionId);
  }

  // --- Administration --------------------------------------------------------

  /**
   * Crée un salon (par exemple depuis une route HTTP, ou avec un code imposé pour PartyKit).
   * Renvoie aussi le jeton d'administration des écrans : à transmettre au seul créateur.
   */
  async createRoom(options: { code?: string; settings?: unknown; seed?: string } = {}): Promise<{
    room: Room;
    adminToken: string;
  }> {
    if (this.rooms.size >= (this.options.maxRooms ?? 1000)) {
      throw new GameError("RATE_LIMITED", "Le serveur est complet, réessaie dans quelques minutes.");
    }
    const code = options.code !== undefined ? normalizeRoomCode(options.code) : this.freeCode();
    if (!isRoomCode(code)) throw new GameError("BAD_REQUEST", "Code de salon invalide.");
    if (this.rooms.has(code)) throw new GameError("BAD_REQUEST", "Ce code de salon est déjà utilisé.");

    const settings = resolveSettings(this.game, this.game.settings.defaults, options.settings);
    const seed = options.seed ?? randomSeed();
    if (!settings.ok) throw settings.error;

    const adminToken = generateToken();
    const adminHash = await hashToken(adminToken);
    if (this.rooms.has(code)) throw new GameError("BAD_REQUEST", "Ce code de salon est déjà utilisé.");

    const room = new Room({
      code,
      game: this.game,
      settings: settings.settings,
      rng: seedFromString(seed),
      botRng: seedFromString(`${seed}:bots`),
      maxBots: this.options.maxBotsPerRoom,
      modules: this.options.modules ?? [],
      limits: this.limits,
      clock: this.clock,
      logger: this.logger,
      lobbyGraceMs: this.options.lobbyGraceMs ?? 120_000,
      allowSpectators: this.options.allowSpectators ?? true,
      maxDevicesPerMember: this.options.maxDevicesPerMember,
      allowAnonymousScreens: this.options.allowAnonymousScreens ?? true,
      onIdleChange: (r, idle) => this.onIdleChange(r, idle),
      onRelease: (id) => {
        const client = this.clients.get(id);
        if (client?.room === room) client.room = null;
      },
    });
    room.setAdminTokenHash(adminHash);
    this.rooms.set(code, room);
    // Un salon créé mais jamais rejoint finit par disparaître.
    this.onIdleChange(room, true);
    this.logger.info("salon créé", { room: code });
    return { room, adminToken };
  }

  /** Le salon de ce code, s'il existe. */
  getRoom(code: string): Room | undefined {
    return this.rooms.get(normalizeRoomCode(code));
  }

  /**
   * Les salons ouverts qui satisfont `filter` (tous par défaut), du plus ancien au plus récent.
   * Sert à publier une liste de parties ou à trouver un salon pour une « partie rapide » :
   *
   *   server.listRooms((r) => r.isJoinable && (r.info().settings as MySettings).public)
   *
   * ⚠️ Le code d'un salon suffit pour y entrer : ne jamais publier celui d'une partie privée.
   */
  listRooms(filter: (room: Room) => boolean = () => true): Room[] {
    return [...this.rooms.values()].filter(filter);
  }

  /** Ferme un salon immédiatement (tout le monde reçoit `bye`). */
  closeRoom(code: string): void {
    const room = this.getRoom(code);
    if (!room) return;
    this.cancelDisposal(room.code);
    this.rooms.delete(room.code);
    room.dispose("closed");
    this.logger.info("salon fermé", { room: room.code });
  }

  /** Arrête le serveur : ferme tous les salons. */
  close(): void {
    for (const code of [...this.rooms.keys()]) this.closeRoom(code);
    this.clients.clear();
  }

  stats(): { rooms: number; connections: number } {
    return { rooms: this.rooms.size, connections: this.clients.size };
  }

  // --- Routage -----------------------------------------------------------------

  private async dispatch(client: Client, message: ClientMessage): Promise<unknown> {
    switch (message.t) {
      case "ping":
        // L'heure du serveur permet aux clients d'afficher des comptes à rebours justes.
        return { now: this.clock.now() };
      case "create":
        return this.create(client, message);
      case "join":
        return this.join(client, message);
      case "resume":
        return this.enter(client, message.code, (room) =>
          room.resume(client.conn, message.token, message.device),
        );
      case "watch":
        return this.enter(client, message.code, (room) => room.watch(client.conn, message.adminToken));
      default:
        if (!client.room) throw new GameError("BAD_REQUEST", "Rejoins d'abord un salon.");
        return client.room.handle(client.conn.id, message);
    }
  }

  private async create(client: Client, message: Extract<ClientMessage, { t: "create" }>): Promise<Welcome> {
    if (this.options.allowCreate === false)
      throw new GameError("FORBIDDEN", "La création de salon est désactivée.");
    const key = this.ipKey(client);
    if (this.createdRooms.isLimited(key)) {
      throw new GameError("RATE_LIMITED", "Trop de salons créés, réessaie dans une minute.");
    }
    // Vérifier l'identité AVANT de créer le salon, pour ne pas laisser de salon orphelin.
    const identity =
      message.as === "player" ? await this.identify(client, message.profile, message.credential) : null;
    this.createdRooms.record(key);
    const { room, adminToken } = await this.createRoom({ settings: message.settings });
    if (identity) {
      return this.bind(client, room, () =>
        room.join(client.conn, identity, { host: true, device: message.device }),
      );
    }
    const welcome = await this.bind(client, room, () => room.watch(client.conn, adminToken));
    return { ...welcome, token: adminToken };
  }

  private async join(client: Client, message: Extract<ClientMessage, { t: "join" }>): Promise<Welcome> {
    this.assertNotLimited(client);
    const identity = await this.identify(client, message.profile, message.credential);
    const create = message.create ? (code: string) => this.createOnJoin(client, code, identity) : undefined;
    return this.enter(
      client,
      message.code,
      (room) => room.join(client.conn, identity, { spectator: message.spectator, device: message.device }),
      create,
    );
  }

  /** Crée le salon demandé à la volée si `createOnJoin` l'autorise (sinon : salon introuvable). */
  private async createOnJoin(client: Client, code: string, identity: Identity): Promise<Room | undefined> {
    const allowed =
      this.options.createOnJoin && (await this.options.createOnJoin(code, identity, client.conn.meta));
    if (!allowed) return undefined;
    const key = this.ipKey(client);
    if (this.createdRooms.isLimited(key)) {
      throw new GameError("RATE_LIMITED", "Trop de salons créés, réessaie dans une minute.");
    }
    // Deux joueurs peuvent arriver en même temps : le second rejoint le salon du premier,
    // y compris pendant que celui-ci est encore en cours de création.
    const existing = this.rooms.get(code) ?? this.creating.get(code);
    if (existing) return existing;
    this.createdRooms.record(key);
    const creation = this.createRoom({ code })
      .then(({ room }) => room)
      .finally(() => this.creating.delete(code));
    this.creating.set(code, creation);
    return creation;
  }

  /**
   * Entrée dans un salon existant (join, resume, watch), avec le comptage des échecs par
   * adresse IP qui protège les codes de salon contre la force brute.
   */
  private async enter(
    client: Client,
    rawCode: string,
    fn: (room: Room) => Promise<Welcome>,
    create?: (code: string) => Promise<Room | undefined>,
  ): Promise<Welcome> {
    const key = this.ipKey(client);
    this.assertNotLimited(client);
    const code = normalizeRoomCode(rawCode);
    try {
      let room = this.rooms.get(code);
      if (!room && create && isRoomCode(code)) room = this.rooms.get(code) ?? (await create(code));
      if (!room) throw new GameError("NOT_FOUND", "Salon introuvable, vérifie le code !");
      const target = room;
      return await this.bind(client, target, () => fn(target));
    } catch (err) {
      if (err instanceof GameError && (err.code === "NOT_FOUND" || err.code === "UNAUTHORIZED")) {
        this.failedJoins.record(key);
      }
      throw err;
    }
  }

  private assertNotLimited(client: Client): void {
    if (this.failedJoins.isLimited(this.ipKey(client))) {
      throw new GameError("RATE_LIMITED", "Trop de tentatives, réessaie dans une minute.");
    }
  }

  /**
   * Identité d'un membre qui entre : vérifiée par `authenticate` s'il présente une preuve
   * (compte Discord…), sinon invité avec le pseudo choisi (si les invités sont acceptés).
   * Une preuve refusée compte comme une tentative ratée pour l'adresse IP.
   */
  private async identify(
    client: Client,
    profile: { name: string; avatar?: string | null } | undefined,
    credential: string | undefined,
  ): Promise<Identity> {
    const avatarPolicy = this.options.avatarPolicy ?? DEFAULT_AVATAR_POLICY;
    if (credential === undefined) {
      if (this.options.requireAuth) throw new GameError("UNAUTHORIZED", "Connecte-toi pour jouer.");
      const name = sanitizeDisplayName(profile?.name);
      if (!name) throw new GameError("BAD_REQUEST", "Choisis un pseudo.");
      return {
        provider: "guest",
        externalId: null,
        name,
        avatar: sanitizeAvatar(profile?.avatar ?? null, avatarPolicy),
      };
    }
    if (!this.options.authenticate)
      throw new GameError("BAD_REQUEST", "Connexion par compte non prise en charge.");
    const verified = await this.options.authenticate(credential, client.conn.meta).catch((err: unknown) => {
      this.logger.warn("échec de la vérification d'identité", { cause: String(err) });
      return null;
    });
    // « bot » est réservé aux bots du serveur : une identité vérifiée ne peut pas s'en réclamer.
    if (!verified || verified.provider === BOT_PROVIDER || verified.provider === "guest") {
      this.failedJoins.record(this.ipKey(client));
      throw new GameError("UNAUTHORIZED", "Identification refusée.");
    }
    return {
      provider: verified.provider,
      externalId: verified.externalId,
      name: sanitizeDisplayName(verified.name) ?? "Joueur",
      avatar: sanitizeAvatar(verified.avatar ?? null, avatarPolicy),
    };
  }

  /** Attache le client à un salon (en le détachant d'un éventuel salon précédent). */
  private async bind(client: Client, room: Room, enter: () => Promise<Welcome>): Promise<Welcome> {
    if (client.room && client.room !== room) client.room.detach(client.conn.id);
    const welcome = await enter();
    if (this.clients.get(client.conn.id) !== client) {
      // La connexion s'est fermée pendant l'attente : on ne laisse pas de fantôme dans le salon.
      room.detach(client.conn.id);
    } else {
      client.room = room;
    }
    return welcome;
  }

  // --- Cycle de vie des salons ---------------------------------------------------

  private onIdleChange(room: Room, idle: boolean): void {
    this.cancelDisposal(room.code);
    if (!idle || room.isDisposed) return;
    const handle = this.clock.setTimeout(
      () => {
        this.disposals.delete(room.code);
        if (room.isIdle && this.rooms.get(room.code) === room) this.closeRoom(room.code);
      },
      this.options.emptyRoomTtlMs ?? 10 * 60_000,
    );
    this.disposals.set(room.code, handle);
  }

  private cancelDisposal(code: string): void {
    const handle = this.disposals.get(code);
    if (handle !== undefined) this.clock.clearTimeout(handle);
    this.disposals.delete(code);
  }

  private freeCode(): string {
    for (let attempt = 0; attempt < 32; attempt++) {
      const code = generateRoomCode();
      if (!this.rooms.has(code)) return code;
    }
    throw new GameError("INTERNAL", INTERNAL_ERROR_MESSAGE);
  }

  // --- Utilitaires -----------------------------------------------------------------

  private ipKey(client: Client): string {
    return client.conn.meta.ip ?? `connexion:${client.conn.id}`;
  }

  private send(client: Client, message: ServerMessage): void {
    try {
      client.conn.send(JSON.stringify(message));
    } catch (err) {
      this.logger.warn("envoi impossible", { connection: client.conn.id, cause: String(err) });
    }
  }

  /** Répond à un message fautif et ferme la connexion si les infractions se répètent. */
  private violation(client: Client, code: GameError["code"], message: string, ref?: number): void {
    this.send(client, { t: "error", ref, code, message });
    const now = this.clock.now();
    client.violations = client.violations.filter((t) => t > now - 60_000);
    client.violations.push(now);
    if (client.violations.length > (this.options.maxViolationsPerMinute ?? 10)) {
      this.logger.warn("connexion fermée après des infractions répétées", {
        connection: client.conn.id,
        ip: client.conn.meta.ip,
      });
      this.disconnect(client.conn.id);
      client.conn.close(POLICY_VIOLATION, "Trop de messages invalides.");
    }
  }
}

/** Récupère l'identifiant de requête d'un message invalide, pour que le client sache lequel a échoué. */
function requestIdOf(json: unknown): number | undefined {
  if (typeof json !== "object" || json === null || !("id" in json)) return undefined;
  const id = json.id;
  return typeof id === "number" && Number.isInteger(id) && id >= 0 && id < 2 ** 31 ? id : undefined;
}
