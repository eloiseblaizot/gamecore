/**
 * Planche à dessin : un seul code pour la souris, la tablette graphique, l'iPad au stylet et au
 * doigt, grâce aux Pointer Events.
 *
 * - Un trait s'affiche immédiatement, sans attendre le réseau ni React.
 * - Dès qu'un stylet est vu, les doigts ne servent plus qu'à naviguer : la paume ne dessine pas.
 * - Sans stylet, un doigt dessine. Si un deuxième doigt se pose aussitôt, c'était le début d'un
 *   geste : le trait est abandonné (il n'a pas encore été transmis).
 * - Pincer zoome et pivote, deux doigts déplacent, un appui à deux doigts annule, à trois rétablit.
 */

import type { ColorRef, ColorResolver } from "./color.js";
import { createDomSurface, layerStyle, releaseSurface, toPng, type DomSurface } from "./dom.js";
import { Journal } from "./journal.js";
import type { LiveMessage } from "./live.js";
import {
  MARGIN,
  MAX_STROKE_POINTS,
  POINT,
  type DocSize,
  type Op,
  type PressureMode,
  type StrokeOp,
} from "./ops.js";
import { PAPER, Painter } from "./render.js";
import { fitView, toCss, toDoc, transformView, type Point, type View } from "./view.js";

export interface PadTools {
  tool: "brush" | "eraser";
  color: ColorRef;
  size: number;
  /** De 1 à 100. */
  opacity: number;
  eraserSize: number;
  pressure: PressureMode;
  /** Lissage du trait, de 0 (brut) à 1 ; utile à la souris. */
  smoothing: number;
}

export const DEFAULT_TOOLS: PadTools = {
  tool: "brush",
  color: "#1b1b22",
  size: 12,
  opacity: 100,
  eraserSize: 48,
  pressure: "size",
  smoothing: 0.35,
};

/** Ce que la planche sait du dernier pointeur, pour une page « Tester mon stylet ». */
export interface PointerInfo {
  type: "mouse" | "pen" | "touch";
  /** De 0 à 1. */
  pressure: number;
  /** La pression a déjà varié : le stylet la transmet vraiment. */
  pressureWorks: boolean;
  eraser: boolean;
}

export interface PadOptions {
  size: DocSize;
  tools?: Partial<PadTools>;
  journal?: Journal;
  resolveColor?: ColorResolver;
  /** Une opération est terminée et ajoutée au journal. */
  onOp?(op: Op, index: number): void;
  /** Messages en direct, au fil du trait. */
  onLive?(message: LiveMessage): void;
  /** Le journal ou la vue a changé (boutons annuler et rétablir, zoom…). */
  onChange?(): void;
  onPointer?(info: PointerInfo): void;
  /** Marge autour de la toile à l'ouverture (pixels). */
  margin?: number;
}

interface Contact extends Point {
  type: string;
  /** Position de départ. */
  x0: number;
  y0: number;
}
interface ActiveStroke {
  pointerId: number;
  op: StrokeOp;
  /** Points déjà transmis en direct (0 : rien, le trait peut encore être abandonné). */
  sent: number;
  startedAt: number;
  start: Point;
  smooth: Point;
}

/** Tant que le doigt n'a ni bougé de tant de pixels, ni duré tant de millisecondes, un geste reste possible. */
const TENTATIVE_PX = 8;
const TENTATIVE_MS = 120;
const TAP_MS = 300;
const TAP_PX = 12;
const MAX_ZOOM = 16;
/** Un pincement ne fait pivoter la toile qu'au-delà de cet angle, et la redresse en dessous. */
const TURN_THRESHOLD = (8 * Math.PI) / 180;
const PEN_ERASER_BUTTON = 32;

