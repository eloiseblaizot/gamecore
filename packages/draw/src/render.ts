/**
 * Rendu des opérations sur un canvas.
 *
 * Le même code dessine sur la planche, dans les vignettes, au time-lapse et sur le serveur (avec
 * une implémentation de canvas pour Node). `Painter` garde trois images : les opérations
 * définitives (`frozen`), l'image courante (`base`) et le trait en cours (`overlay`). Annuler
 * ne rejoue donc que les 100 dernières opérations, jamais tout le dessin.
 */

import { UNKNOWN_COLOR, type ColorResolver } from "./color.js";
import type { Journal } from "./journal.js";
import { POINT, type DocSize, type PaintOp, type StrokeOp } from "./ops.js";

/** Contexte 2D minimal : celui du navigateur ou d'une implémentation pour Node. */
export type Context2D = Pick<
  CanvasRenderingContext2D,
  | "save"
  | "restore"
  | "setTransform"
  | "clearRect"
  | "fillRect"
  | "beginPath"
  | "moveTo"
  | "lineTo"
  | "quadraticCurveTo"
  | "arc"
  | "stroke"
  | "fill"
  | "drawImage"
  | "globalAlpha"
  | "globalCompositeOperation"
  | "strokeStyle"
  | "fillStyle"
  | "lineWidth"
  | "lineCap"
  | "lineJoin"
>;

export interface CanvasLike {
  width: number;
  height: number;
}

/** Une image de travail et son contexte. */
export interface Surface {
  canvas: CanvasLike;
  ctx: Context2D;
}

export type SurfaceFactory = (width: number, height: number) => Surface;

export const PAPER = "#ffffff";

const identity: ColorResolver = (c) => (typeof c === "number" ? UNKNOWN_COLOR : c);

const byPressure = (op: StrokeOp) => op.pressure === "size" || op.pressure === "both";
const byOpacity = (op: StrokeOp) => op.pressure === "opacity" || op.pressure === "both";

/** Diamètre au point `i` : même sans appuyer, le trait garde 15 % de sa taille. */
function widthAt(op: StrokeOp, i: number): number {
  if (!byPressure(op)) return op.size;
  return Math.max(0.5, op.size * (0.15 + 0.85 * (op.p[i * POINT + 2]! / 255)));
}

/** Tampons par diamètre, quand l'opacité suit la pression. */
const STAMPS = 6;

function dot(ctx: Context2D, x: number, y: number, diameter: number): void {
  ctx.beginPath();
  ctx.arc(x, y, diameter / 2, 0, Math.PI * 2);
  ctx.fill();
}

/**
 * Trace les morceaux de trait devenus calculables depuis `from` points déjà tracés. Appelé au
 * fil de l'eau ou en une fois, le résultat est identique : chaque morceau ne dépend que de ses
 * trois points. `final` ajoute la pointe.
 */
