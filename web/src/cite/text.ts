export type Span = { start: number; end: number };
export type Piece = { data: string; block: unknown; preformatted: boolean };
type TextLike = { readonly data: string };

const skipped = "script, style, noscript, template, button";
const blocks =
  "p, h1, h2, h3, h4, h5, h6, li, pre, td, th, tr, dt, dd, blockquote, figcaption, div, section, article, body";

export function textNodes(root: Element): Text[] {
  const walker = root.ownerDocument.createTreeWalker(root, NodeFilter.SHOW_TEXT, (node) =>
    node.parentElement?.closest(skipped) ? NodeFilter.FILTER_REJECT : NodeFilter.FILTER_ACCEPT,
  );
  const nodes: Text[] = [];
  while (walker.nextNode()) {
    nodes.push(walker.currentNode as Text);
  }
  return nodes;
}

export function pieceOf(node: Text): Piece {
  const { data, parentElement } = node;
  return {
    data,
    block: parentElement?.closest(blocks),
    preformatted: Boolean(parentElement?.closest("pre")),
  };
}

export const textOf = (nodes: readonly TextLike[]) => nodes.map(({ data }) => data).join("");

export function locate<T extends TextLike>(nodes: readonly T[], { start, end }: Span) {
  let first: { node: T; offset: number } | undefined;
  let base = 0;
  for (const node of nodes) {
    const next = base + node.data.length;
    if (first === undefined && start < next) {
      first = { node, offset: start - base };
    }
    if (first && end <= next) {
      return { start: first, end: { node, offset: end - base } };
    }
    base = next;
  }
  return null;
}

export function trimSpan(text: string, { start, end }: Span): Span | null {
  const selected = text.slice(start, end);
  const trimmed = selected.trim();
  if (trimmed === "") {
    return null;
  }
  const leading = selected.length - selected.trimStart().length;
  return { start: start + leading, end: start + leading + trimmed.length };
}

export function spanOf(nodes: readonly Text[], range: Range): Span | null {
  let base = 0;
  const touched: Span[] = [];
  for (const node of nodes) {
    if (range.intersectsNode(node)) {
      const start = node === range.startContainer ? range.startOffset : 0;
      const end = node === range.endContainer ? range.endOffset : node.length;
      touched.push({ start: base + start, end: base + end });
    }
    base += node.length;
  }
  const [first] = touched;
  const last = touched.at(-1);
  return first && last ? trimSpan(textOf(nodes), { start: first.start, end: last.end }) : null;
}

export function excerptOf(pieces: readonly Piece[], { start, end }: Span): string {
  const lines: Piece[] = [];
  let base = 0;
  for (const { data, block, preformatted } of pieces) {
    const text = data.slice(Math.max(0, start - base), Math.max(0, end - base));
    base += data.length;
    const last = lines.at(-1);
    if (last && last.block === block) {
      last.data += text;
    } else if (text !== "") {
      lines.push({ data: text, block, preformatted });
    }
  }
  return lines
    .map(({ data, preformatted }) => (preformatted ? data : data.replaceAll(/\s+/g, " ").trim()))
    .filter((line) => line.trim() !== "")
    .join("\n")
    .trim();
}

const squash = (text: string) => text.replaceAll(/\s+/g, "");

export function stillReads(text: string, { start, end }: Span, excerpt: string): boolean {
  return squash(text.slice(start, end)) === squash(excerpt);
}