export class DrawPadEngine {
  journal: Journal;
  private readonly host: HTMLElement;
  private readonly stage: HTMLDivElement;
  private readonly cursor: HTMLDivElement;
  private readonly painter: Painter;
  private readonly options: PadOptions;
  private readonly surfaces: DomSurface[] = [];
  private readonly abort = new AbortController();
  private readonly observer: ResizeObserver;
  private tools_: PadTools;
  private view: View = { x: 0, y: 0, scale: 1, angle: 0 };
  /** La toile est ajustée à la zone : la suivre quand elle change de taille. */
  private fitted = true;
  private disabled_ = false;
  private penSeen = false;
  private pressures = new Set<number>();
  private spaceHeld = false;
  private hover: (Point & { visible: boolean }) | null = null;

  private readonly contacts = new Map<number, Contact>();
  private stroke: ActiveStroke | null = null;
  private pan: { id: number; last: Point } | null = null;
  private gesture: {
    ids: number[];
    view: View;
    from: Point;
    distance: number;
    angle: number;
    turning: boolean;
  } | null = null;
  /** Suite d'appuis en cours : combien de doigts, depuis quand, ont-ils bougé ? */
  private tap: { count: number; since: number; moved: boolean } | null = null;

  constructor(host: HTMLElement, options: PadOptions) {
    this.host = host;
    this.options = options;
    this.tools_ = { ...DEFAULT_TOOLS, ...options.tools };
    this.journal = options.journal ?? new Journal();
    const { width, height } = options.size;
    this.painter = new Painter({
      size: options.size,
      resolveColor: options.resolveColor,
      createSurface: (w, h) => {
        const s = createDomSurface(w, h);
        this.surfaces.push(s);
        return s;
      },
    });

    if (getComputedStyle(host).position === "static") host.style.position = "relative";
    host.style.overflow = "hidden";
    host.style.touchAction = "none";
    host.style.userSelect = "none";
    host.style.setProperty("-webkit-user-select", "none");
    host.style.setProperty("-webkit-touch-callout", "none");
    host.style.setProperty("-webkit-tap-highlight-color", "transparent");
    this.stage = document.createElement("div");
    this.stage.style.cssText = `position:absolute;left:0;top:0;width:${width}px;height:${height}px;transform-origin:0 0;background:${PAPER};`;
    for (const s of [this.painter.base, this.painter.overlay] as DomSurface[]) {
      s.canvas.style.cssText = layerStyle;
      this.stage.append(s.canvas);
    }
    this.cursor = document.createElement("div");
    this.cursor.style.cssText =
      "position:absolute;left:0;top:0;border-radius:50%;pointer-events:none;display:none;box-sizing:border-box;border:1px solid #000;box-shadow:0 0 0 1px #fff;";
    host.append(this.stage, this.cursor);
    this.painter.rebuild(this.journal);

    this.observer = new ResizeObserver(() => (this.fitted ? this.fit() : undefined));
    this.observer.observe(host);
    this.fit();
    this.listen();
  }

  // --- API ------------------------------------------------------------------------------

  get tools(): Readonly<PadTools> {
    return this.tools_;
  }

  setTools(tools: Partial<PadTools>): void {
    this.tools_ = { ...this.tools_, ...tools };
    this.updateCursor();
  }

  get disabled(): boolean {
    return this.disabled_;
  }

  /** Bloque le dessin (temps écoulé, autre appareil…) en terminant le trait en cours ; la navigation reste possible. */
  setDisabled(disabled: boolean): void {
    if (disabled) this.finish();
    this.disabled_ = disabled;
    this.updateCursor();
  }

  /** Un stylet a été utilisé sur cette planche. */
  get hasPen(): boolean {
    return this.penSeen;
  }

  get canUndo(): boolean {
    return this.journal.canUndo;
  }
  get canRedo(): boolean {
    return this.journal.canRedo;
  }

  undo(): void {
    if (this.journal.canUndo) this.apply({ t: "undo" });
  }
  redo(): void {
    if (this.journal.canRedo) this.apply({ t: "redo" });
  }
  clear(): void {
    if (!this.journal.isEmpty) this.apply({ t: "clear" });
  }

  /** Remplace le dessin (reprise après une coupure, passage d'un appareil à l'autre). */
  load(ops: readonly Op[]): void {
    this.painter.cancel(this.journal);
    this.stroke = null;
    this.journal = new Journal(ops);
    this.painter.rebuild(this.journal);
    this.options.onChange?.();
  }

