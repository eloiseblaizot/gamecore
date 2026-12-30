/**
 * Protocole en direct : un dessin envoyé au fil de l'eau, par lots.
 *
 * Chaque message porte `n`, la position de l'opération dans le journal. Un récepteur sait donc
 * s'il a tout reçu ; s'il lui manque quelque chose, il redemande le journal complet.
 */

import { z } from "zod";
import { Journal } from "./journal.js";
import { POINT, opSchema, pointsSchema, strokeSchema, type Op, type StrokeOp } from "./ops.js";

const n = z.number().int().min(0).max(1_000_000);
/** Points par lot : un lot de cette taille reste sous les 16 Kio d'un message gamecore. */
export const MAX_BATCH_POINTS = 800;

export const liveMessageSchema = z.discriminatedUnion("k", [
  /** Début d'un trait, avec ses premiers points. */
  z.strictObject({ k: z.literal("b"), n, op: strokeSchema.extend({ p: pointsSchema(MAX_BATCH_POINTS) }) }),
  /** Suite du trait en cours. */
  z.strictObject({ k: z.literal("p"), n, p: pointsSchema(MAX_BATCH_POINTS) }),
  /** Fin du trait. */
  z.strictObject({ k: z.literal("e"), n }),
  /** Opération complète (annuler, tout effacer…). */
  z.strictObject({ k: z.literal("o"), n, op: opSchema }),
]);
export type LiveMessage = z.infer<typeof liveMessageSchema>;

/**
 * Applique les messages en direct à un journal. `apply` renvoie faux s'il manque quelque chose
 * (il faut alors repartir du journal complet) ; un message déjà connu est ignoré.
 *
 * `lenient` : ce récepteur a pu arriver au milieu d'un trait, dont il n'a pas le début. Il ignore
 * alors la suite de ce trait, et n'est incomplet qu'à sa fin.
 */
export class LiveJournal {
  journal: Journal;
  /** Trait en cours, pas encore dans le journal. */
  open: StrokeOp | null = null;

  private readonly lenient: boolean;

  constructor(ops: readonly Op[] = [], lenient = false) {
    this.journal = new Journal(ops);
    this.lenient = lenient;
  }

  apply(m: LiveMessage): boolean {
    const at = this.journal.length;
    if (m.n < at) return true;
    if (m.n > at) return false;
    switch (m.k) {
      case "b":
        this.open = { ...m.op, p: [...m.op.p] };
        return true;
      case "p":
        if (!this.open) return this.lenient;
        for (const v of m.p) this.open.p.push(v);
        return true;
      case "e":
        if (!this.open) return false;
        this.journal.append(this.open);
        this.open = null;
        return true;
      case "o":
        this.open = null;
        this.journal.append(m.op);
        return true;
    }
  }

  get points(): number {
    return this.journal.points + (this.open ? this.open.p.length / POINT : 0);
  }
}

export interface LiveSenderOptions {
  /** Envoie un lot ; doit rejeter si le serveur le refuse. */
  send(batch: LiveMessage[]): Promise<unknown>;
  /** Un lot n'est pas passé (coupure, refus) : le serveur doit recevoir le journal complet. */
  onDesync(): void;
  /** Lots par seconde (12 par défaut). */
  rate?: number;
}

/** Regroupe les messages de l'auteur et les envoie à rythme constant. */
export class LiveSender {
  private queue: LiveMessage[] = [];
  private timer: ReturnType<typeof setTimeout> | null = null;
  private last = 0;
  private broken = false;
  private closed = false;
  private readonly options: LiveSenderOptions;
  private readonly gap: number;

  constructor(options: LiveSenderOptions) {
    this.options = options;
    this.gap = 1000 / (options.rate ?? 12);
  }

  push(m: LiveMessage): void {
    if (this.closed || this.broken) return;
    const last = this.queue.at(-1);
    // Les points d'un même trait s'ajoutent au message en attente.
    if (m.k === "p" && last && last.n === m.n) {
      const p = last.k === "b" ? last.op.p : last.k === "p" ? last.p : null;
      if (p) {
        for (const v of m.p) p.push(v);
        this.schedule();
        return;
      }
    }
    this.queue.push(
      m.k === "b" ? { ...m, op: { ...m.op, p: [...m.op.p] } } : m.k === "p" ? { ...m, p: [...m.p] } : m,
    );
    this.schedule();
  }

  /** Reprend après une resynchronisation : les messages en attente sont déjà dans le journal envoyé. */
  resume(): void {
    this.broken = false;
    this.queue = [];
  }

  /** Oublie les messages en attente jusqu'au prochain `resume` (connexion perdue, par exemple). */
  pause(): void {
    this.broken = true;
    this.queue = [];
  }

  /** Envoie tout de suite ce qui attend. */
  flush(): void {
    if (this.timer !== null) clearTimeout(this.timer);
    this.timer = null;
    if (this.queue.length === 0 || this.broken || this.closed) return;
    const batch = this.take();
    this.last = Date.now();
    this.options.send(batch).catch(() => {
      if (this.broken || this.closed) return;
      this.pause();
      this.options.onDesync();
    });
    if (this.queue.length > 0) this.schedule();
  }

  close(): void {
    this.flush();
    this.closed = true;
    if (this.timer !== null) clearTimeout(this.timer);
  }

  private schedule(): void {
    this.timer ??= setTimeout(() => this.flush(), Math.max(0, this.last + this.gap - Date.now()));
  }

  /** Prélève un lot d'au plus `MAX_BATCH_POINTS` points, en coupant un trait trop long. */
  private take(): LiveMessage[] {
    const batch: LiveMessage[] = [];
    let room = MAX_BATCH_POINTS * POINT;
    while (this.queue.length > 0 && batch.length < 64) {
      const m = this.queue[0]!;
      const p = m.k === "b" ? m.op.p : m.k === "p" ? m.p : null;
      if (!p || p.length <= room) {
        batch.push(this.queue.shift()!);
        room -= p?.length ?? 0;
        continue;
      }
      if (room > 0) {
        const head = p.slice(0, room);
        batch.push(m.k === "b" ? { ...m, op: { ...m.op, p: head } } : { k: "p", n: m.n, p: head });
        this.queue[0] = { k: "p", n: m.n, p: p.slice(room) };
      }
      break;
    }
    return batch;
  }
}
