export type SelectedRow = { text: string; wrapped: boolean };

export function joinRows(rows: readonly SelectedRow[]): string {
  return rows
    .map(({ text, wrapped }, index) => {
      const line = wrapped ? text : text.trimEnd();
      return wrapped || index === rows.length - 1 ? line : `${line}\n`;
    })
    .join("");
}

function selectedPart(row: HTMLElement, selected: Range): string {
  const part = document.createRange();
  part.selectNodeContents(row);
  if (selected.compareBoundaryPoints(Range.START_TO_START, part) > 0) {
    part.setStart(selected.startContainer, selected.startOffset);
  }
  if (selected.compareBoundaryPoints(Range.END_TO_END, part) < 0) {
    part.setEnd(selected.endContainer, selected.endOffset);
  }
  return part.toString();
}

export function selectedRows(selection: Selection, screen: HTMLElement): SelectedRow[] {
  if (selection.isCollapsed || selection.rangeCount === 0) {
    return [];
  }
  const range = selection.getRangeAt(0);
  return [...screen.querySelectorAll<HTMLElement>(".terminal-row")]
    .filter((row) => range.intersectsNode(row))
    .map((row) => ({
      text: selectedPart(row, range),
      wrapped: row.dataset.wrapped === "true",
    }));
}