  setColors(resolveColor: ColorResolver): void {
    this.finish();
    this.painter.setColors(resolveColor, this.journal);
  }

  /** Termine le trait en cours, s'il y en a un. */
  finish(): void {
    if (this.stroke) this.endStroke();
  }

  /** Image PNG du dessin, sur fond de papier. */
  async toPng(): Promise<Blob> {
    this.finish();
    const flat = this.painter.flattened();
    try {
      return await toPng(flat);
    } finally {
      releaseSurface(flat);
      this.surfaces.splice(this.surfaces.indexOf(flat as DomSurface), 1);
    }
  }

  /** Affiche toute la toile. */
  fit(): void {
    this.fitted = true;
    this.setView(
      fitView(this.options.size, this.host.clientWidth, this.host.clientHeight, this.options.margin ?? 0),
    );
  }

  zoomBy(factor: number): void {
    const center = { x: this.host.clientWidth / 2, y: this.host.clientHeight / 2 };
    this.zoomAt(center, factor);
  }

  /** Zoom par rapport à la toile entière (1 = toute la toile visible). */
  get zoom(): number {
    return this.view.scale / this.fitScale();
  }

  destroy(): void {
    this.abort.abort();
    this.observer.disconnect();
    this.stage.remove();
    this.cursor.remove();
    for (const s of this.surfaces) releaseSurface(s);
  }

  // --- Opérations ------------------------------------------------------------------------

  private apply(op: Op): void {
    if (this.disabled_) return;
    this.finish();
    const index = this.journal.length;
    const change = this.journal.append(op);
    if (change.kind === "paint") this.painter.paint(change.op);
    else if (change.kind === "rebuild") this.painter.rebuild(this.journal);
    this.options.onLive?.({ k: "o", n: index, op });
    this.options.onOp?.(op, index);
    this.options.onChange?.();
  }

  private beginStroke(e: PointerEvent, at: Point): void {
    const t = this.tools_;
    const eraser = t.tool === "eraser" || (e.buttons & PEN_ERASER_BUTTON) !== 0;
    const p = toDoc(this.view, at);
    const op: StrokeOp = {
      t: "stroke",
      tool: eraser ? "eraser" : "brush",
      color: t.color,
      size: Math.round(eraser ? t.eraserSize : t.size),
      opacity: eraser ? 100 : Math.round(t.opacity),
      // Seul un stylet transmet une pression ; ailleurs, l'épaisseur est constante.
      pressure: e.pointerType === "pen" ? t.pressure : "none",
      p: [...this.docPoint(p), this.pressureOf(e)],
    };
    this.stroke = { pointerId: e.pointerId, op, sent: 0, startedAt: e.timeStamp, start: at, smooth: p };
    this.painter.begin(op);
    this.showOverlay();
    // Un doigt peut être le début d'un geste : on attend avant de transmettre.
    if (e.pointerType !== "touch") this.transmit();
  }

  private extendStroke(e: PointerEvent): void {
    const s = this.stroke!;
    const list = e.getCoalescedEvents?.() ?? [];
    for (const q of list.length > 0 ? list : [e]) {
      const target = toDoc(this.view, this.local(q));
      const keep = Math.min(0.95, Math.max(0, this.tools_.smoothing)) * (q.pointerType === "pen" ? 0.5 : 1);
      s.smooth = {
        x: target.x + (s.smooth.x - target.x) * keep,
        y: target.y + (s.smooth.y - target.y) * keep,
      };
      this.addPoint(s.smooth, this.pressureOf(q));
    }
    this.painter.extend();
    if (s.sent > 0) this.transmit();
    else {
      const at = this.local(e);
      const moved = Math.hypot(at.x - s.start.x, at.y - s.start.y);
      if (moved > TENTATIVE_PX || e.timeStamp - s.startedAt > TENTATIVE_MS) this.transmit();
    }
    // Trait interminable : on en commence un autre au même endroit.
    if (s.op.p.length / POINT >= MAX_STROKE_POINTS - 1) {
      this.endStroke();
      this.beginStroke(e, this.local(e));
    }
  }

