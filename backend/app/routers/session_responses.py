"""Keep browser-local storage identifiers out of connected-client responses."""

from fastapi import Request, Response
from fastapi.responses import JSONResponse
from sqlalchemy.orm import Session

from app.account_schemas import SessionResponse
from app.models import User
from app.services.connected_apps import music_storage_id
from app.services.users import UserService


def browser_session_response(
    db: Session, response: Response, user: User, *, csrf_token: str | None = None,
) -> SessionResponse:
    response.headers["Cache-Control"] = "no-store"
    return SessionResponse(user=UserService(db).serialize_user(user), csrf_token=csrf_token,
                           music_storage_id=music_storage_id(db, user))


def session_response(
    db: Session, request: Request, response: Response, user: User, *, csrf_token: str | None = None,
) -> SessionResponse | JSONResponse:
    if getattr(request.state, "via_session", False):
        return browser_session_response(db, response, user, csrf_token=csrf_token)
    # Connected and Basic clients keep their existing response shape. In
    # particular, a local storage namespace is not a portable credential.
    return JSONResponse(SessionResponse(user=UserService(db).serialize_user(user), csrf_token=csrf_token).model_dump(
        mode="json", exclude={"music_storage_id"},
    ))
