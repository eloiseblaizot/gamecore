/**
 * Relie la planche et les vues au module « draw » du serveur.
 *
 * `DrawFeed` (ceux qui regardent) distribue les messages reçus et recharge un dessin dès qu'il en
 * manque un morceau. `DrawAuthor` (celui qui dessine) prend le stylo, envoie les traits, et
 * rattrape une coupure. Les journaux complets passent par HTTP : ils dépassent la taille d'un
 * message gamecore.
 */

import type { LiveMessage } from "./live.js";
import { LiveSender } from "./live.js";
import type { Op } from "./ops.js";

/** Ce qui est utilisé de `GameClient`. */
export interface DrawClient {
  module<T>(name: string, data: unknown): Promise<T>;
  on(event: "event", listener: (name: string, data: unknown) => void): () => void;
  subscribe(listener: () => void): () => void;
  getState(): { status: string; session: unknown };
}

/** Télécharge le journal complet d'un dessin (vide s'il n'existe pas encore). */
export type LoadJournal = (doc: string) => Promise<readonly Op[]>;

/** Une vue abonnée à un dessin (`LiveViewEngine` convient). */
export interface FeedTarget {
  load(ops: readonly Op[]): void;
  push(messages: readonly LiveMessage[]): boolean;
}

interface Channel {
  targets: Set<FeedTarget>;
  /** Messages reçus pendant un chargement. */
  waiting: LiveMessage[] | null;
  retry: ReturnType<typeof setTimeout> | null;
}

/** Prévient quand la connexion est (r)établie et la place reprise dans le salon. */
function onReconnect(client: DrawClient, listener: () => void): () => void {
  const ready = () => client.getState().status === "connected" && client.getState().session !== null;
  let was = ready();
  return client.subscribe(() => {
    const is = ready();
    if (is && !was) listener();
    was = is;
  });
}

export class DrawFeed {
  private readonly channels = new Map<string, Channel>();
  private readonly stops: (() => void)[];
  private readonly loadJournal: LoadJournal;

  constructor(client: DrawClient, loadJournal: LoadJournal) {
    this.loadJournal = loadJournal;
    this.stops = [
      client.on("event", (name, data) => {
        const { doc, m } = (data ?? {}) as { doc?: string; m?: LiveMessage[] };
        const channel = doc !== undefined ? this.channels.get(doc) : undefined;
        if (!channel) return;
        if (name === "draw:reset") void this.reload(doc!, channel);
        if (name !== "draw" || !m) return;
        if (channel.waiting) channel.waiting.push(...m);
        else this.deliver(doc!, channel, m);
      }),
      // Des messages ont été perdus pendant la coupure.
      onReconnect(client, () => {
        for (const [doc, channel] of this.channels) void this.reload(doc, channel);
      }),
    ];
  }

  /** Affiche ce dessin dans `target`, et le suit. Renvoie de quoi arrêter. */
  watch(doc: string, target: FeedTarget): () => void {
    let channel = this.channels.get(doc);
    if (!channel) this.channels.set(doc, (channel = { targets: new Set(), waiting: null, retry: null }));
    channel.targets.add(target);
    void this.reload(doc, channel);
    return () => {
      channel.targets.delete(target);
      if (channel.targets.size > 0) return;
      if (channel.retry) clearTimeout(channel.retry);
      if (this.channels.get(doc) === channel) this.channels.delete(doc);
    };
  }

  close(): void {
    for (const stop of this.stops) stop();
    for (const c of this.channels.values()) if (c.retry) clearTimeout(c.retry);
    this.channels.clear();
  }

  private deliver(doc: string, channel: Channel, messages: LiveMessage[]): void {
    let complete = true;
    for (const t of channel.targets) if (!t.push(messages)) complete = false;
    if (!complete) void this.reload(doc, channel);
  }

  private async reload(doc: string, channel: Channel): Promise<void> {
    if (channel.waiting) {
      // Déjà en cours : on recommencera, car ce chargement peut être parti trop tôt.
      channel.retry ??= setTimeout(() => {
        channel.retry = null;
        void this.reload(doc, channel);
      }, 150);
      return;
    }
    channel.waiting = [];
    let ops: readonly Op[] | null = null;
    try {
      ops = await this.loadJournal(doc);
    } catch {
      channel.retry ??= setTimeout(() => {
        channel.retry = null;
        void this.reload(doc, channel);
      }, 1500);
    }
    const waiting = channel.waiting;
    channel.waiting = null;
    if (this.channels.get(doc) !== channel || !ops) return;
    for (const t of channel.targets) t.load(ops);
    if (waiting.length > 0) this.deliver(doc, channel, waiting);
  }
}

