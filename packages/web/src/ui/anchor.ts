// The conversation's reading position across "Load older" and "Load newer": the marked items
// on screen when a page was asked for, and the scroll that puts them back.

const MARKED = "[data-lo]";

type Mark = { readonly lo: number; readonly hi: number; readonly entry: boolean; readonly top: number };
export type Anchor = { readonly window: number; readonly marks: readonly Mark[] };

const hasBox = (r: DOMRect) => r.width > 0 || r.height > 0;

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