  private addPoint(at: Point, pressure: number): void {
    const { p } = this.stroke!.op;
    if (p.length / POINT >= MAX_STROKE_POINTS) return;
    const [x, y] = this.docPoint(at);
    const n = p.length;
    const near = Math.hypot(x - p[n - 3]!, y - p[n - 2]!);
    if (near < 1.5 && Math.abs(pressure - p[n - 1]!) < 12) return;
    p.push(x, y, pressure);
  }

  private endStroke(e?: PointerEvent): void {
    const s = this.stroke!;
    if (e) {
      // Le lissage laisse le trait en retard sur le pointeur : on le termine là où il s'est levé.
      const last = s.op.p.at(-1)!;
      this.addPoint(toDoc(this.view, this.local(e)), last);
      this.painter.extend();
    }
    this.transmit();
    this.stroke = null;
    this.painter.end();
    this.showOverlay();
    const index = this.journal.length;
    this.journal.append(s.op);
    this.painter.settle(this.journal);
    this.options.onLive?.({ k: "e", n: index });
    this.options.onOp?.(s.op, index);
    this.options.onChange?.();
  }

  private cancelStroke(): void {
    this.stroke = null;
    this.painter.cancel(this.journal);
    this.showOverlay();
  }

  /** Transmet les points ajoutés depuis la dernière fois. */
  private transmit(): void {
    const s = this.stroke!;
    const { p } = s.op;
    const n = this.journal.length;
    if (s.sent === 0) this.options.onLive?.({ k: "b", n, op: { ...s.op, p: [...p] } });
    else if (p.length > s.sent) this.options.onLive?.({ k: "p", n, p: p.slice(s.sent) });
    s.sent = p.length;
  }

  private showOverlay(): void {
    (this.painter.overlay as DomSurface).canvas.style.opacity = String(this.painter.overlayOpacity);
  }

  private docPoint(p: Point): [number, number] {
    const { width, height } = this.options.size;
    const clamp = (v: number, max: number) => Math.round(Math.min(max + MARGIN, Math.max(-MARGIN, v)));
    return [clamp(p.x, width), clamp(p.y, height)];
  }

  private pressureOf(e: PointerEvent): number {
    return e.pointerType === "pen" ? Math.round(Math.min(1, Math.max(0, e.pressure)) * 255) : 255;
  }

  // --- Pointeurs ----------------------------------------------------------------------------

  private listen(): void {
    const { signal } = this.abort;
    const el = this.host;
    const on = <K extends keyof HTMLElementEventMap>(type: K, fn: (e: HTMLElementEventMap[K]) => void) =>
      el.addEventListener(type, fn, { signal, passive: false });
    on("pointerdown", (e) => this.down(e));
    on("pointermove", (e) => this.move(e));
    on("pointerup", (e) => this.up(e, false));
    on("pointercancel", (e) => this.up(e, true));
    on("pointerleave", () => {
      this.hover = null;
      this.updateCursor();
    });
    on("wheel", (e) => this.wheel(e));
    // iPadOS : défilement, loupe, sélection, zoom de page et menu d'appui long.
    const stop = (e: Event) => e.preventDefault();
    for (const type of [
      "touchstart",
      "touchmove",
      "touchend",
      "contextmenu",
      "selectstart",
      "dblclick",
      "dragstart",
    ]) {
      el.addEventListener(type, stop, { signal, passive: false });
    }
    for (const type of ["gesturestart", "gesturechange"])
      el.addEventListener(type, stop, { signal, passive: false });
    // Espace maintenu : déplacer la toile à la souris.
    window.addEventListener(
      "keydown",
      (e) => {
        if (e.code !== "Space" || isTyping(e.target)) return;
        if (this.hover) e.preventDefault();
        this.spaceHeld = true;
        this.updateCursor();
      },
      { signal },
    );
    const release = () => {
      this.spaceHeld = false;
      this.updateCursor();
    };
    window.addEventListener("keyup", (e) => (e.code === "Space" ? release() : undefined), { signal });
    window.addEventListener("blur", release, { signal });
  }

