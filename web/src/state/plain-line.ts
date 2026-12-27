const blockMarker = /^(?:>|#+(?=\s)|[-*+](?=\s)|\d{1,9}[.)](?=\s))/;
const delimiters = ["**", "__", "~~", "*"];

function withoutBlockMarkers(line: string): string {
  let rest = line.trim();
  for (let marker = blockMarker.exec(rest); marker; marker = blockMarker.exec(rest)) {
    rest = rest.slice(marker[0].length).trimStart();
  }
  return rest;
}

const isWord = (character: string | undefined) =>
  character !== undefined && /[\p{L}\p{N}_]/u.test(character);
const isSpace = (character: string | undefined) => character === undefined || /\s/.test(character);

export function plainLine(text: string): string {
  const line = withoutBlockMarkers(text);
  const pieces: string[] = [];
  const openings = new Map<string, number>();
  const labels: number[] = [];
  const unclosed = new Set<string>();
  const closing = (mark: string, from: number): number => {
    const found = unclosed.has(mark) ? -1 : line.indexOf(mark, from);
    if (found < 0) {
      unclosed.add(mark);
    }
    return found;
  };
  let at = 0;
  while (at < line.length) {
    const character = line[at]!;
    if (character === "`") {
      let after = at;
      while (line[after] === "`") {
        after++;
      }
      const end = closing(line.slice(at, after), after);
      pieces.push(line.slice(end < 0 ? at : after, end < 0 ? after : end));
      at = end < 0 ? after : end + after - at;
      continue;
    }
    if (character === "[") {
      labels.push(pieces.push(character) - 1);
      at++;
      continue;
    }
    if (character === "]") {
      const label = labels.pop();
      const end = label !== undefined && line[at + 1] === "(" ? closing(")", at + 2) : -1;
      if (label !== undefined && end >= 0) {
        pieces[label] = "";
        at = end + 1;
      } else {
        pieces.push(character);
        at++;
      }
      continue;
    }
    const delimiter = delimiters.find((mark) => line.startsWith(mark, at));
    if (delimiter === undefined) {
      pieces.push(character);
      at++;
      continue;
    }
    const [before, next] = [line[at - 1], line[at + delimiter.length]];
    const intraword = delimiter === "__" && isWord(before) && isWord(next);
    const opening = openings.get(delimiter);
    const index = pieces.push(delimiter) - 1;
    if (opening !== undefined && !isSpace(before) && !intraword) {
      pieces[opening] = "";
      pieces[index] = "";
      openings.delete(delimiter);
    } else if (!isSpace(next) && !intraword) {
      openings.set(delimiter, index);
    }
    at += delimiter.length;
  }
  if (openings.get("**") === 0) {
    pieces[0] = "";
  }
  return pieces.join("").trim();
}
