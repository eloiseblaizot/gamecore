/**
 * Journal d'un dessin : la suite complète des opérations, et ce qui est visible après les
 * annulations. Purement logique, sans canvas : le serveur l'utilise aussi.
 *
 * Le journal ne fait que s'allonger. Deux copies de même longueur sont donc identiques, ce qui
 * rend la synchronisation simple : « où en es-tu ? », puis envoyer la suite.
 */

import { UNDO_LIMIT, pointCount, type Op, type PaintOp } from "./ops.js";

/** Ce qu'une opération change à l'image. */
export type Change =
  /** Une opération s'ajoute par-dessus le reste. */
  | { kind: "paint"; op: PaintOp }
  /** L'image doit être reconstruite (annulation). */
  | { kind: "rebuild" }
  /** Rien (annulation impossible…). */
  | { kind: "none" };

export class Journal {
  private readonly log_: Op[] = [];
  private done: PaintOp[] = [];
  private undone: PaintOp[] = [];
  private frozen_ = 0;
  private points_ = 0;

  constructor(ops: readonly Op[] = []) {
    for (const op of ops) this.append(op);
  }

  append(op: Op): Change {
    this.log_.push(op);
    this.points_ += pointCount(op);
    if (op.t === "undo") {
      if (!this.canUndo) return { kind: "none" };
      this.undone.push(this.done.pop()!);
      return { kind: "rebuild" };
    }
    if (op.t === "redo") {
      const again = this.undone.pop();
      if (!again) return { kind: "none" };
      this.done.push(again);
      return { kind: "paint", op: again };
    }
    this.undone = [];
    this.done.push(op);
    this.frozen_ = Math.max(this.frozen_, this.done.length - UNDO_LIMIT);
    return { kind: "paint", op };
  }

  /** Nombre d'opérations enregistrées, annulations comprises. */
  get length(): number {
    return this.log_.length;
  }

  get points(): number {
    return this.points_;
  }

  /** Toutes les opérations, dans l'ordre. */
  get log(): readonly Op[] {
    return this.log_;
  }

  /** Les opérations visibles, une fois les annulations appliquées. */
  get visible(): readonly PaintOp[] {
    return this.done;
  }

  /** Les `frozen` premières opérations visibles ne peuvent plus être annulées. */
  get frozen(): number {
    return this.frozen_;
  }

  get canUndo(): boolean {
    return this.done.length > this.frozen_;
  }

  get canRedo(): boolean {
    return this.undone.length > 0;
  }

  /** Rien à voir : aucune opération, tout annulé, tout effacé, ou seulement des coups de gomme. */
  get isEmpty(): boolean {
    for (let i = this.done.length - 1; i >= 0; i--) {
      const op = this.done[i]!;
      if (op.t === "clear") return true;
      if (op.t !== "stroke" || op.tool === "brush") return false;
    }
    return true;
  }
}