  private down(e: PointerEvent): void {
    e.preventDefault();
    try {
      this.host.setPointerCapture(e.pointerId);
    } catch {
      // Pointeur déjà relâché : sans importance.
    }
    const at = this.local(e);
    this.report(e);
    if (e.pointerType === "touch") return this.touchDown(e, at);

    if (e.pointerType === "pen") {
      this.penSeen = true;
      // La main s'est posée juste avant le stylet : ce que faisaient les doigts ne compte plus.
      if (this.stroke) this.cancelStroke();
      this.gesture = this.tap = null;
      this.contacts.clear();
    }
    if (e.button === 1 || (e.button === 0 && this.spaceHeld)) {
      this.pan = { id: e.pointerId, last: at };
      return;
    }
    const draws = e.button === 0 || e.button === 5;
    if (draws && !this.disabled_ && !this.stroke) this.beginStroke(e, at);
  }

  private touchDown(e: PointerEvent, at: Point): void {
    // Stylet posé : tout contact est la paume.
    if (this.stroke && this.contacts.size === 0) return;
    this.contacts.set(e.pointerId, { ...at, x0: at.x, y0: at.y, type: e.pointerType });
    const count = this.contacts.size;
    if (count === 1) this.tap = { count: 1, since: e.timeStamp, moved: false };
    else if (this.tap) this.tap.count = Math.max(this.tap.count, count);

    if (count === 1 && !this.penSeen && !this.disabled_) return this.beginStroke(e, at);
    if (this.stroke) {
      // Deuxième doigt trop tardif : la personne dessine, on l'ignore.
      if (this.stroke.sent > 0) return void this.contacts.delete(e.pointerId);
      this.cancelStroke();
    }
    this.startGesture();
  }

  private move(e: PointerEvent): void {
    const at = this.local(e);
    if (e.pointerType !== "touch") {
      this.hover = { ...at, visible: true };
      this.updateCursor();
    }
    if (this.stroke?.pointerId === e.pointerId) {
      this.report(e);
      this.extendStroke(e);
      return;
    }
    if (this.pan?.id === e.pointerId) {
      this.setView(transformView(this.view, this.pan.last, at, 1, 0));
      this.pan.last = at;
      this.fitted = false;
      return;
    }
    const contact = this.contacts.get(e.pointerId);
    if (!contact) return;
    contact.x = at.x;
    contact.y = at.y;
    if (this.tap && Math.hypot(at.x - contact.x0, at.y - contact.y0) > TAP_PX) this.tap.moved = true;
    if (this.gesture) this.updateGesture();
  }

  private up(e: PointerEvent, cancelled: boolean): void {
    if (this.stroke?.pointerId === e.pointerId) {
      if (cancelled && this.stroke.sent === 0) this.cancelStroke();
      else this.endStroke(cancelled ? undefined : e);
      this.tap = null;
    }
    if (this.pan?.id === e.pointerId) this.pan = null;
    if (!this.contacts.delete(e.pointerId)) return;
    if (this.contacts.size > 0) {
      if (this.gesture) this.startGesture();
      return;
    }
    this.gesture = null;
    const tap = this.tap;
    this.tap = null;
    if (!tap || cancelled || tap.moved || e.timeStamp - tap.since > TAP_MS) return;
    if (tap.count === 2) this.undo();
    else if (tap.count === 3) this.redo();
  }

  // --- Navigation ----------------------------------------------------------------------------

  private startGesture(): void {
    const ids = [...this.contacts.keys()].slice(0, 2);
    const { center, distance, angle } = this.measure(ids);
    this.gesture = { ids, view: this.view, from: center, distance, angle, turning: this.view.angle !== 0 };
  }

  private measure(ids: number[]): { center: Point; distance: number; angle: number } {
    const [a, b] = ids.map((id) => this.contacts.get(id)!);
    if (!b) return { center: { x: a!.x, y: a!.y }, distance: 1, angle: 0 };
    return {
      center: { x: (a!.x + b.x) / 2, y: (a!.y + b.y) / 2 },
      distance: Math.max(1, Math.hypot(b.x - a!.x, b.y - a!.y)),
      angle: Math.atan2(b.y - a!.y, b.x - a!.x),
    };
  }

