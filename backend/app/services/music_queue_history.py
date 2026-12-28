"""One structural inverse per member. Playback checkpoints only advance the guard."""
from __future__ import annotations

import json
import re
from uuid import uuid4

from sqlalchemy import select, text
from sqlalchemy.dialects.sqlite import dialect
from sqlalchemy.orm import Session
from sqlalchemy.schema import CreateTable

from app.models import QUEUE_HISTORY_DELETE, LibraryItem, MusicAcquisition, MusicQueueHistory, User
from app.services.library import LibraryService
from app.services.music_queue_entries import MAX_ENTRIES, valid_refs

_DDL = str(CreateTable(MusicQueueHistory.__table__).compile(dialect=dialect())).strip()


def available(db: Session) -> bool:
    definitions = db.scalars(text(
        "SELECT sql FROM sqlite_master WHERE name IN ('music_queue_history', 'music_queue_history_member_delete') "
        "OR (type = 'trigger' AND tbl_name = 'music_queue_history') "
        "UNION ALL SELECT NULL FROM pragma_index_list('music_queue_history') "
        "WHERE [unique] = 1 AND origin <> 'pk'"
    ))
    return set(definitions) == {_DDL, QUEUE_HISTORY_DELETE}


def ids_for(history: MusicQueueHistory | None, revision: int, size: int) -> list[str] | None:
    if history is None or history.revision != revision or not 0 < history.generation <= revision:
        return None
    try:
        ids = json.loads(history.occurrence_ids)
    except (ValueError, TypeError, RecursionError):
        return None
    return ids if _valid_ids(ids, size) else None


def _valid_ids(ids: object, size: int) -> bool:
    return (isinstance(ids, list) and len(ids) == size <= MAX_ENTRIES
            and all(isinstance(i, str) and re.fullmatch("[0-9a-f]{32}", i) for i in ids)
            and len(set(ids)) == size)


def inverse(history: MusicQueueHistory) -> dict | None:
    if not history.inverse:
        return None
    try:
        data = json.loads(history.inverse)
        refs = data["entries"]
        if (isinstance(refs, list) and _valid_ids(data["ids"], len(refs))
                and data["policy"] in ("skip", "wait") and valid_refs(refs) == refs):
            return data
    except (KeyError, ValueError, TypeError, RecursionError):
        pass
    return None


_SUMMARIES = {
    "policy": "Changed waiting policy",
    "origin": "Changed queue suggestions",
    "move": "Reordered queue",
    "add": "Added to queue",
    "remove": "Removed from queue",
    "replace": "Replaced queue",
}


def summary(history: MusicQueueHistory) -> str | None:
    return _SUMMARIES.get((history.change_kind or "").removesuffix("_edited"))


def queue_edited(history: MusicQueueHistory) -> bool:
    """Whether the current queue still contains a manual structural edit.

    ``change_kind`` is the stored machine state. Do not infer this from the
    localized presentation summary or deserialize the inverse on checkpoints.
    """
    return history.change_kind in {"move", "add", "remove", "policy_edited", "origin_edited", "edited"}


def _change_kind(old: list[str], ids: list[str], policy_changed: bool) -> str:
    if old == ids:
        return "policy" if policy_changed else "origin"
    before, after = set(old), set(ids)
    if before == after:
        return "move"
    if before < after:
        return "add"
    if before > after:
        return "remove"
    return "replace"


def _still_visible(db: Session, user: User, removed: set[tuple[str, str]]) -> bool:
    # The new projection already checked retained refs. Check only the difference.
    tracks = {key for kind, key in removed if kind == "track"}
    requests = {key for kind, key in removed if kind == "acquisition"}
    if tracks and tracks != set(db.scalars(select(LibraryItem.id).where(
        LibraryItem.id.in_(tracks), LibraryItem.kind.in_(("track", "audio")),
        LibraryItem.status != "missing", LibraryService.visible_predicate(user),
    ))):
        return False
    return not requests or requests == set(db.scalars(select(MusicAcquisition.id).where(
        MusicAcquisition.id.in_(requests), MusicAcquisition.user_id == user.id,
    )))


def identity(ref: dict) -> tuple[str, str]:
    return ref["kind"], ref.get("item_id") or ref["request_id"]


def record(db: Session, user: User, revision: int, old: list[dict], old_policy: str,
           refs: list[dict], policy: str, supplied: list[str | None] | None,
           *, reset: bool = False) -> tuple[list[str], int, str | None, bool]:
    history = db.get(MusicQueueHistory, user.id, populate_existing=True)
    previous = None if reset else ids_for(history, revision - 1, len(old))
    if history is None:
        history = MusicQueueHistory(user_id=user.id)
        db.add(history)
    before = list(map(identity, old))
    after = list(map(identity, refs))
    if reset:
        ids = [uuid4().hex for _ in refs]
    elif supplied is not None:
        if len(supplied) != len(after):
            raise ValueError("Occurrence IDs must align with the queue")
        known = dict(zip(previous or [], before))
        used = [i for i in supplied if i is not None]
        if len(set(used)) != len(used) or any(i is not None and known.get(i) != key for i, key in zip(supplied, after)):
            raise ValueError("Invalid queue occurrence")
        ids = [i or uuid4().hex for i in supplied]
    elif previous is not None and before == after:
        ids = previous
    elif previous is not None and len(set(before)) == len(before) and len(set(after)) == len(after):
        known = dict(zip(before, previous))
        ids = [known.get(key) or uuid4().hex for key in after]
    else:
        # A legacy reorder cannot identify which duplicate moved.
        reset = True
        ids = [uuid4().hex for _ in refs]
    history.revision = revision
    if reset or previous is None or previous != ids or old != refs or old_policy != policy:
        history.generation = revision
        history.occurrence_ids = json.dumps(ids)
        if reset or previous is None or not _still_visible(db, user, set(before) - set(after)):
            history.inverse = history.change_kind = None
        else:
            was_edited = queue_edited(history)
            kind = _change_kind(previous, ids, old_policy != policy)
            # Policy and provenance edits replace the undo action but preserve structural edits.
            history.change_kind = kind + "_edited" if was_edited and kind in {"policy", "origin"} else kind
            history.inverse = json.dumps({"ids": previous, "entries": old, "policy": old_policy, "edited": was_edited})
    return ids, history.generation, summary(history), queue_edited(history)