function traceStroke(ctx: Context2D, op: StrokeOp, from: number, final: boolean): void {
  const { p } = op;
  const n = p.length / POINT;
  const x = (i: number) => p[i * POINT]!;
  const y = (i: number) => p[i * POINT + 1]!;
  const mx = (i: number) => (x(i) + x(i + 1)) / 2;
  const my = (i: number) => (y(i) + y(i + 1)) / 2;
  const fading = byOpacity(op);

  const segment = (x0: number, y0: number, cx: number, cy: number, x1: number, y1: number, i: number) => {
    const width = widthAt(op, i);
    if (!fading) {
      ctx.lineWidth = width;
      ctx.beginPath();
      ctx.moveTo(x0, y0);
      ctx.quadraticCurveTo(cx, cy, x1, y1);
      ctx.stroke();
      return;
    }
    // Opacité variable : des tampons superposés, dont l'accumulation atteint l'opacité voulue.
    const target = 0.05 + 0.95 * (p[i * POINT + 2]! / 255);
    ctx.globalAlpha = 1 - Math.pow(1 - Math.min(target, 0.995), 1 / STAMPS);
    const length = Math.hypot(cx - x0, cy - y0) + Math.hypot(x1 - cx, y1 - cy);
    const steps = Math.max(1, Math.ceil((length * STAMPS) / Math.max(width, 1)));
    for (let s = 1; s <= steps; s++) {
      const t = s / steps;
      const u = 1 - t;
      dot(ctx, u * u * x0 + 2 * u * t * cx + t * t * x1, u * u * y0 + 2 * u * t * cy + t * t * y1, width);
    }
  };

  if (from === 0) {
    if (fading) ctx.globalAlpha = 0.05 + 0.95 * (p[2]! / 255);
    dot(ctx, x(0), y(0), widthAt(op, 0));
  }
  if (n >= 2 && from < 2) segment(x(0), y(0), x(0), y(0), mx(0), my(0), 0);
  for (let i = Math.max(1, from - 1); i < n - 1; i++)
    segment(mx(i - 1), my(i - 1), x(i), y(i), mx(i), my(i), i);
  if (final && n >= 2) segment(mx(n - 2), my(n - 2), x(n - 1), y(n - 1), x(n - 1), y(n - 1), n - 1);
}

export interface PainterOptions {
  size: DocSize;
  createSurface: SurfaceFactory;
  /** Pixels par unité du document (1 par défaut ; 0,25 suffit à une vignette). */
  scale?: number;
  /** Couleur des pastilles numérotées. */
  resolveColor?: ColorResolver;
}

export class Painter {
  readonly base: Surface;
  readonly overlay: Surface;
  private readonly frozen: Surface;
  private frozenCount = 0;
  private live: { op: StrokeOp; drawn: number } | null = null;
  private resolveColor: ColorResolver;
  private readonly size: DocSize;
  private readonly scale: number;
  private readonly createSurface: SurfaceFactory;

  constructor(options: PainterOptions) {
    this.size = options.size;
    this.scale = options.scale ?? 1;
    this.resolveColor = options.resolveColor ?? identity;
    this.createSurface = options.createSurface;
    const make = () => {
      const s = options.createSurface(
        Math.round(options.size.width * this.scale),
        Math.round(options.size.height * this.scale),
      );
      s.ctx.setTransform(this.scale, 0, 0, this.scale, 0, 0);
      return s;
    };
    this.base = make();
    this.overlay = make();
    this.frozen = make();
  }

  // --- Trait en cours -----------------------------------------------------------------

  /** Commence un trait. Il apparaît sur `overlay` (la gomme agit directement sur `base`). */
  begin(op: StrokeOp): void {
    this.live = { op, drawn: 0 };
    this.extend();
  }

  /** Des points ont été ajoutés au trait en cours. */
  extend(): void {
    if (!this.live) return;
    const { op, drawn } = this.live;
    this.stroke(this.target(op).ctx, op, drawn, false);
    this.live.drawn = op.p.length / POINT;
  }

  /** Opacité à appliquer à `overlay` pour voir le trait en cours tel qu'il sera. */
  get overlayOpacity(): number {
    return this.live && this.live.op.tool === "brush" ? this.live.op.opacity / 100 : 1;
  }

  /** Termine le trait en cours : il rejoint l'image. */
  end(): void {
    if (!this.live) return;
    const { op, drawn } = this.live;
    this.stroke(this.target(op).ctx, op, drawn, true);
    if (op.tool === "brush") this.flatten(this.base.ctx, op.opacity);
    this.live = null;
  }

  /** Abandonne le trait en cours (un deuxième doigt vient de se poser). */
  cancel(journal: Journal): void {
    if (!this.live) return;
    const erased = this.live.op.tool === "eraser";
    this.live = null;
    if (erased) this.rebuild(journal);
    else this.clear(this.overlay.ctx);
  }

  // --- Opérations terminées --------------------------------------------------------------

  paint(op: PaintOp): void {
    this.paintOn(this.base.ctx, op);
  }

