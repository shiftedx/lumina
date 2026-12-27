import { readMusicCheckpoint, storeMusicCheckpoint } from './musicCheckpoint';
import { clearLastOfflineOwner, offlineStorageId, requireOwner, validAudio, visitTracks, write, type OfflineInventoryItem, type OfflineTrack } from './musicOfflineStore';

export async function offlineInventory(owner: string): Promise<OfflineInventoryItem[]> {
  requireOwner(owner);
  const storageId = offlineStorageId(owner);
  const rows: OfflineInventoryItem[] = [];
  await visitTracks(storageId, (entry) => {
    const { audio, ...metadata } = entry;
    rows.push({ ...metadata, bytes: validAudio(entry) ? audio.byteLength : 0 });
  });
  return rows.sort((a, b) => b.savedAt - a.savedAt);
}

export async function removeOfflineTrack(owner: string, id: string): Promise<void> {
  requireOwner(owner);
  const storageId = offlineStorageId(owner);
  await write((store) => {
    const request = store.get(`${storageId}:${id}`);
    request.onsuccess = () => {
      const removed: OfflineTrack | undefined = request.result;
      if (removed?.owner !== storageId || removed.storageScope !== 2 || removed.track?.id !== id) return;
      store.delete(removed.key);
      const album = removed.track.album_id;
      if (!album) return;
      // Carry known gaps on one sibling in the same transaction. The last removal forgets the album.
      const siblings = store.index('owner').openCursor(storageId);
      siblings.onsuccess = () => {
        const cursor = siblings.result;
        if (!cursor) return;
        const row: OfflineTrack = cursor.value;
        if (row.storageScope !== 2 || row.track?.album_id !== album) return cursor.continue();
        store.put({ ...row, removedIds: [...new Set([...(row.removedIds ?? []), ...(removed.removedIds ?? []), id])] });
      };
    };
  });
  let retained = false;
  await visitTracks(storageId, () => { retained = true; });
  if (!retained) clearLastOfflineOwner(storageId);
}

export function saveOfflineResumePosition(owner: string, snapshot: NonNullable<ReturnType<typeof readMusicCheckpoint>>, position: number): void {
  const latest = readMusicCheckpoint(owner);
  if (!latest || latest.revision !== snapshot.revision || latest.index !== snapshot.index
      || latest.entryIndex !== snapshot.entryIndex || latest.localOutput === false
      || latest.queue.length !== snapshot.queue.length
      || latest.queue.some((track, index) => track.id !== snapshot.queue[index].id)
      || !Number.isFinite(position) || position < 0 || latest.position === position) return;
  storeMusicCheckpoint(owner, { ...latest, position, dirty: true });
}
