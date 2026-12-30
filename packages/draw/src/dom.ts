/** Création de canvas dans le navigateur. */

import type { Surface } from "./render.js";

export interface DomSurface extends Surface {
  canvas: HTMLCanvasElement;
  ctx: CanvasRenderingContext2D;
}

export function createDomSurface(width: number, height: number): DomSurface {
  const canvas = document.createElement("canvas");
  canvas.width = width;
  canvas.height = height;
  const ctx = canvas.getContext("2d");
  if (!ctx) throw new Error("Ce navigateur ne sait pas dessiner (canvas 2D indisponible).");
  return { canvas, ctx };
}

/** Libère tout de suite la mémoire d'un canvas : Safari sur iPad ne la rend sinon que tardivement. */
export function releaseSurface(surface: Surface): void {
  surface.canvas.width = surface.canvas.height = 0;
}

/** Image PNG d'une surface. */
export function toPng(surface: Surface): Promise<Blob> {
  return new Promise((resolve, reject) => {
    (surface.canvas as HTMLCanvasElement).toBlob(
      (blob) => (blob ? resolve(blob) : reject(new Error("Image impossible à créer."))),
      "image/png",
    );
  });
}

export const layerStyle = "position:absolute;inset:0;width:100%;height:100%;pointer-events:none;";
