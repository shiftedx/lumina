"""Opt-in, sequential music service benchmark. No media files or server required.

mise exec -- backend/.venv/bin/python scripts/perf/music_catalog.py --tracks 50000
Repeat with --tracks 250000. Use --sanity for a tiny fixture and one measured round.
"""
from __future__ import annotations

import argparse
import json
import math
import os
import sys
import tempfile
import time
from pathlib import Path

MEMBERS = ("owner", "viewer", "listener", "music", "music2", "denied")
QUERIES = ("ensemble00001", "composer1", "edition1", "moonlit", "ensembel00001")


def seed(count: int) -> None:
    from sqlalchemy import insert

    from app.db import SessionLocal, engine
    from app.models import LibraryItem, MediaTitle, MemberAccess, User
    from app.services.library_search import ensure_search_index

    with SessionLocal.begin() as db:
        db.add_all(User(id=name, username=name, display_name=name) for name in MEMBERS)
        db.add_all(MemberAccess(user_id=name, sections=["music"] if name != "denied" else ["movies"])
                   for name in MEMBERS[3:])

    # Two ten-track albums per artist. Keep entire artist trees private together.
    # Album parent links exercise artist visibility through a real music hierarchy.
    for start in range(0, count, 1000):
        artists, albums, tracks = [], [], []
        for i in range(start, min(count, start + 1000)):
            artist, album = i // 20, i // 10
            name = f"Ensemble{artist:05d}"
            if i % 20 == 0:
                artists.append(dict(
                    id=f"artist-{artist}", type="artist", key=f"artist:{artist}", name=name,
                    metadata_json={"genres": ["Ambient" if artist % 2 else "Classical"], "source": "benchmark"},
                ))
            if i % 10 == 0:
                albums.append(dict(
                    id=f"album-{album}", type="album", key=f"album:{album}", parent_id=f"artist-{artist}",
                    name=f"Record {album:05d} Edition{album % 3}",
                    metadata_json={"credits": [{"name": f"Composer{album % 17}", "role": "Composer"}],
                                   "mood": ["Moonlit" if album % 2 else "Bright"]},
                ))
            tracks.append(dict(
                id=f"track-{i}", title_id=f"album-{album}", user_id="owner", kind="track",
                visibility="private" if artist % 10 == 0 else "shared", status="available",
                title=f"Song {i}", uploader=name, metadata_json={"track_number": i % 10 + 1},
            ))
        with SessionLocal.begin() as db:
            db.execute(insert(MediaTitle), artists)
            db.execute(insert(MediaTitle), albums)
            db.execute(insert(LibraryItem), tracks)
    ensure_search_index(engine)


def validate(sample: dict, result, count: int, page_size: int) -> None:
    member, query, operation = sample["member"], sample["query"], sample["operation"]
    visible = count if member == "owner" else 0 if member == "denied" else count * 9 // 10
    if query:
        ids = result
        expected = None
    elif operation in ("album_first_page", "artist_first_page"):
        ids = [row.id for row in result.items]
        divisor = 10 if operation == "album_first_page" else 20
        expected_total = visible // divisor
        expected = min(page_size, expected_total)
        if result.total != expected_total:
            sample["error"] = "wrong_total"
    else:
        ids = [row.id for row in result]
        expected = min(100, visible)
    sample["rows"] = len(ids)
    if expected is not None and len(ids) != expected:
        sample["error"] = "wrong_size"
    if query and (len(ids) > page_size or (visible and not ids and query != QUERIES[-1])):
        sample["error"] = "unexpected_search_size"
    for key in ids:
        kind, number = key.split("-")
        artist = int(number) // {"track": 20, "album": 2, "artist": 1}[kind]
        if not visible or (member != "owner" and artist % 10 == 0):
            sample["error"] = "visibility"


