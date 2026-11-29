// What the banner and the Mark ready dialog show of a card: its tool name and `tool_input`
// preview with C0/C1 controls and bidi formatting controls written as `\uXXXX` escapes, so
// they cannot reorder or hide text, and the preview cut at PREVIEW_CHARS code points (never
// inside a surrogate pair).

/** The preview's length, in code points. */
export const PREVIEW_CHARS = 200;

const HIDDEN = /[\u0000-\u001f\u007f-\u009f\u061c\u200e\u200f\u202a-\u202e\u2066-\u2069]/g;

/** `text` with its control and bidi formatting characters escaped. */
export function visible(text: string): string {
  return text.replace(HIDDEN, (c) => `\\u${c.charCodeAt(0).toString(16).toUpperCase().padStart(4, "0")}`);
}

export function cardPreview(text: string): string {
  const points = Array.from(text);
  return visible(points.length > PREVIEW_CHARS ? `${points.slice(0, PREVIEW_CHARS).join("")}…` : text);
}
