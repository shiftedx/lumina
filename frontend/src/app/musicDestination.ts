const MUSIC_DESTINATION = /^(view=(albums|artists|saved)|pane=(home|playlists))$/;

// Store only an explicit browse destination, never searches, filters or catalog IDs.
export function rememberMusicDestination(owner: string, wall: string) {
  const key = `lumina.music.destination.${owner}`;
  const destination = wall.split('&', 1)[0];
  try {
    if (MUSIC_DESTINATION.test(destination)) localStorage.setItem(key, destination);
    else localStorage.removeItem(key);
  } catch { /* Browsing still works with storage denied. */ }
}

export function musicDestination(owner: string) {
  try {
    const wall = localStorage.getItem(`lumina.music.destination.${owner}`);
    if (wall && MUSIC_DESTINATION.test(wall)) return wall;
  } catch { /* Storage is optional. */ }
  return undefined;
}
