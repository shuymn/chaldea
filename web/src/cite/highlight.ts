import type { Quote } from "../state/protocol";
import { locate, stillReads, textNodes, textOf } from "./text";

const citeHighlight = "cite";

export type Painter<R> = {
  set: (ranges: readonly R[]) => void;
  delete: () => void;
};

export function repaint<R extends { readonly collapsed: boolean }>(
  painter: Painter<R>,
  ranges: readonly R[],
): void {
  painter.delete();
  const live = ranges.filter(({ collapsed }) => !collapsed);
  if (live.length > 0) {
    painter.set(live);
  }
}

export function painterOf(
  document: Document,
  name = citeHighlight,
  priority = 0,
): Painter<AbstractRange> {
  const view = document.defaultView;
  const registry = view?.CSS.highlights;
  return {
    set: (ranges) => {
      if (view && registry) {
        const highlight = new view.Highlight(...ranges);
        highlight.priority = priority;
        registry.set(name, highlight);
      }
    },
    delete: () => registry?.delete(name),
  };
}

export function rangeOf(root: Element, quote: Quote): Range | null {
  const nodes = textNodes(root);
  const span = { start: quote.startOffset, end: quote.endOffset };
  const located = stillReads(textOf(nodes), span, quote.excerpt) ? locate(nodes, span) : null;
  if (!located) {
    return null;
  }
  const range = root.ownerDocument.createRange();
  range.setStart(located.start.node, located.start.offset);
  range.setEnd(located.end.node, located.end.offset);
  return range;
}

export function adoptCiteStyle(document: Document): void {
  const view = document.defaultView;
  if (!view) {
    return;
  }
  const tokens = getComputedStyle(window.document.documentElement);
  const sheet = new view.CSSStyleSheet();
  sheet.replaceSync(
    `::highlight(${citeHighlight}) { background-color: ${tokens.getPropertyValue("--tint-info")}; color: ${tokens.getPropertyValue("--text-on-tint-info")}; }`,
  );
  document.adoptedStyleSheets.push(sheet);
}
