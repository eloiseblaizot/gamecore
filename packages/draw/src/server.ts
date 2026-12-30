/**
 * Module « draw » : relaie les dessins en direct et en garde le journal.
 *
 *   const draw = drawModule({ canDraw, canSee });
 *   const server = new GameServer({ game, modules: [draw] });
 *   draw.read(roomId, doc)            // journal complet, pour une route HTTP
 *   draw.replace(roomId, doc, ops)    // l'auteur renvoie son journal après une coupure
 *
 * Un dessin (`doc`) est désigné par un identifiant choisi par le jeu ; c'est aussi le jeu qui dit
 * qui dessine et qui regarde. Un dessin n'entre JAMAIS dans l'état du jeu, qui est recopié à
 * chaque action : l'état n'en garde que l'identifiant.
 *
 * Une seule connexion tient le stylo d'un dessin. `take` le prend, pour passer du PC à l'iPad.
 */

import { GameError } from "@gamecore/core";
import type { ModuleContext, Recipient, Sender, ServerModule } from "@gamecore/server";
import { z } from "zod";
import type { Journal } from "./journal.js";
import { LiveJournal, liveMessageSchema } from "./live.js";
import { DEFAULT_JOURNAL_LIMITS, pointCount, type JournalLimits, type Op } from "./ops.js";

export const DRAW_MODULE = "draw";
/** Événement reçu par ceux qui regardent : `{ doc, from, m }`. */
export const DRAW_EVENT = "draw";
/** Le stylo a changé de main : `{ doc, connection }`, à comparer avec la réponse de `take`. */
export const DRAW_PEN_EVENT = "draw:pen";
/** Le dessin a été remplacé en bloc : `{ doc }`, à relire en entier. */
export const DRAW_RESET_EVENT = "draw:reset";

const docSchema = z
  .string()
  .min(1)
  .max(96)
  .regex(/^[\w:.-]+$/);
const requestSchema = z.discriminatedUnion("op", [
  z.strictObject({ op: z.literal("take"), doc: docSchema }),
  z.strictObject({ op: z.literal("push"), doc: docSchema, m: z.array(liveMessageSchema).min(1).max(64) }),
]);

export interface DrawModuleOptions {
  /** Ce membre peut-il dessiner sur ce document, maintenant ? */
  canDraw(ctx: ModuleContext, sender: Sender, doc: string): boolean;
  /**
   * Cette connexion peut-elle voir ce dessin en direct ? L'auteur du message est déjà exclu.
   * Rien n'est envoyé à ceux qui n'y ont pas droit.
   */
  canSee(ctx: ModuleContext, recipient: Recipient, doc: string): boolean;
  /** Contrôle supplémentaire d'une opération (couleurs permises par un effet…). */
  accept?(ctx: ModuleContext, doc: string, op: Op): boolean;
  limits?: Partial<JournalLimits>;
  /** Dessins gardés en mémoire par salon (64 par défaut). */
  maxDocs?: number;
}

interface DrawDoc {
  live: LiveJournal;
  /** Connexion qui tient le stylo. */
  pen: string | null;
}

export interface DrawModule extends ServerModule {
  /** Journal d'un dessin (trait en cours exclu), ou `null`. */
  read(roomId: string, doc: string): Journal | null;
  /**
   * Remplace le journal d'un dessin et prévient ceux qui regardent. À appeler depuis une route HTTP
   * qui a DÉJÀ vérifié l'auteur ; `ops` doit venir de `parseJournal`. Renvoie faux si une
   * opération est refusée ou si le salon n'existe plus.
   */
  replace(roomId: string, doc: string, ops: readonly Op[]): boolean;
  /** Oublie un dessin (déjà enregistré ailleurs). */
  forget(roomId: string, doc: string): void;
}

