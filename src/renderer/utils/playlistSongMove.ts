export function moveSongsAtGap<T>(
  songs: readonly T[],
  selected: ReadonlySet<T>,
  gap: number,
): readonly T[] {
  const moving: T[] = [];
  const remaining: T[] = [];
  let insertionIndex = 0;
  songs.forEach((song, index) => {
    if (selected.has(song)) moving.push(song);
    else {
      remaining.push(song);
      if (index < gap) insertionIndex++;
    }
  });
  const reordered = remaining
    .slice(0, insertionIndex)
    .concat(moving, remaining.slice(insertionIndex));
  return reordered.every((song, index) => song === songs[index]) ? songs : reordered;
}

export const sameSongOrder = (first: readonly string[], second: readonly string[]) =>
  first.length === second.length && first.every((id, index) => id === second[index]);

export function mergePlaylistSongOrder(
  editableIds: readonly string[],
  visibleIds: readonly string[],
  desiredIds: readonly string[],
): string[] {
  const visible = new Set(visibleIds);
  const desired = new Set(desiredIds);
  const current = editableIds.filter((id) => visible.has(id));
  if (
    current.length !== visibleIds.length ||
    desiredIds.length !== current.length ||
    desired.size !== visible.size ||
    desiredIds.some((id) => !visible.has(id)) ||
    !sameSongOrder(current, visibleIds)
  ) {
    throw new Error('云端歌曲列表已更新，请重新加载顺序');
  }
  let index = 0;
  return editableIds.map((id) => (visible.has(id) ? desiredIds[index++]! : id));
}
