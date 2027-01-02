"""Native Jellyfin-authenticated household music listening rooms."""
from __future__ import annotations

import math
from typing import Annotated

from fastapi import APIRouter, Depends, HTTPException, Request, Response, status
from fastapi.encoders import jsonable_encoder
from pydantic import Field, field_validator
from sqlalchemy.orm import Session

from app.db import get_db
from app.music_schemas import MusicBody
from app.routers.jellyfin_integration import JellyfinCaller, jellyfin_caller
from app.services.rate_limit import enforce_rate_limit
from app.services.media_titles import jellyfin_id, parse_item_id
from app.services.music_listening_rooms import (
    MAX_POSITION_SECONDS,
    UNSET,
    MusicListeningRoomService,
    MusicRoomError,
    MusicRoomForbidden,
    MusicRoomFull,
    MusicRoomInvalid,
    MusicRoomNotFound,
)

router = APIRouter(prefix="/rooms")
Caller = Annotated[JellyfinCaller, Depends(jellyfin_caller)]
Db = Annotated[Session, Depends(get_db, scope="function")]
TrackId = Annotated[str, Field(min_length=1, max_length=128)]


class RoomStateBody(MusicBody):
    track_id: TrackId | None = None
    position_seconds: float = Field(default=0, ge=0, le=MAX_POSITION_SECONDS)
    is_playing: bool = False

    @field_validator("position_seconds")
    @classmethod
    def finite_position(cls, value: float) -> float:
        if not math.isfinite(value):
            raise ValueError("position_seconds must be finite")
        return value


class RoomHeartbeatBody(MusicBody):
    track_id: TrackId | None = None
    position_seconds: float | None = Field(default=None, ge=0, le=MAX_POSITION_SECONDS)
    is_playing: bool | None = None

    @field_validator("position_seconds")
    @classmethod
    def finite_position(cls, value: float | None) -> float | None:
        if value is not None and not math.isfinite(value):
            raise ValueError("position_seconds must be finite")
        return value


class RoomJoinBody(MusicBody):
    code: str = Field(min_length=6, max_length=6, pattern=r"^[A-Za-z0-9]+$")


class RoomSuggestionBody(MusicBody):
    track_id: TrackId


def _id(value: str) -> str:
    return parse_item_id(value) or value


def _native(value):  # noqa: ANN001, ANN202
    """Map shared music metadata to the native Jellyfin stream contract."""
    value = jsonable_encoder(value)
    if isinstance(value, list):
        return [_native(row) for row in value]
    if not isinstance(value, dict):
        return value
    result = {key: _native(row) for key, row in value.items()}
    if "id" in result and "audio_url" in result:
        result["audio_url"] = f"/Audio/{jellyfin_id(result['id'])}/stream"
    if "id" in result and "artwork_url" in result:
        album = result.get("album_id")
        result["artwork_url"] = f"/Items/{jellyfin_id(album)}/Images/Primary" if album and result.get("artwork_url") else None
    if "id" in result and "poster_url" in result and result["poster_url"]:
        result["poster_url"] = f"/Items/{jellyfin_id(result['id'])}/Images/Primary"
    return result


def _http_error(error: MusicRoomError) -> HTTPException:
    if isinstance(error, MusicRoomForbidden):
        return HTTPException(status_code=403, detail=str(error))
    if isinstance(error, MusicRoomFull):
        return HTTPException(status_code=409, detail=str(error))
    if isinstance(error, MusicRoomInvalid):
        return HTTPException(status_code=422, detail=str(error))
    if isinstance(error, MusicRoomNotFound):
        return HTTPException(status_code=404, detail=str(error))
    return HTTPException(status_code=404, detail="Listening room not found")


def _call(action):  # noqa: ANN001, ANN202
    try:
        return action()
    except MusicRoomError as error:
        raise _http_error(error) from None


@router.post("", status_code=status.HTTP_201_CREATED)
def create_room(body: RoomStateBody, request: Request, caller: Caller, db: Db) -> dict:
    enforce_rate_limit("music_room_entry", request, user_id=caller.user.id)
    return _native(_call(lambda: MusicListeningRoomService(db).create(
        caller.user,
        track_id=_id(body.track_id) if body.track_id is not None else None,
        position_seconds=body.position_seconds,
        is_playing=body.is_playing,
    )))


@router.post("/join")
def join_room(body: RoomJoinBody, request: Request, caller: Caller, db: Db) -> dict:
    enforce_rate_limit("music_room_entry", request, user_id=caller.user.id)
    return _native(_call(lambda: MusicListeningRoomService(db).join(caller.user, body.code)))


@router.get("/{room_id}")
def room_snapshot(room_id: str, caller: Caller, db: Db) -> dict:
    return _native(_call(lambda: MusicListeningRoomService(db).snapshot(caller.user, room_id)))


@router.put("/{room_id}/state")
def publish_state(room_id: str, body: RoomStateBody, caller: Caller, db: Db) -> dict:
    return _native(_call(lambda: MusicListeningRoomService(db).publish_state(
        caller.user,
        room_id,
        track_id=_id(body.track_id) if body.track_id is not None else None,
        position_seconds=body.position_seconds,
        is_playing=body.is_playing,
    )))


@router.post("/{room_id}/heartbeat")
def heartbeat(room_id: str, body: RoomHeartbeatBody, caller: Caller, db: Db) -> dict:
    track_id = (
        _id(body.track_id) if body.track_id is not None else None
        if "track_id" in body.model_fields_set else UNSET
    )
    position = body.position_seconds if "position_seconds" in body.model_fields_set else UNSET
    playing = body.is_playing if "is_playing" in body.model_fields_set else UNSET
    return _native(_call(lambda: MusicListeningRoomService(db).heartbeat(
        caller.user, room_id, track_id=track_id, position_seconds=position, is_playing=playing,
    )))


@router.post("/{room_id}/suggestions")
def suggest(room_id: str, body: RoomSuggestionBody, caller: Caller, db: Db) -> dict:
    return _native(_call(lambda: MusicListeningRoomService(db).suggest(caller.user, room_id, _id(body.track_id))))


@router.post("/{room_id}/end", status_code=status.HTTP_204_NO_CONTENT)
def end_room(room_id: str, caller: Caller, db: Db) -> Response:
    _call(lambda: MusicListeningRoomService(db).end(caller.user, room_id))
    return Response(status_code=status.HTTP_204_NO_CONTENT)
