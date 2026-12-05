import { computed, shallowReactive, watch } from 'vue';
import type { Song } from '@/models/song';
import {
  buildPlaylistOrderPayload,
  loadPlaylistOrder,
  persistPlaylistOrder,
  PlaylistOrderConflict,
  PlaylistOrderWriteUncertain,
  type PlaylistOrderSnapshot,
  type PlaylistOrderTarget,
} from '@/services/playlistOrdering';
import { usePlaylistStore } from '@/stores/playlist';
import { useToastStore } from '@/stores/toast';
import { useUserStore } from '@/stores/user';
import { mergePlaylistSongOrder, sameSongOrder } from '@/utils/playlistSongMove';
import { captureUserSession, userSessionSources } from '@/utils/userSession';

type TrackOrderTarget = Extract<PlaylistOrderTarget, { kind: 'tracks' }>;
type OrderDraft = {
  target: TrackOrderTarget;
  isCurrent: () => boolean;
  confirmed: string[];
  desired: string[];
  snapshot?: PlaylistOrderSnapshot;
  pending?: { payload: string; visible: string[]; uncertain: boolean };
  status: 'saving' | 'verifying' | 'saved' | 'retry' | 'conflict';
  error: string;
  needsRefresh: boolean;
};

const drafts = shallowReactive(new Map<number, OrderDraft>());
const fileId = (song: Song) => String(song.fileId ?? '');
const editableIds = (snapshot: PlaylistOrderSnapshot) =>
  snapshot.items.filter((item) => !item.hidden).map((item) => item.id);

export function usePlaylistSongOrdering(
  source: () => Song[],
  target: () => TrackOrderTarget | null,
) {
  const playlistStore = usePlaylistStore();
  const toastStore = useToastStore();
  const userStore = useUserStore();
  const draft = computed(() => {
    const listId = target()?.listid;
    return listId === undefined ? undefined : drafts.get(listId);
  });

  watch(
    userSessionSources(userStore),
    () => {
      for (const [listId, entry] of drafts) if (!entry.isCurrent()) drafts.delete(listId);
    },
    { flush: 'sync' },
  );

  const orderedSongs = computed(() => {
    const songs = source();
    const desired = draft.value?.desired;
    if (!desired || desired.length !== songs.length) return songs;
    const byId = new Map(songs.map((song) => [fileId(song), song]));
    if (!desired.every((id) => byId.has(id))) return songs;
    return desired.map((id) => byId.get(id)!);
  });

  function refresh(listId: number) {
    playlistStore.forgetPlaylistSongs(listId);
    playlistStore.markPlaylistContentChanged(listId, 'refresh');
    if (Number(playlistStore.likedPlaylistListId) === listId) {
      void playlistStore.fetchLikedPlaylistSongs(true);
    }
  }

  async function verify(entry: OrderDraft, isCurrent: () => boolean) {
    const pending = entry.pending!;
    entry.status = 'verifying';
    let latest: PlaylistOrderSnapshot | undefined;
    for (const delay of [0, 250, 600, 1200]) {
      if (delay) await new Promise((resolve) => setTimeout(resolve, delay));
      if (!isCurrent()) return;
      try {
        latest = await loadPlaylistOrder(entry.target, isCurrent);
      } catch {
        continue;
      }
      if (buildPlaylistOrderPayload(latest, editableIds(latest)) === pending.payload) {
        entry.snapshot = latest;
        entry.confirmed = pending.visible;
        entry.pending = undefined;
        entry.needsRefresh = true;
        return;
      }
    }
    if (latest && latest.version !== entry.snapshot?.version) {
      throw new PlaylistOrderConflict('云端歌曲顺序已变化，请重新加载');
    }
    if (latest && pending.uncertain) {
      // A timed-out write can still arrive after this read. Keep checking on explicit retry.
      throw new Error('提交结果待确认');
    }
    throw new Error('歌曲顺序待云端确认');
  }

  async function save(entry: OrderDraft) {
    const listId = entry.target.listid;
    const isCurrent = () => entry.isCurrent() && drafts.get(listId) === entry;
    entry.status = 'saving';
    entry.error = '';
    try {
      if (entry.pending) await verify(entry, isCurrent);
      while (isCurrent() && !sameSongOrder(entry.confirmed, entry.desired)) {
        entry.status = 'saving';
        const snapshot = entry.snapshot ?? (await loadPlaylistOrder(entry.target, isCurrent));
        entry.snapshot = snapshot;
        const visible = entry.desired;
        const editable = editableIds(snapshot);
        let ids: string[];
        try {
          ids = mergePlaylistSongOrder(editable, entry.confirmed, visible);
        } catch (error) {
          throw new PlaylistOrderConflict((error as Error).message, { cause: error });
        }
        const payload = buildPlaylistOrderPayload(snapshot, ids);
        let uncertain = false;
        try {
          await persistPlaylistOrder(snapshot, ids, isCurrent);
        } catch (error) {
          if (!(error instanceof PlaylistOrderWriteUncertain)) throw error;
          uncertain = true;
        }
        if (!isCurrent()) return;
        entry.pending = { payload, visible, uncertain };
        await verify(entry, isCurrent);
      }
      if (!isCurrent()) return;
      if (entry.needsRefresh) refresh(listId);
      entry.needsRefresh = false;
      entry.status = 'saved';
    } catch (error) {
      if (!isCurrent()) return;
      entry.status = error instanceof PlaylistOrderConflict ? 'conflict' : 'retry';
      entry.error = error instanceof Error ? error.message : '保存歌曲顺序失败';
    }
  }

  function reorder(songs: readonly Song[]) {
    const currentTarget = target();
    if (!currentTarget) return;
    const confirmed = orderedSongs.value.map(fileId);
    const desired = songs.map(fileId);
    if (confirmed.some((id) => !id) || new Set(confirmed).size !== confirmed.length) {
      toastStore.warning('歌单缺少歌曲排序标识，请刷新后重试');
      return;
    }
    const entry = draft.value;
    if (entry) {
      entry.desired = desired;
      if (entry.status === 'saved') void save(entry);
      return;
    }
    const next = shallowReactive<OrderDraft>({
      target: currentTarget,
      isCurrent: captureUserSession(userStore),
      confirmed,
      desired,
      status: 'saving',
      error: '',
      needsRefresh: false,
    });
    drafts.set(currentTarget.listid, next);
    void save(next);
  }

  function retry() {
    if (draft.value?.status === 'retry') void save(draft.value);
  }

  function reload() {
    const entry = draft.value;
    if (entry?.status !== 'conflict') return;
    const listId = entry.target.listid;
    drafts.delete(listId);
    refresh(listId);
  }

  watch([draft, () => draft.value?.status, source], () => {
    const entry = draft.value;
    if (entry?.status === 'saved' && sameSongOrder(source().map(fileId), entry.desired)) {
      drafts.delete(entry.target.listid);
    }
  });

  return { orderedSongs, draft, reorder, retry, reload };
}