def measure(count: int, rounds: int, page_size: int) -> dict:
    from sqlalchemy import event

    from app.db import SessionLocal, engine
    from app.models import User
    from app.routers.titles import list_titles
    from app.services.library_search import LibrarySearchService
    from app.services.music_playlists import mix

    statements = 0

    def record(*_args):
        nonlocal statements
        statements += 1

    event.listen(engine, "before_cursor_execute", record)
    samples = []
    try:
        for trial in range(-1, rounds):
            for index, member in enumerate(MEMBERS):
                for operation in ("title_search", "album_first_page", "artist_first_page", "rotation_mix"):
                    if operation != "title_search" and trial >= 30:
                        continue
                    query = QUERIES[(trial + index) % len(QUERIES)] if operation == "title_search" else None
                    sample = dict(operation=operation, member=member, query=query, trial=trial,
                                  warmup=trial == -1, error=None)
                    with SessionLocal() as db:
                        user = db.get_one(User, member)
                        statements = 0
                        started = time.perf_counter_ns()
                        try:
                            if query:
                                result = LibrarySearchService(db).title_ids_for_query(user, query, limit=page_size)
                            elif operation == "album_first_page":
                                result = list_titles(type_="album", cursor=None, letter=None, limit=page_size,
                                                     year_from=None, year_to=None, current_user=user, db=db)
                            elif operation == "artist_first_page":
                                result = list_titles(type_="artist", cursor=None, letter=None, limit=page_size,
                                                     year_from=None, year_to=None, current_user=user, db=db)
                            else:
                                result = mix(db, user, "rotation")
                        except Exception as exc:
                            sample["error"] = type(exc).__name__
                        finally:
                            sample.update(ms=(time.perf_counter_ns() - started) / 1e6, sql_statements=statements)
                        if sample["error"] is None:
                            validate(sample, result, count, page_size)
                    samples.append(sample)
    finally:
        event.remove(engine, "before_cursor_execute", record)

    summary = {}
    for operation in ("title_search", "album_first_page", "artist_first_page", "rotation_mix"):
        rows = [s for s in samples if s["operation"] == operation and not s["warmup"]]
        times = sorted(s["ms"] for s in rows)
        summary[operation] = dict(n=len(times), errors=sum(bool(s["error"]) for s in rows),
                                  p50_ms=times[math.ceil(len(times) * .50) - 1],
                                  p95_ms=times[math.ceil(len(times) * .95) - 1], worst_ms=times[-1])
    return dict(fixture="music-v1", tracks=count, search_and_album_limit=page_size, artist_limit=page_size, mix_limit=100,
                timing="Sequential in-process wall ms including SQL counting, excluding member load and HTTP. "
                       "Nearest rank across members including failures, excluding warmup.",
                errors_including_warmup=sum(bool(s["error"]) for s in samples), summary=summary, samples=samples)


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    size = parser.add_mutually_exclusive_group(required=True)
    size.add_argument("--tracks", type=int, choices=(50_000, 250_000))
    size.add_argument("--sanity", action="store_true")
    parser.add_argument("--page-size", type=int, choices=(30, 60, 120), default=60)
    args = parser.parse_args()
    count = 200 if args.sanity else args.tracks
    with tempfile.TemporaryDirectory(prefix="lumina-music-") as root:
        for key in list(os.environ):
            if key.upper().startswith("LUMINA_"):
                del os.environ[key]
        os.environ["LUMINA_DATA_DIR"] = root
        sys.path.insert(0, str(Path(__file__).resolve().parents[2] / "backend"))
        from app.db import engine, init_db

        if Path(engine.url.database).resolve().parent != Path(root).resolve():
            raise RuntimeError("Expected disposable database")
        try:
            init_db()
            seed(count)
            report = measure(count, 1 if args.sanity else 100, args.page_size)
        finally:
            engine.dispose()
    print(json.dumps(report))
    return int(bool(report["errors_including_warmup"]))


if __name__ == "__main__":
    sys.exit(main())
