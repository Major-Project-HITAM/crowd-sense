"""Access to operator endpoints and a bounded, anonymous planner sample."""
from collections import deque
from pathlib import Path
from threading import Lock
import secrets
from fastapi import APIRouter, Depends, Header, HTTPException
from pydantic import BaseModel, ConfigDict, Field, StrictBool

KEY_PATH = Path.home() / ".crowd-sense" / "operator.key"
router = APIRouter()
history = deque(maxlen=100)
lock = Lock()


def authorize(authorization: str = Header(default="")):
    try:
        token = KEY_PATH.read_text(encoding="ascii").strip()
    except OSError:
        token = ""
    if not token or not secrets.compare_digest(authorization.encode(), ("Bearer " + token).encode()):
        raise HTTPException(401, "Operator access required")


class Check(BaseModel):
    model_config = ConfigDict(extra="forbid")
    kind: str = Field(pattern=r"^(ok|empty|invalid|invalid response|timeout|network|HTTP [1-5][0-9]{2})$")
    ms: int = Field(ge=0, le=3600000, strict=True)
    retried: StrictBool


@router.post("/api/telemetry/planner-check", status_code=202)
def record(check: Check):
    with lock:
        history.append(check.model_dump())
    return {"accepted": True}


@router.get("/api/analytics/planner-checks", dependencies=[Depends(authorize)])
def recent():
    with lock:
        return {"checks": list(history)}
