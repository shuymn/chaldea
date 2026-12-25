export function moved(ids: readonly string[], from: number, to: number): string[] {
  const id = ids[from];
  const target = Math.min(Math.max(to, 0), ids.length - 1);
  return id === undefined ? [...ids] : ids.toSpliced(from, 1).toSpliced(target, 0, id);
}

export function inOrder<T extends { id: string }>(
  items: readonly T[],
  ids: readonly string[] | null,
): readonly T[] {
  const ordered = ids?.flatMap((id) => items.find((item) => item.id === id) ?? []);
  return ordered?.length === items.length ? ordered : items;
}
