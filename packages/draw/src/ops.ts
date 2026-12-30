/**
 * Opérations de dessin.
 *
 * Un dessin est la suite des opérations qui l'ont produit, jamais une image : la même suite
 * sert au direct, au second écran, à l'annulation, au time-lapse et au rendu sur le serveur.
 *
 * Pour ajouter un outil : un schéma dans `opSchema`, sa peinture dans `render.ts`. Le journal,
 * le relais et la sauvegarde n'ont pas besoin de le connaître.
 */

import { z } from "zod";

/** Dimensions du document : toutes les coordonnées sont dans ce repère, quel que soit l'affichage. */
export interface DocSize {
  readonly width: number;
  readonly height: number;
}

export const DOC_4_3: DocSize = { width: 1600, height: 1200 };
export const DOC_2_3: DocSize = { width: 1200, height: 1800 };
export const DOC_1_1: DocSize = { width: 1500, height: 1500 };

/** Un trait peut sortir de la toile, dans cette limite. */
export const MARGIN = 400;
export const MAX_SIZE = 200;
/** Nombres par point dans `StrokeOp.p` : x, y, pression (0 à 255). */
export const POINT = 3;
/** Points au maximum dans un seul trait (plus de 2 minutes sans lever le stylo). */
export const MAX_STROKE_POINTS = 40_000;
/** Annulations possibles : au-delà, un trait est définitif. */
export const UNDO_LIMIT = 100;

const int = (min: number, max: number) => z.number().int().min(min).max(max);
const MIN_COORDINATE = -MARGIN;
const MAX_COORDINATE = 2400 + MARGIN;

/** Suite plate [x, y, pression, x, y, pression…] : dix fois plus légère que des objets. */
export const pointsSchema = (max: number) =>
  z
    .array(z.number().int())
    .min(POINT)
    .max(max * POINT)
    .refine(
      (p) =>
        p.length % POINT === 0 &&
        p.every((n, i) =>
          i % POINT === 2 ? n >= 0 && n <= 255 : n >= MIN_COORDINATE && n <= MAX_COORDINATE,
        ),
      "points invalides",
    );

export const colorSchema = z.union([
  z
    .string()
    .regex(/^#[0-9a-f]{6}$/i)
    .toLowerCase(),
  int(0, 255),
]);

/** Ce que fait varier la pression du stylet. */
export const pressureSchema = z.enum(["none", "size", "opacity", "both"]);
export type PressureMode = z.infer<typeof pressureSchema>;

export const strokeSchema = z.strictObject({
  t: z.literal("stroke"),
  tool: z.enum(["brush", "eraser"]),
  color: colorSchema,
  /** Diamètre, en unités du document. */
  size: int(1, MAX_SIZE),
  /** Opacité, de 1 à 100. */
  opacity: int(1, 100),
  pressure: pressureSchema,
  p: pointsSchema(MAX_STROKE_POINTS),
});

/** Opérations qui changent l'image. */
export const paintOpSchema = z.discriminatedUnion("t", [
  strokeSchema,
  z.strictObject({ t: z.literal("clear") }),
]);

export const opSchema = z.discriminatedUnion("t", [
  strokeSchema,
  z.strictObject({ t: z.literal("clear") }),
  /** Annuler et rétablir font partie du journal : tous les écrans annulent la même chose. */
  z.strictObject({ t: z.literal("undo") }),
  z.strictObject({ t: z.literal("redo") }),
]);

export type StrokeOp = z.infer<typeof strokeSchema>;
export type PaintOp = z.infer<typeof paintOpSchema>;
export type Op = z.infer<typeof opSchema>;

export interface JournalLimits {
  /** Opérations par dessin. */
  maxOps: number;
  /** Points cumulés par dessin. */
  maxPoints: number;
}

export const DEFAULT_JOURNAL_LIMITS: JournalLimits = { maxOps: 20_000, maxPoints: 600_000 };

export const pointCount = (op: Op): number => (op.t === "stroke" ? op.p.length / POINT : 0);

/** Valide un journal complet reçu d'un client, ou renvoie `null`. */
export function parseJournal(raw: unknown, limits: JournalLimits = DEFAULT_JOURNAL_LIMITS): Op[] | null {
  if (!Array.isArray(raw) || raw.length > limits.maxOps) return null;
  const ops: Op[] = [];
  let points = 0;
  for (const item of raw) {
    const parsed = opSchema.safeParse(item);
    if (!parsed.success) return null;
    points += pointCount(parsed.data);
    if (points > limits.maxPoints) return null;
    ops.push(parsed.data);
  }
  return ops;
}
