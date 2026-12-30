/**
 * Dessin vu en direct : vignette d'un autre joueur, ou vue agrandie de son propre iPad.
 *
 * Les points arrivent par lots, une douzaine de fois par seconde. Les afficher tels quels donnerait
 * un trait saccadé : ils sont étalés sur la durée d'un lot. Les données, elles, sont à jour tout
 * de suite.
 */

import type { ColorResolver } from "./color.js";
import { createDomSurface, layerStyle, releaseSurface, type DomSurface } from "./dom.js";
import { Journal } from "./journal.js";
import { LiveJournal, type LiveMessage } from "./live.js";
import { POINT, type DocSize, type Op, type StrokeOp } from "./ops.js";
import { PAPER, Painter } from "./render.js";

export interface LiveViewOptions {
  size: DocSize;
  /** Pixels par unité du document (1 pour une grande vue, 0,25 pour une vignette). */
  scale?: number;
  resolveColor?: ColorResolver;
  /** Durée d'étalement d'un lot (90 ms par défaut, 0 pour tout afficher aussitôt). */
  smoothMs?: number;
}

/** Au-delà de tant de points en retard (onglet masqué, reprise), on affiche tout d'un coup. */
const CATCH_UP = 4000;

export class LiveViewEngine {
  private readonly root: HTMLDivElement;
  private readonly painter: Painter;
  private readonly surfaces: DomSurface[] = [];
  private readonly smoothMs: number;
  private data = new LiveJournal([], true);
  /** Ce qui est affiché, en léger retard sur `data`. */
  private shown = new Journal();
  private stroke: StrokeOp | null = null;
  private queue: LiveMessage[] = [];
  private pendingPoints = 0;
  private frame = 0;
  private lastFrame = 0;
  private visible = true;

  constructor(host: HTMLElement, options: LiveViewOptions) {
    this.smoothMs = options.smoothMs ?? 90;
    this.painter = new Painter({
      size: options.size,
      scale: options.scale,
      resolveColor: options.resolveColor,
      createSurface: (w, h) => {
        const s = createDomSurface(w, h);
        this.surfaces.push(s);
        return s;
      },
    });
    this.root = document.createElement("div");
    this.root.style.cssText = `position:relative;width:100%;aspect-ratio:${options.size.width}/${options.size.height};background:${PAPER};overflow:hidden;`;
    for (const s of [this.painter.base, this.painter.overlay] as DomSurface[]) {
      s.canvas.style.cssText = layerStyle;
      this.root.append(s.canvas);
    }
    host.append(this.root);
  }

  get journal(): Journal {
    return this.data.journal;
  }

  /** Affiche un journal complet. */
  load(ops: readonly Op[]): void {
    this.data = new LiveJournal(ops, true);
    this.sync();
  }

  /** Applique des messages en direct ; renvoie faux s'il en manque (rappeler `load`). */
  push(messages: readonly LiveMessage[]): boolean {
    for (const m of messages) {
      const known = m.n < this.data.journal.length;
      const orphan = m.k === "p" && !this.data.open;
      if (!this.data.apply(m)) return false;
      if (known || orphan || !this.visible) continue;
      this.queue.push(m);
      if (m.k === "b") this.pendingPoints += m.op.p.length / POINT;
      if (m.k === "p") this.pendingPoints += m.p.length / POINT;
    }
    if (this.visible) {
      if (this.pendingPoints > CATCH_UP) this.sync();
      else if (this.smoothMs === 0) this.advance(Infinity);
      else this.frame ||= requestAnimationFrame((t) => this.tick(t));
    }
    return true;
  }

  /** Suspend le rendu d'une vignette masquée ; elle se remet à jour en revenant. */
  setVisible(visible: boolean): void {
    if (this.visible === visible) return;
    this.visible = visible;
    if (visible) this.sync();
    else this.reset();
  }

  setColors(resolveColor: ColorResolver): void {
    this.sync();
    this.painter.setColors(resolveColor, this.shown);
  }

  destroy(): void {
    this.reset();
    this.root.remove();
    for (const s of this.surfaces) releaseSurface(s);
  }

  // --- Interne ------------------------------------------------------------------------------

  private reset(): void {
    cancelAnimationFrame(this.frame);
    this.frame = this.lastFrame = this.pendingPoints = 0;
    this.queue = [];
  }

  /** Affiche d'un coup l'état exact des données. */
  private sync(): void {
    this.reset();
    this.painter.cancel(this.shown);
    this.shown = new Journal(this.data.journal.log);
    this.painter.rebuild(this.shown);
    this.stroke = null;
    const { open } = this.data;
    if (open) this.begin({ ...open, p: [...open.p] });
    this.showOverlay();
  }

  private tick(now: number): void {
    const elapsed = this.lastFrame > 0 ? Math.min(100, now - this.lastFrame) : 16;
    this.lastFrame = now;
    this.advance(Math.max(1, Math.ceil((this.pendingPoints * elapsed) / this.smoothMs)));
    if (this.queue.length > 0) this.frame = requestAnimationFrame((t) => this.tick(t));
    else this.frame = this.lastFrame = 0;
  }

  /** Affiche jusqu'à `budget` points, et toutes les opérations rencontrées en chemin. */
  private advance(budget: number): void {
    while (this.queue.length > 0) {
      const m = this.queue[0]!;
      if (m.k === "b" || m.k === "p") {
        if (budget <= 0) break;
        const p = m.k === "b" ? m.op.p : m.p;
        const take = Math.min(p.length, budget === Infinity ? p.length : budget * POINT);
        budget -= take / POINT;
        this.pendingPoints -= take / POINT;
        const head = p.slice(0, take);
        if (m.k === "b") this.begin({ ...m.op, p: head });
        else if (this.stroke) {
          for (const v of head) this.stroke.p.push(v);
          this.painter.extend();
        }
        if (take < p.length) this.queue[0] = { k: "p", n: m.n, p: p.slice(take) };
        else this.queue.shift();
        continue;
      }
      this.queue.shift();
      if (m.k === "e") {
        this.painter.end();
        this.stroke = null;
        // Même objet que dans les données : les points ne sont pas gardés deux fois.
        this.shown.append(this.data.journal.log[m.n]!);
        this.painter.settle(this.shown);
      } else {
        const change = this.shown.append(m.op);
        if (change.kind === "paint") this.painter.paint(change.op);
        else if (change.kind === "rebuild") this.painter.rebuild(this.shown);
      }
      this.showOverlay();
    }
  }

  private begin(op: StrokeOp): void {
    this.stroke = op;
    this.painter.begin(op);
    this.showOverlay();
  }

  private showOverlay(): void {
    (this.painter.overlay as DomSurface).canvas.style.opacity = String(this.painter.overlayOpacity);
  }
}
