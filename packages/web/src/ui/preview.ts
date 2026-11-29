// A card's `tool_input` preview as the banner and the Mark ready dialog show it: bidi
// formatting controls shown as `‮`-style escapes, so they cannot reorder the text, and
// at most PREVIEW_CHARS code points, cut on a code point (never inside a surrogate pair).

/** The preview's length, in code points. */
export const PREVIEW_CHARS = 200;

const BIDI = /[؜‎‏‪-‮⁦-⁩]/g;

export function cardPreview(text: string): string {
  const points = Array.from(text);
  const cut = points.length > PREVIEW_CHARS ? `${points.slice(0, PREVIEW_CHARS).join("")}…` : text;
  return cut.replace(BIDI, (c) => `\\u${c.charCodeAt(0).toString(16).toUpperCase().padStart(4, "0")}`);
}