export function drawModule(options: DrawModuleOptions): DrawModule {
  const limits = { ...DEFAULT_JOURNAL_LIMITS, ...options.limits };
  const maxDocs = options.maxDocs ?? 64;
  const rooms = new Map<string, { ctx: ModuleContext; docs: Map<string, DrawDoc> }>();

  const roomOf = (ctx: ModuleContext) => {
    let room = rooms.get(ctx.roomId);
    if (!room) rooms.set(ctx.roomId, (room = { ctx, docs: new Map() }));
    return room;
  };
  const docOf = (docs: Map<string, DrawDoc>, id: string): DrawDoc => {
    let doc = docs.get(id);
    if (!doc) {
      if (docs.size >= maxDocs) throw new GameError("RATE_LIMITED", "Trop de dessins en cours.");
      docs.set(id, (doc = { live: new LiveJournal(), pen: null }));
    }
    return doc;
  };
  const accepts = (ctx: ModuleContext, doc: string, op: Op) => options.accept?.(ctx, doc, op) ?? true;

  return {
    name: DRAW_MODULE,
    handles: ["module"],

    onAttach(ctx) {
      roomOf(ctx);
    },

    handle(ctx, sender, message) {
      if (message.t !== "module") return undefined;
      const parsed = requestSchema.safeParse(message.data);
      if (!parsed.success) throw new GameError("BAD_REQUEST", "Dessin invalide.");
      const { data } = parsed;
      if (!options.canDraw(ctx, sender, data.doc))
        throw new GameError("FORBIDDEN", "Tu ne peux pas dessiner ici maintenant.");
      const doc = docOf(roomOf(ctx).docs, data.doc);
      const watchers = (r: Recipient) =>
        r.connectionId !== sender.connectionId && options.canSee(ctx, r, data.doc);

      if (data.op === "take") {
        doc.pen = sender.connectionId;
        // Le trait laissé en plan par l'ancien appareil est gardé : aucun point n'est perdu.
        if (doc.live.open) {
          const m = { k: "e" as const, n: doc.live.journal.length };
          doc.live.apply(m);
          ctx.send(watchers, {
            t: "event",
            name: DRAW_EVENT,
            data: { doc: data.doc, from: sender.memberId, m: [m] },
          });
        }
        ctx.send((r) => r.memberId === sender.memberId && r.connectionId !== sender.connectionId, {
          t: "event",
          name: DRAW_PEN_EVENT,
          data: { doc: data.doc, connection: sender.connectionId },
        });
        return { n: doc.live.journal.length, connection: sender.connectionId };
      }

      if (doc.pen !== sender.connectionId)
        throw new GameError("FORBIDDEN", "Ce dessin continue sur un autre appareil.");
      for (const m of data.m) {
        const op = m.k === "b" || m.k === "o" ? m.op : null;
        if (op && !accepts(ctx, data.doc, op)) throw new GameError("RULE", "Outil ou couleur non autorisés.");
        const added = m.k === "p" ? m.p.length / 3 : op ? pointCount(op) : 0;
        if (doc.live.points + added > limits.maxPoints || doc.live.journal.length >= limits.maxOps)
          throw new GameError("RULE", "Ce dessin est trop chargé.");
        // `RULE` et non une erreur silencieuse : l'auteur doit renvoyer son journal complet.
        if (!doc.live.apply(m)) throw new GameError("RULE", "Dessin désynchronisé.");
      }
      ctx.send(watchers, {
        t: "event",
        name: DRAW_EVENT,
        data: { doc: data.doc, from: sender.memberId, m: data.m },
      });
      return { n: doc.live.journal.length };
    },

    onRoomClose(ctx) {
      rooms.delete(ctx.roomId);
    },

    read: (roomId, doc) => rooms.get(roomId)?.docs.get(doc)?.live.journal ?? null,

    replace(roomId, id, ops) {
      const room = rooms.get(roomId);
      if (!room || !ops.every((op) => accepts(room.ctx, id, op))) return false;
      docOf(room.docs, id).live = new LiveJournal(ops);
      room.ctx.send((r) => options.canSee(room.ctx, r, id), {
        t: "event",
        name: DRAW_RESET_EVENT,
        data: { doc: id },
      });
      return true;
    },

    forget(roomId, doc) {
      rooms.get(roomId)?.docs.delete(doc);
    },
  };
}
