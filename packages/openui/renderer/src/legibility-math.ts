// Colour arithmetic for the card's legibility pass (legibility.ts), kept free of the DOM so it is tested
// on its own. Colours are [r, g, b, a] with r, g, b in 0-255 and a in 0-1.

export type Rgba = readonly [number, number, number, number];

/** Text drawn on a fill below this contrast ratio is close to invisible, so it gets a readable colour. */
export const MIN_CONTRAST = 2;

/** The two readable inks a label can switch to. */
export const DARK_INK: Rgba = [13, 13, 13, 1];
export const LIGHT_INK: Rgba = [255, 255, 255, 1];

/** `top` painted over an opaque `bottom`. */
export function over(top: Rgba, bottom: Rgba): Rgba {
  const a = top[3];
  return [
    top[0] * a + bottom[0] * (1 - a),
    top[1] * a + bottom[1] * (1 - a),
    top[2] * a + bottom[2] * (1 - a),
    1,
  ];
}

/** WCAG relative luminance of an opaque colour. */
export function luminance(color: Rgba): number {
  const [r, g, b] = [color[0], color[1], color[2]].map((c) => {
    const v = c / 255;
    return v <= 0.03928 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4;
  });
  return 0.2126 * r! + 0.7152 * g! + 0.0722 * b!;
}

/** WCAG contrast ratio of two opaque colours, from 1 (same) to 21 (black on white). */
export function contrast(a: Rgba, b: Rgba): number {
  const [hi, lo] = [luminance(a), luminance(b)].sort((x, y) => y - x);
  return (hi! + 0.05) / (lo! + 0.05);
}

/**
 * The ink a label needs on `background`, or null when its own colour already reads. `text` may be
 * translucent (muted and faint inks are); it is judged as painted on the background.
 */
export function inkFor(text: Rgba, background: Rgba): "dark" | "light" | null {
  if (contrast(over(text, background), background) >= MIN_CONTRAST) return null;
  return contrast(DARK_INK, background) >= contrast(LIGHT_INK, background) ? "dark" : "light";
}
