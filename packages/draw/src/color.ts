/** Couleurs : conversions nécessaires aux palettes et aux effets (noir et blanc…). */

/**
 * Couleur d'un trait : une valeur (`#rrggbb`) ou un NUMÉRO de pastille. Avec un numéro, le
 * navigateur peut dessiner sans connaître la vraie couleur, qui reste sur le serveur jusqu'à
 * la révélation.
 */
export type ColorRef = string | number;

/** Traduit une couleur de trait en couleur affichable. */
export type ColorResolver = (color: ColorRef) => string;

/** Affiché pour une pastille dont la couleur n'est pas connue. */
export const UNKNOWN_COLOR = "#888888";

/** Résout les numéros de pastille avec une palette ; une valeur est rendue telle quelle. */
export const paletteResolver =
  (palette: readonly string[]): ColorResolver =>
  (color) =>
    typeof color === "number" ? (palette[color] ?? UNKNOWN_COLOR) : color;

const channels = (hex: string) => [1, 3, 5].map((i) => parseInt(hex.slice(i, i + 2), 16));

/** Gris de même luminosité perçue (coefficients Rec. 709 sur les valeurs sRGB). */
export function toGray(hex: string): string {
  const [r, g, b] = channels(hex) as [number, number, number];
  const v = Math.round(0.2126 * r + 0.7152 * g + 0.0722 * b)
    .toString(16)
    .padStart(2, "0");
  return `#${v}${v}${v}`;
}

export function isGray(hex: string): boolean {
  return hex.slice(1, 3) === hex.slice(3, 5) && hex.slice(3, 5) === hex.slice(5, 7);
}
