# L4 private candidate

Web /api/me/music-session and native /Lumina/Music/session (router /jellyfin/lumina/music/session) share
GET, PUT and conflict snapshot additions. Example partial response

    {"occurrence_ids":["opaque1","opaque2"],"queue_generation":2,"undo_summary":"Reordered queue"}

IDs align with logical entries, never flattened children. Treat missing/null
summary as unavailable. PUT accepts optional top-level occurrence_ids aligned
with submitted entries (or item_ids for flat writes). Echo IDs through moves,
use null for each insertion. Omit for legacy writes. Checkpoint the live cursor
and latest position first. POST to the same path plus /undo with only

    {"base_revision":7,"queue_generation":2}

Success returns the regular session with consumed summary null. Adopt the new
revision and mapping without seeking. On 409 use existing detail.session
conflict flow, never retry silently. Resolve remote playback, missing live
occurrence or a blocking Wait first. Restore paused. No redo.