  /** Reconstruit l'image après une annulation, ou à partir de zéro. */
  rebuild(journal: Journal, recolor = false): void {
    if (recolor || journal.frozen < this.frozenCount) {
      this.clear(this.frozen.ctx);
      this.frozenCount = 0;
    }
    const ops = journal.visible;
    this.settle(journal);
    this.clear(this.base.ctx);
    this.copy(this.base.ctx, this.frozen);
    for (let i = this.frozenCount; i < ops.length; i++) this.paintOn(this.base.ctx, ops[i]!);
  }

  /** Reporte sur `frozen` les opérations devenues définitives. À appeler de temps en temps. */
  settle(journal: Journal): void {
    if (this.live) return; // `overlay`, utilisé pour les traits transparents, est occupé
    for (; this.frozenCount < journal.frozen; this.frozenCount++) {
      this.paintOn(this.frozen.ctx, journal.visible[this.frozenCount]!);
    }
  }

  /** Change la table des couleurs (révélation) et redessine. */
  setColors(resolveColor: ColorResolver, journal: Journal): void {
    this.resolveColor = resolveColor;
    this.rebuild(journal, true);
  }

  /** Image finale sur fond de papier. */
  flattened(): Surface {
    const { width, height } = this.base.canvas;
    const out = this.createSurface(width, height);
    out.ctx.fillStyle = PAPER;
    out.ctx.fillRect(0, 0, width, height);
    out.ctx.drawImage(this.base.canvas as CanvasImageSource, 0, 0);
    return out;
  }

  // --- Interne ------------------------------------------------------------------------------

  private target(op: StrokeOp): Surface {
    return op.tool === "eraser" ? this.base : this.overlay;
  }

  private stroke(ctx: Context2D, op: StrokeOp, from: number, final: boolean): void {
    ctx.save();
    ctx.lineCap = ctx.lineJoin = "round";
    ctx.strokeStyle = ctx.fillStyle = op.tool === "eraser" ? "#000000" : this.resolveColor(op.color);
    // La gomme rend la toile transparente : le papier est dessous, et les calques le resteront aussi.
    if (op.tool === "eraser") ctx.globalCompositeOperation = "destination-out";
    traceStroke(ctx, op, from, final);
    ctx.restore();
  }

  private paintOn(ctx: Context2D, op: PaintOp): void {
    switch (op.t) {
      case "clear":
        this.clear(ctx);
        return;
      case "stroke":
        if (op.tool === "eraser" || (op.opacity === 100 && !byOpacity(op))) {
          this.stroke(ctx, op, 0, true);
          return;
        }
        // Un trait transparent ne doit pas foncer là où il se recouvre : on le pose d'un bloc.
        this.stroke(this.overlay.ctx, op, 0, true);
        this.flatten(ctx, op.opacity);
        return;
    }
  }

  /** Pose `overlay` sur une image avec l'opacité du trait, puis le vide. */
  private flatten(ctx: Context2D, opacity: number): void {
    ctx.save();
    ctx.globalAlpha = opacity / 100;
    this.copy(ctx, this.overlay);
    ctx.restore();
    this.clear(this.overlay.ctx);
  }

  private copy(ctx: Context2D, from: Surface): void {
    ctx.save();
    ctx.setTransform(1, 0, 0, 1, 0, 0);
    ctx.drawImage(from.canvas as CanvasImageSource, 0, 0);
    ctx.restore();
  }

  private clear(ctx: Context2D): void {
    ctx.save();
    ctx.setTransform(1, 0, 0, 1, 0, 0);
    ctx.clearRect(0, 0, this.base.canvas.width, this.base.canvas.height);
    ctx.restore();
  }
}

/** Rendu complet d'un journal, sur fond de papier (vignette figée, image de secours du serveur…). */
export function renderJournal(journal: Journal, options: PainterOptions): Surface {
  const painter = new Painter(options);
  painter.rebuild(journal);
  return painter.flattened();
}
