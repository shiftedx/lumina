from __future__ import annotations

import sqlite3
from collections.abc import Callable
from contextlib import AbstractContextManager, closing, contextmanager
from pathlib import Path
from typing import Iterator

from sqlalchemy import create_engine, event, text
from sqlalchemy.orm import Session, declarative_base, sessionmaker

from app.config import settings
from app.persistence import discard_after_commit_actions, drain_after_commit_actions


Base = declarative_base()
engine = create_engine(settings.database_url, future=True, connect_args={"check_same_thread": False, "timeout": 10})
SessionLocal = sessionmaker(bind=engine, autoflush=False, autocommit=False, expire_on_commit=False, future=True)
# MediaTitle.added_at from the file times the scan already records (MediaArtifact.mtime_ns): a movie or episode's earliest
# version (extras never count; an mtime before 1970 or more than a day ahead is no file time), then a season's and a series' newest child.
# Written in SQLAlchemy's DateTime text so it compares with created_at and bound datetimes. Only changed rows are written.
# {ids} narrows a statement to some titles (media_titles.refresh_added_at).
_FILE_TIME = (
    "(SELECT strftime('%Y-%m-%d %H:%M:%S', min(a.mtime_ns) / 1000000000, 'unixepoch') || printf('.%06d', min(a.mtime_ns) / 1000 % 1000000)"
    " FROM library_items i JOIN library_item_artifacts l ON l.library_item_id = i.id JOIN media_artifacts a ON a.id = l.artifact_id"
    " WHERE i.title_id = media_titles.id AND i.extra_type IS NULL AND a.mtime_ns > 0"
    " AND a.mtime_ns <= CAST(strftime('%s', 'now') AS INTEGER) * 1000000000 + 86400000000000)"
)
_NEWEST_CHILD = "(SELECT max(c.added_at) FROM media_titles c WHERE c.parent_id = media_titles.id)"


# A scan never re-dates a title whose date is the user's or that is locked.
_UNPINNED = " AND NOT locked AND coalesce(json_extract(field_sources, '$.added_at'), '') != 'user'"


def _dating(leaf: str, guard: str = "") -> tuple[str, ...]:
    return tuple(
        f"UPDATE media_titles SET added_at = {value} WHERE type {kinds}{{ids}} AND added_at IS NOT {value}{guard}"
        for kinds, value in (("IN ('movie', 'episode')", leaf), ("= 'season'", _NEWEST_CHILD), ("= 'series'", _NEWEST_CHILD))
    )


# A scan: a file replaced in place (a re-encode) never makes its movie or episode later.
RESCAN_ADDED_AT_SQL = _dating(f"coalesce(min(added_at, {_FILE_TIME}), {_FILE_TIME}, added_at)", _UNPINNED)
# MediaTitle.category, one statement per level, run in this order: movies, series, then
# seasons and episodes inherit their series'. A title's path set is every artifact linked to its items (extras too) and,
# for a series, its episodes'. {match} tests one artifact's '/' || root path || '/' || relative path against the anime
# folders, so a root's own folders count; {scope} narrows a statement (CATEGORY_SCOPES), "" = every title.
# Only changed rows are written. UPDATE … FROM needs SQLite 3.33 (init_db checks).
_CATEGORY_FILES = (
    "library_items i JOIN library_item_artifacts l ON l.library_item_id = i.id"
    " JOIN media_artifacts a ON a.id = l.artifact_id JOIN storage_roots r ON r.id = a.root_id"
)
CATEGORY_SQL = (
    f"UPDATE media_titles SET category = d.v FROM (SELECT m.id, CASE WHEN EXISTS (SELECT 1 FROM {_CATEGORY_FILES}"
    " WHERE i.title_id = m.id AND {match}) THEN 'anime' ELSE 'movies' END AS v"
    " FROM media_titles m WHERE m.type = 'movie'{scope}) d WHERE media_titles.id = d.id AND media_titles.category IS NOT d.v",
    f"UPDATE media_titles SET category = d.v FROM (SELECT s.id, CASE WHEN EXISTS (SELECT 1 FROM {_CATEGORY_FILES}"
    " WHERE i.title_id = s.id AND {match})"
    f" OR EXISTS (SELECT 1 FROM media_titles se JOIN media_titles e ON e.parent_id = se.id JOIN {_CATEGORY_FILES}"
    " WHERE se.parent_id = s.id AND i.title_id = e.id AND {match}) THEN 'anime' ELSE 'shows' END AS v"
    " FROM media_titles s WHERE s.type = 'series'{scope}) d WHERE media_titles.id = d.id AND media_titles.category IS NOT d.v",
    "UPDATE media_titles SET category = (SELECT p.category FROM media_titles p WHERE p.id = media_titles.parent_id)"
    " WHERE type = 'season'{scope} AND category IS NOT (SELECT p.category FROM media_titles p WHERE p.id = media_titles.parent_id)",
    "UPDATE media_titles SET category = (SELECT p.category FROM media_titles p WHERE p.id = media_titles.parent_id)"
    " WHERE type = 'episode'{scope} AND category IS NOT (SELECT p.category FROM media_titles p WHERE p.id = media_titles.parent_id)",
)
# refresh_category's {scope} per statement (expanding bind parameters): the movies among the touched titles, then the
# touched series (with the series of touched seasons and episodes) and their seasons and episodes.
CATEGORY_SCOPES = (
    " AND m.id IN :movie_ids",
    " AND s.id IN :series_ids",
    " AND parent_id IN :series_ids",
    " AND parent_id IN (SELECT id FROM media_titles WHERE parent_id IN :series_ids)",
)

