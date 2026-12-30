/** Placement de la toile à l'écran : déplacement, zoom et rotation. Fonctions pures. */

import type { DocSize } from "./ops.js";

export interface View {
  /** Position du coin haut gauche du document dans la zone d'affichage (pixels). */
  x: number;
  y: number;
  /** Pixels par unité du document. */
  scale: number;
  /** Rotation (radians). */
  angle: number;
}

export interface Point {
  x: number;
  y: number;
}

export function fitView(size: DocSize, width: number, height: number, margin = 0): View {
  const scale = Math.max(
    0.01,
    Math.min((width - 2 * margin) / size.width, (height - 2 * margin) / size.height),
  );
  return {
    x: (width - size.width * scale) / 2,
    y: (height - size.height * scale) / 2,
    scale,
    angle: 0,
  };
}

/** Point de l'écran (relatif à la zone d'affichage) → point du document. */
export function toDoc(view: View, p: Point): Point {
  const dx = p.x - view.x;
  const dy = p.y - view.y;
  const c = Math.cos(-view.angle);
  const s = Math.sin(-view.angle);
  return { x: (dx * c - dy * s) / view.scale, y: (dx * s + dy * c) / view.scale };
}

/** Tourne et agrandit autour d'un point de l'écran, qui reste sous les doigts, puis déplace. */
export function transformView(view: View, from: Point, to: Point, factor: number, turn: number): View {
  const c = Math.cos(turn) * factor;
  const s = Math.sin(turn) * factor;
  const dx = view.x - from.x;
  const dy = view.y - from.y;
  return {
    x: to.x + dx * c - dy * s,
    y: to.y + dx * s + dy * c,
    scale: view.scale * factor,
    angle: view.angle + turn,
  };
}

export const toCss = (v: View): string =>
  `translate(${v.x}px, ${v.y}px) rotate(${v.angle}rad) scale(${v.scale})`;
