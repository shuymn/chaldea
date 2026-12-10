// The conversation's reading position across "Load older" and "Load newer": the items and
// the entries of open tool folds on screen when a page was asked for, by their event ranges
// and offsets from the top of the scroll area, and the scroll that puts the first one still
// shown back at its offset.

/**
 * An item element carries its first and last event seqs as `data-lo` and `data-hi`; an entry
 * of a tool fold carries its seq as both, and `data-entry`.
 */
const MARKED = "[data-lo]";

export type Mark = { readonly lo: number; readonly hi: number; readonly entry: boolean; readonly top: number };
export type Anchor = { readonly window: number; readonly marks: readonly Mark[] };

const hasBox = (r: DOMRect) => r.width > 0 || r.height > 0;

/** The marked elements on screen; a fold with an entry on screen is marked by its entries. */
export function marks(el: HTMLElement): Mark[] {
  const box = el.getBoundingClientRect();
  const shown: { li: HTMLElement; r: DOMRect }[] = [];
  for (const li of el.querySelectorAll<HTMLElement>(MARKED)) {
    const r = li.getBoundingClientRect();
    if (!hasBox(r) || r.bottom <= box.top || r.top >= box.bottom) continue;
    shown.push({ li, r });
  }
  return shown
    .filter(({ li }) => !shown.some((o) => o.li !== li && li.contains(o.li)))
    .map(({ li, r }) => ({ lo: Number(li.dataset.lo), hi: Number(li.dataset.hi), entry: li.dataset.entry !== undefined, top: r.top - box.top }));
}

/**
 * Puts the first marked item or entry still shown (an item holding its first or last event,
 * so a fold that grew or lost entries at one end counts) back at its offset; with none,
 * leaves the scroll.
 */
export function restore(el: HTMLElement, a: Anchor): void {
  const all = [...el.querySelectorAll<HTMLElement>(MARKED)];
  const holds = (li: HTMLElement, seq: number) => Number(li.dataset.lo) <= seq && seq <= Number(li.dataset.hi);
  for (const m of a.marks) {
    const li = all.find(
      (x) => (x.dataset.entry !== undefined) === m.entry && (holds(x, m.lo) || holds(x, m.hi)) && hasBox(x.getBoundingClientRect()),
    );
    if (li === undefined) continue;
    el.scrollTop += li.getBoundingClientRect().top - el.getBoundingClientRect().top - m.top;
    return;
  }
}