  private updateGesture(): void {
    const g = this.gesture!;
    // Un appui à deux doigts tremble toujours un peu : ne bouger la toile qu'à partir d'un vrai geste.
    if (this.tap && !this.tap.moved) return;
    const now = this.measure(g.ids);
    let turn = now.angle - g.angle;
    turn = Math.atan2(Math.sin(turn), Math.cos(turn));
    if (Math.abs(turn) > TURN_THRESHOLD) g.turning = true;
    if (!g.turning) turn = 0;
    else if (Math.abs(g.view.angle + turn) < TURN_THRESHOLD / 2) turn = -g.view.angle;
    const factor = this.clampFactor(g.view.scale, now.distance / g.distance);
    this.fitted = false;
    this.setView(transformView(g.view, g.from, now.center, factor, turn));
  }

  private wheel(e: WheelEvent): void {
    e.preventDefault();
    const at = this.local(e);
    // Un pincement sur un pavé tactile arrive comme une molette avec Ctrl.
    if (e.ctrlKey || e.metaKey) return this.zoomAt(at, Math.exp(-e.deltaY * 0.01));
    this.fitted = false;
    this.setView(transformView(this.view, at, { x: at.x - e.deltaX, y: at.y - e.deltaY }, 1, 0));
  }

  private zoomAt(at: Point, factor: number): void {
    this.fitted = false;
    this.setView(transformView(this.view, at, at, this.clampFactor(this.view.scale, factor), 0));
  }

  private fitScale(): number {
    return fitView(this.options.size, this.host.clientWidth, this.host.clientHeight, this.options.margin ?? 0)
      .scale;
  }

  private clampFactor(scale: number, factor: number): number {
    const fit = this.fitScale();
    return Math.min(fit * MAX_ZOOM, Math.max(fit * 0.3, scale * factor)) / scale;
  }

  private setView(view: View): void {
    this.view = view;
    this.stage.style.transform = toCss(view);
    this.updateCursor();
    this.options.onChange?.();
  }

  /** Position dans la zone d'affichage, même si une transformation CSS agrandit la page autour. */
  private local(e: { clientX: number; clientY: number }): Point {
    const r = this.host.getBoundingClientRect();
    const k = r.width / (this.host.offsetWidth || 1) || 1;
    return { x: (e.clientX - r.left) / k, y: (e.clientY - r.top) / k };
  }

  /** Cercle à la taille du pinceau, sous le curseur. */
  private updateCursor(): void {
    const { hover, tools_ } = this;
    const moving = this.spaceHeld || this.pan !== null;
    const show = hover !== null && !moving && !this.disabled_;
    this.host.style.cursor = moving ? "grab" : show ? "none" : "default";
    this.cursor.style.display = show ? "block" : "none";
    if (!show) return;
    const d = Math.max(4, (tools_.tool === "eraser" ? tools_.eraserSize : tools_.size) * this.view.scale);
    this.cursor.style.width = this.cursor.style.height = `${d}px`;
    this.cursor.style.transform = `translate(${hover.x - d / 2}px, ${hover.y - d / 2}px)`;
  }

  private report(e: PointerEvent): void {
    const type = e.pointerType === "pen" || e.pointerType === "touch" ? e.pointerType : "mouse";
    if (type === "pen" && this.pressures.size < 8) this.pressures.add(Math.round(e.pressure * 100));
    this.options.onPointer?.({
      type,
      pressure: type === "pen" ? e.pressure : 1,
      pressureWorks: this.pressures.size >= 4,
      eraser: (e.buttons & PEN_ERASER_BUTTON) !== 0,
    });
  }
}

export function isTyping(target: EventTarget | null): boolean {
  return (
    target instanceof HTMLElement &&
    (target.isContentEditable || ["INPUT", "TEXTAREA", "SELECT"].includes(target.tagName))
  );
}