/** Ce que `DrawAuthor` attend de la planche (`DrawPadEngine` convient). */
export interface AuthorPad {
  readonly journal: { readonly length: number; readonly log: readonly Op[] };
  load(ops: readonly Op[]): void;
  setDisabled(disabled: boolean): void;
  finish(): void;
}

export interface DrawAuthorOptions {
  client: DrawClient;
  doc: string;
  pad: AuthorPad;
  loadJournal: LoadJournal;
  /** Envoie le journal complet au serveur (route HTTP qui appelle `DrawModule.replace`). */
  saveJournal(doc: string, ops: readonly Op[]): Promise<void>;
  /** Cet appareil tient-il le stylo ? Appelé à chaque changement. */
  onPen?(mine: boolean): void;
  /** Tout est-il enregistré sur le serveur ? Appelé à chaque changement. */
  onSynced?(synced: boolean): void;
}

export class DrawAuthor {
  private readonly o: DrawAuthorOptions;
  private readonly sender: LiveSender;
  private readonly stops: (() => void)[];
  private connection: string | null = null;
  private busy = false;
  private again = false;
  private closed = false;
  private attempts = 0;
  private timer: ReturnType<typeof setTimeout> | null = null;

  constructor(options: DrawAuthorOptions) {
    this.o = options;
    this.sender = new LiveSender({
      send: (m) => options.client.module("draw", { op: "push", doc: options.doc, m }),
      onDesync: () => void this.take(),
    });
    this.sender.pause();
    this.stops = [
      options.client.on("event", (name, data) => {
        if (name !== "draw:pen") return;
        const e = data as { doc: string; connection: string };
        if (e.doc === options.doc && e.connection !== this.connection) this.lose();
      }),
      onReconnect(options.client, () => {
        if (this.connection !== null) void this.take();
      }),
    ];
  }

  /** À brancher sur `PadOptions.onLive`. */
  push = (m: LiveMessage): void => this.sender.push(m);

  /**
   * Prend le stylo sur cet appareil et met les deux journaux d'accord. Le journal ne fait que
   * s'allonger et un seul appareil dessine à la fois : le plus long est donc le plus récent.
   */
  async take(): Promise<void> {
    if (this.busy) {
      this.again = true;
      return;
    }
    if (this.closed) return;
    this.busy = true;
    const { client, doc, pad } = this.o;
    try {
      this.o.onSynced?.(false);
      const { n, connection } = await client.module<{ n: number; connection: string }>("draw", {
        op: "take",
        doc,
      });
      this.connection = connection;
      if (n > pad.journal.length) pad.load(await this.o.loadJournal(doc));
      else {
        // Le trait en cours n'est pas dans le journal : on le termine pour repartir au même point.
        pad.finish();
        if (pad.journal.length > n) await this.o.saveJournal(doc, pad.journal.log);
      }
      this.sender.resume();
      this.attempts = 0;
      pad.setDisabled(false);
      this.o.onPen?.(true);
      this.o.onSynced?.(true);
    } catch {
      // Serveur injoignable : on continue à dessiner, tout sera envoyé à la prochaine tentative.
      if (this.closed) return;
      this.timer ??= setTimeout(
        () => {
          this.timer = null;
          void this.take();
        },
        Math.min(10_000, 500 * 2 ** this.attempts++),
      );
    } finally {
      this.busy = false;
      if (this.again) {
        this.again = false;
        void this.take();
      }
    }
  }

  /** Envoie tout de suite les derniers points. */
  flush(): void {
    this.sender.flush();
  }

  close(): void {
    this.closed = true;
    this.sender.close();
    if (this.timer) clearTimeout(this.timer);
    for (const stop of this.stops) stop();
  }

  private lose(): void {
    this.connection = null;
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
    this.o.pad.setDisabled(true);
    this.sender.pause();
    this.o.onPen?.(false);
  }
}
