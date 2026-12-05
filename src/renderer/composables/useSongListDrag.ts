import { onBeforeUnmount, onDeactivated, shallowRef, watch, type Ref } from 'vue';
import type { Song } from '@/models/song';

export const songPlaylistDropTarget = shallowRef<string | null>(null);
const dragThreshold = 5;

type Drop = { playlistId: string } | { gap: number };

interface SongListDragOptions {
  surface: Ref<HTMLElement | null>;
  scrollContainer: Ref<HTMLElement | null>;
  stickyOffset: (element: HTMLElement) => number;
  itemHeight: number;
  songs: () => readonly Song[];
  source: () => string;
  enabled: () => boolean;
  canReorder: () => boolean;
  onDrop: (drop: Drop, songs: readonly Song[]) => void;
}

export function useSongListDrag(options: SongListDragOptions) {
  const preview = shallowRef<{ x: number; y: number; songs: readonly Song[] } | null>(null);
  const gap = shallowRef<number | null>(null);
  let session: {
    pointerId: number;
    x: number;
    y: number;
    startX: number;
    startY: number;
    getSongs: () => readonly Song[];
    songs: readonly Song[] | null;
    canceled: boolean;
  } | null = null;
  let frame = 0;
  let lastWheel = -Infinity;

  function findDrop(x: number, y: number): Drop | null {
    const hit = document.elementFromPoint(x, y);
    const playlist = hit?.closest<HTMLElement>('[data-song-drop-playlist]');
    if (playlist) {
      const playlistId = playlist.dataset.songDropPlaylist;
      return playlistId && playlistId !== options.source() ? { playlistId } : null;
    }
    const surface = options.surface.value;
    const viewport = options.scrollContainer.value;
    if (!hit || !surface?.contains(hit) || !viewport || !options.canReorder()) return null;
    if (y < viewport.getBoundingClientRect().top + options.stickyOffset(viewport)) return null;
    const rowOffset = (y - surface.getBoundingClientRect().top) / options.itemHeight;
    return { gap: Math.max(0, Math.min(options.songs().length, Math.round(rowOffset))) };
  }

  function update() {
    frame = 0;
    if (!session?.songs || session.canceled) return;
    const { x, y, songs } = session;
    const hit = document.elementFromPoint(x, y);
    const sidebar = hit?.closest('[data-song-drop-sidebar]');
    const scroller = sidebar
      ? hit?.closest<HTMLElement>('.scrollbar-wrap')
      : options.canReorder() && options.scrollContainer.value?.contains(hit ?? null)
        ? options.scrollContainer.value
        : null;
    if (scroller && performance.now() - lastWheel > 150) {
      const rect = scroller.getBoundingClientRect();
      const top = rect.top + (sidebar ? 0 : options.stickyOffset(scroller));
      const edge = Math.min(36, (rect.bottom - top) / 4);
      if (edge > 0 && y >= top && y < rect.bottom) {
        const distance = Math.min(y - top, rect.bottom - y);
        if (distance < edge) {
          const previous = scroller.scrollTop;
          const speed = Math.ceil(12 * (1 - distance / edge));
          scroller.scrollTop += y - top < edge ? -speed : speed;
          if (scroller.scrollTop !== previous) schedule();
        }
      }
    }
    const target = findDrop(x, y);
    gap.value = target && 'gap' in target ? target.gap : null;
    songPlaylistDropTarget.value = target && 'playlistId' in target ? target.playlistId : null;
    if (preview.value?.x !== x || preview.value?.y !== y) preview.value = { x, y, songs };
  }

  function schedule() {
    if (session?.songs && !session.canceled && !frame) frame = requestAnimationFrame(update);
  }

  function wheel() {
    lastWheel = performance.now();
    schedule();
  }

  function move(event: PointerEvent) {
    if (event.pointerId !== session?.pointerId) return;
    if (event.pointerType === 'mouse' && !(event.buttons & 1)) {
      cancel();
      return;
    }
    if (session.canceled) return;
    session.x = event.clientX;
    session.y = event.clientY;
    if (
      !session.songs &&
      Math.hypot(session.x - session.startX, session.y - session.startY) >= dragThreshold
    ) {
      const songs = session.getSongs();
      if (!songs.length) {
        cancel();
        return;
      }
      session.songs = songs;
    }
    schedule();
  }

  function finish(event: PointerEvent) {
    if (event.pointerId !== session?.pointerId) return;
    if (!session.songs) {
      cancel();
      return;
    }
    const target = session.canceled ? null : findDrop(event.clientX, event.clientY);
    const { songs } = session;
    cancel();
    // A pointer release over a control can also generate a click.
    const suppressClick = (click: MouseEvent) => {
      click.preventDefault();
      click.stopImmediatePropagation();
    };
    document.addEventListener('click', suppressClick, { once: true, capture: true });
    document.addEventListener('dblclick', suppressClick, { once: true, capture: true });
    window.setTimeout(() => {
      document.removeEventListener('click', suppressClick, true);
      document.removeEventListener('dblclick', suppressClick, true);
    }, 0);
    if (target) options.onDrop(target, songs);
  }

  function escape(event: KeyboardEvent) {
    if (event.key !== 'Escape' || !session?.songs) return;
    event.stopPropagation();
    session.canceled = true;
    clearPreview();
  }

  function clearPreview() {
    cancelAnimationFrame(frame);
    frame = 0;
    preview.value = null;
    gap.value = null;
    songPlaylistDropTarget.value = null;
  }

  function cancel() {
    if (!session) return;
    session = null;
    clearPreview();
    document.removeEventListener('pointermove', move, true);
    document.removeEventListener('pointerup', finish, true);
    document.removeEventListener('pointercancel', cancel, true);
    document.removeEventListener('scroll', schedule, true);
    document.removeEventListener('wheel', wheel, true);
    document.removeEventListener('keydown', escape, true);
    window.removeEventListener('blur', cancel);
  }

  function start(event: PointerEvent, getSongs: () => readonly Song[]) {
    if (!options.enabled() || event.button !== 0 || !event.isPrimary) return;
    cancel();
    const { pointerId, clientX: x, clientY: y } = event;
    session = { pointerId, x, y, startX: x, startY: y, getSongs, songs: null, canceled: false };
    lastWheel = -Infinity;
    document.addEventListener('pointermove', move, true);
    document.addEventListener('pointerup', finish, true);
    document.addEventListener('pointercancel', cancel, true);
    document.addEventListener('scroll', schedule, { capture: true, passive: true });
    document.addEventListener('wheel', wheel, { capture: true, passive: true });
    document.addEventListener('keydown', escape, true);
    window.addEventListener('blur', cancel);
  }

  watch([options.enabled, options.source], cancel, { flush: 'sync' });
  onDeactivated(cancel);
  onBeforeUnmount(cancel);
  return { start, cancel, preview, gap };
}