# Registers the current face-index schema's metadata hook before fresh schemas are created.
from app.services import photo_face_index_schema  # noqa: E402, F401

SCHEMA_VERSION = 44


class SchemaVersionError(RuntimeError):
    """The database was created by a different schema version."""


@event.listens_for(engine, "connect")
def configure_sqlite_connection(dbapi_connection, _connection_record) -> None:  # type: ignore[no-untyped-def]
    cursor = dbapi_connection.cursor()
    cursor.execute("PRAGMA journal_mode=WAL")
    cursor.execute("PRAGMA synchronous=NORMAL")
    # Browser requests abort after 20 seconds. A remaining uncoordinated writer
    # must fail fast enough for the API to return a useful 503 instead of
    # surfacing as a misleading client-side request timeout.
    cursor.execute("PRAGMA busy_timeout=10000")
    cursor.close()


def init_storage() -> None:
    settings.data_dir.mkdir(parents=True, exist_ok=True)
    settings.library_root.mkdir(parents=True, exist_ok=True)
    settings.temp_root.mkdir(parents=True, exist_ok=True)
    settings.archive_path.touch(exist_ok=True)


def register_models() -> None:
    from app import (  # noqa: F401
        book_models, models, photo_face_index_models, photo_face_models, photo_models, photo_preview_models, photo_root_models,
    )


def validate_database_schema(copy: sqlite3.Connection) -> None:
    """Require the current version and its mapped schema."""
    register_models()
    version = copy.execute("PRAGMA user_version").fetchone()[0]
    if version != SCHEMA_VERSION:
        raise SchemaVersionError(f"Database schema version {version} is unsupported by this release (requires {SCHEMA_VERSION}); refusing to start.")
    tables = {row[0] for row in copy.execute("SELECT name FROM sqlite_master WHERE type = 'table'")}
    # Optional ADR 0026 extension. Original schema-44 backups remain valid.
    required = set(Base.metadata.tables) - {"music_queue_history"}
    missing = required - tables
    changed = {
        table for table in required - missing
        if {row[1] for row in copy.execute(f"PRAGMA table_info({table})")} != {column.name for column in Base.metadata.tables[table].columns}
    }
    indexes = {row[0] for row in copy.execute("SELECT name FROM sqlite_master WHERE type = 'index'")}
    expected_indexes = {index.name for table in Base.metadata.tables.values() for index in table.indexes if index.name}
    triggers = {row[0] for row in copy.execute("SELECT name FROM sqlite_master WHERE type = 'trigger'")}
    absent = missing | changed | (expected_indexes - indexes) | (set(photo_face_index_schema.TRIGGER_NAMES) - triggers)
    if absent:
        raise SchemaVersionError(f"Database schema {SCHEMA_VERSION} is incomplete or corrupt ({', '.join(sorted(absent))}); refusing to start.")


def validate_database_file(path: Path) -> None:
    """Read a current SQLite file without opening the WAL-configuring engine."""
    with closing(sqlite3.connect(f"{path.resolve().as_uri()}?mode=ro", uri=True)) as copy:
        validate_database_schema(copy)


def _needs_schema_creation(path: Path) -> bool:
    if not path.exists():
        return True
    with closing(sqlite3.connect(f"{path.resolve().as_uri()}?mode=ro", uri=True)) as copy:
        if copy.execute("PRAGMA user_version").fetchone()[0] == 0 and copy.execute("SELECT 1 FROM sqlite_master LIMIT 1").fetchone() is None:
            return True
        validate_database_schema(copy)
        return False


def init_db() -> None:
    """Create the current schema on an empty database and validate a stamped current database."""
    from app.services.library_search import ensure_search_index
    register_models()

    if sqlite3.sqlite_version_info < (3, 33):  # UPDATE … FROM (CATEGORY_SQL)
        raise RuntimeError(f"SQLite 3.33 or later is required; this Python links SQLite {sqlite3.sqlite_version}.")

    init_storage()
    database = settings.data_dir / settings.database_filename
    if _needs_schema_creation(database):
        with engine.begin() as connection:
            # sqlite3's legacy transaction mode does not begin a transaction for DDL.
            connection.exec_driver_sql("BEGIN IMMEDIATE")
            Base.metadata.create_all(bind=connection)
            connection.execute(text(f"PRAGMA user_version = {SCHEMA_VERSION}"))
    else:
        from app.models import MusicQueueHistory
        from app.persistence import writer_admission_lock

        with writer_admission_lock, engine.begin() as connection:
            connection.exec_driver_sql("BEGIN IMMEDIATE")
            if not connection.scalar(text("SELECT 1 FROM sqlite_master WHERE name='music_queue_history' COLLATE NOCASE")):
                MusicQueueHistory.__table__.create(connection)
    ensure_search_index(engine)


@contextmanager
def session_scope(session_factory: Callable[[], Session] | None = None) -> Iterator[Session]:
    session = (SessionLocal if session_factory is None else session_factory)()
    try:
        yield session
        session.commit()
    except Exception:
        discard_after_commit_actions(session)
        session.rollback()
        raise
    else:
        # The teardown commit is the durable commit for writes made without a
        # seam call. It holds no writer admission slot, so the queued actions'
        # after-lock-release property holds trivially here.
        drain_after_commit_actions(session)
    finally:
        session.close()


def get_db() -> Iterator[Session]:
    with session_scope() as session:
        yield session


async def stream_session_scope() -> Callable[[], AbstractContextManager[Session]]:
    """Defer a direct stream's normal session lifecycle to its sync endpoint worker."""
    return session_scope
