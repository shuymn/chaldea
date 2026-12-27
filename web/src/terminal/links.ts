export type LinkableCell = { text: string; href: string | null };
export type LinkableRow = { wrapped: boolean; cells: readonly LinkableCell[] };

const plainUrl = /https?:\/\/[\w\-.~:/?#[\]@!$&'()*+,;=%]+/g;
const trailingPunctuation = /[.,;:!?'*]$/;
const brackets: Readonly<Record<string, string>> = { ")": "(", "]": "[" };
const safeProtocols = new Set(["http:", "https:", "mailto:"]);

const count = (text: string, character: string) => text.split(character).length - 1;

export function safeLink(uri: string): string | null {
  const url = URL.parse(uri);
  return url !== null && safeProtocols.has(url.protocol) ? uri : null;
}

function trimmed(url: string): string {
  let end = url;
  for (;;) {
    const last = end.at(-1) ?? "";
    const opening = brackets[last];
    const unbalanced = opening !== undefined && count(end, last) > count(end, opening);
    if (!unbalanced && !trailingPunctuation.test(end)) {
      return end;
    }
    end = end.slice(0, -1);
  }
}

function linkLine(cells: readonly LinkableCell[], unfinished: boolean): void {
  const text = cells.map((cell) => cell.text).join("");
  for (const { 0: found, index } of text.matchAll(plainUrl)) {
    const href = safeLink(trimmed(found));
    if (href === null || (unfinished && index + found.length === text.length)) {
      continue;
    }
    let start = 0;
    for (const cell of cells) {
      if (start >= index && start < index + href.length) {
        cell.href ??= href;
      }
      start += cell.text.length;
    }
  }
}

export function linkPlainUrls(rows: readonly LinkableRow[]): void {
  let line: LinkableCell[] = [];
  for (const [index, { wrapped, cells }] of rows.entries()) {
    line.push(...cells);
    const last = index === rows.length - 1;
    if (!wrapped || last) {
      linkLine(line, wrapped);
      line = [];
    }
  }
}
