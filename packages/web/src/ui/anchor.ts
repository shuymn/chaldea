// The conversation's reading position across "Load older" and "Load newer": the items on
// screen when a page was asked for, by their event ranges and offsets from the top of the
// scroll area, and the scroll that puts the first one still shown back at its offset.

/** An item element carries its first and last event seqs as `data-lo` and `data-hi`. */
const ITEM = "[data-lo]";

export type Mark = { readonly lo: number; readonly hi: number; readonly top: number };
export type Anchor = { readonly window: number; readonly marks: readonly Mark[] };

export function marks(el: HTMLElement): Mark[] {
  const box = el.getBoundingClientRect();
  const out: Mark[] = [];
  for (const li of el.querySelectorAll<HTMLElement>(ITEM)) {
    const r = li.getBoundingClientRect();
    if (r.bottom <= box.top || r.top >= box.bottom) continue;
    out.push({ lo: Number(li.dataset.lo), hi: Number(li.dataset.hi), top: r.top - box.top });
  }
  return out;
}

/**
 * Puts the first marked item still shown (an item holding its first or last event, so a fold
 * that grew or lost entries at one end counts) back at its offset; with none, leaves the scroll.
 */
export function restore(el: HTMLElement, a: Anchor): void {
  const items = [...el.querySelectorAll<HTMLElement>(ITEM)];
  const holds = (li: HTMLElement, seq: number) => Number(li.dataset.lo) <= seq && seq <= Number(li.dataset.hi);
  for (const m of a.marks) {
    const li = items.find((x) => holds(x, m.lo) || holds(x, m.hi));
    if (li === undefined) continue;
    el.scrollTop += li.getBoundingClientRect().top - el.getBoundingClientRect().top - m.top;
    return;
  }
}
