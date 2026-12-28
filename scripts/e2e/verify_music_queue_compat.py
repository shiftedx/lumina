"""Verify that a pinned pre-history source can write a current v44 music queue.

This deliberately uses a temporary synthetic database. It is a compatibility
proof, not a migration tool: the current source writes an undoable queue,
the prior source opens and changes its ordinary session row, and the current
source proves that the session is retained while the stale inverse is withheld.
"""
from __future__ import annotations

import argparse
import json
import os
from pathlib import Path
import shutil
import subprocess
import sys
import tempfile


PRIOR_REVISION = "32f79a1587a9d5f191a27d7bfbb77ca548cbed76"
ROOT = Path(__file__).resolve().parents[2]


STAGE = r'''
import json
import os
from pathlib import Path

from app import db
from app.models import LibraryItem, MediaTitle, User
from app.services.music_listening_session import MusicListeningSessionConflict, MusicListeningSessionService

state_path = Path(os.environ["LUMINA_COMPAT_STATE"])
stage = os.environ["LUMINA_COMPAT_STAGE"]
member = "compat-member"
first, second = "compat-track-one", "compat-track-two"

if Path(db.engine.url.database).resolve().parent != Path(os.environ["LUMINA_DATA_DIR"]).resolve():
    raise RuntimeError("Expected a disposable data directory")
db.init_db()
if stage == "create":
    from app.models import MusicQueueHistory
    with db.SessionLocal.begin() as session:
        session.add(User(id=member, username=member, display_name="Compatibility member"))
        session.add(MediaTitle(id="compat-album", type="album", key="album:compat", name="Compatibility album"))
        session.add_all([
            LibraryItem(id=first, user_id=member, visibility="shared", title="First", kind="track", status="available",
                        title_id="compat-album", duration=120, metadata_json={"artist": "Synthetic"}),
            LibraryItem(id=second, user_id=member, visibility="shared", title="Second", kind="track", status="available",
                        title_id="compat-album", duration=90, metadata_json={"artist": "Synthetic"}),
        ])
    with db.SessionLocal() as session:
        user = session.get(User, member)
        service = MusicListeningSessionService(session)
        initial = service.replace(user, base_revision=0, item_ids=[first, second], current_index=1,
                                  position_seconds=7, repeat="off", shuffle=False)
        edited = service.replace(user, base_revision=1, item_ids=[second, first], current_index=0,
                                 position_seconds=7, repeat="off", shuffle=False,
                                 occurrence_ids=list(reversed(initial.occurrence_ids)))
        history = session.get(MusicQueueHistory, member)
        assert initial.occurrence_ids and edited.occurrence_ids and edited.undo_summary
        assert history and history.inverse and history.revision == edited.revision
        session.commit()
    state_path.write_text(json.dumps({"edited_revision": edited.revision, "history_ids": edited.occurrence_ids}))
    print(json.dumps({"created_revision": edited.revision, "history": True}))
elif stage == "prior-write":
    state = json.loads(state_path.read_text())
    with db.SessionLocal() as session:
        user = session.get(User, member)
        saved = MusicListeningSessionService(session).replace(
            user, base_revision=state["edited_revision"], item_ids=[first, second], current_index=1,
            position_seconds=13, repeat="one", shuffle=True,
        )
        assert saved.revision == state["edited_revision"] + 1
        assert [track.id for track in saved.queue] == [first, second]
        session.commit()
    print(json.dumps({"prior_revision": saved.revision}))
elif stage == "recover":
    from app.models import MusicQueueHistory
    state = json.loads(state_path.read_text())
    with db.SessionLocal() as session:
        user = session.get(User, member)
        service = MusicListeningSessionService(session)
        restored = service.read(user)
        assert restored.revision == state["edited_revision"] + 1
        assert [track.id for track in restored.queue] == [first, second]
        assert (restored.current_index, restored.position_seconds, restored.repeat, restored.shuffle) == (1, 13, "one", True)
        assert restored.occurrence_ids and restored.occurrence_ids != state["history_ids"]
        assert restored.undo_summary is None
        history = session.get(MusicQueueHistory, member)
        assert history and history.revision == restored.revision and history.inverse is None
        try:
            service.undo(user, base_revision=restored.revision, queue_generation=restored.queue_generation)
        except MusicListeningSessionConflict:
            pass
        else:
            raise AssertionError("stale queue history remained undoable")
        session.commit()
    print(json.dumps({"recovered_revision": restored.revision, "stale_undo": "withheld"}))
else:
    raise AssertionError(f"unknown stage: {stage}")
'''


def source_revision(source: Path) -> str:
    result = subprocess.run(["git", "-C", str(source), "rev-parse", "HEAD"], check=True, capture_output=True, text=True)
    return result.stdout.strip()


def run_stage(source: Path, data_dir: Path, state_path: Path, name: str) -> dict[str, object]:
    environment = {key: value for key, value in os.environ.items() if not key.upper().startswith("LUMINA_")}
    environment.update({
        "LUMINA_DATA_DIR": str(data_dir),
        "LUMINA_COMPAT_STAGE": name,
        "LUMINA_COMPAT_STATE": str(state_path),
        "PYTHONPATH": str(source / "backend"),
    })
    result = subprocess.run(
        [sys.executable, "-c", STAGE], cwd=source / "backend", env=environment,
        check=False, capture_output=True, text=True, timeout=60,
    )
    if result.returncode:
        raise RuntimeError(f"{name} failed in {source}:\n{result.stderr or result.stdout}")
    try:
        return json.loads(result.stdout)
    except json.JSONDecodeError as error:
        raise RuntimeError(f"{name} emitted invalid proof output: {result.stdout}") from error


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--prior-source", required=True, type=Path,
                        help="local worktree pinned at the required prior source revision")
    args = parser.parse_args()
    prior = args.prior_source.resolve()
    if not (prior / "backend" / "app").is_dir():
        raise SystemExit(f"prior source is not a Lumina checkout: {prior}")
    if shutil.which("git") is None:
        raise SystemExit("git is required to verify the pinned prior source")
    revision = source_revision(prior)
    if revision != PRIOR_REVISION:
        raise SystemExit(f"prior source must be {PRIOR_REVISION}, found {revision}")

    dirty = subprocess.run(
        ["git", "-C", str(prior), "status", "--porcelain", "--", "backend/app"],
        check=True, capture_output=True, text=True,
    )
    if dirty.stdout.strip():
        raise SystemExit("Prior backend sources must match the pinned revision")

    with tempfile.TemporaryDirectory(prefix="lumina-music-queue-compat-") as temporary:
        data_dir = Path(temporary) / "synthetic-data"
        state_path = Path(temporary) / "state.json"
        evidence = {
            "current_create": run_stage(ROOT, data_dir, state_path, "create"),
            "prior_write": run_stage(prior, data_dir, state_path, "prior-write"),
            "current_recovery": run_stage(ROOT, data_dir, state_path, "recover"),
        }
    print(json.dumps(evidence, sort_keys=True))


if __name__ == "__main__":
    main()
