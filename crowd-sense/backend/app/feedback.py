"""Store the original passenger report alongside its three-level projection."""
from contextlib import closing
import logging
import sqlite3
import time
from typing import Annotated, Literal
from uuid import UUID

from fastapi import HTTPException
from pydantic import BaseModel, ConfigDict, Field, StringConstraints, model_validator

logger = logging.getLogger(__name__)
Identifier = Annotated[str, StringConstraints(strip_whitespace=True, min_length=1, max_length=256)]
Category = Literal["empty_bus", "seats_available", "mostly_standing", "very_crowded",
                   "footboard_passengers", "unable_to_board"]

# Prototype weights on the existing 60-person scale. These are crowd signals,
# never measurements or evidence that boarding an overloaded bus is safe.
CATEGORY = {
    "empty_bus": ("Low", 0),
    "seats_available": ("Low", 15),
    "mostly_standing": ("Moderate", 34),
    "very_crowded": ("High", 52),
    "footboard_passengers": ("High", 60),
    "unable_to_board": ("High", 60),
}
LEGACY = {"Low": 15, "Moderate": 34, "High": 52}
OLD_LABELS = {"footboard_passengers": "Overcrowded", "unable_to_board": "Critical"}


class FeedbackPayload(BaseModel):
    model_config = ConfigDict(extra="forbid", str_strip_whitespace=True)
    route_id: Identifier
    stop_id: Identifier | None = None
    report_category: Category | None = None
    crowd_level: Identifier | None = None
    day_of_week: int | None = Field(None, ge=0, le=6, strict=True)
    hour: int | None = Field(None, ge=0, le=23, strict=True)
    report_id: UUID | None = None

    @model_validator(mode="after")
    def validate_report(self):
        category = self.report_category
        label = self.crowd_level.capitalize() if self.crowd_level else None
        if category is None:
            if label not in LEGACY:
                raise ValueError("Choose a report category or a supported crowd level.")
        else:
            if not self.stop_id:
                raise ValueError("Choose a boarding stand.")
            expected = CATEGORY[category][0]
            if label is not None and label not in (expected, OLD_LABELS.get(category)):
                raise ValueError("The crowd level conflicts with the selected category.")
            label = expected
        self.crowd_level = label
        return self


def _schema(db):
    db.execute("""
        CREATE TABLE IF NOT EXISTS crowd_feedback (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            route_id TEXT NOT NULL, stop_id TEXT, crowd_level TEXT NOT NULL,
            reported_passengers INTEGER NOT NULL, day_of_week INTEGER NOT NULL,
            hour INTEGER NOT NULL, created_at REAL NOT NULL,
            report_category TEXT, report_id TEXT
        )
    """)
    columns = {row[1] for row in db.execute("PRAGMA table_info(crowd_feedback)")}
    # Legacy reports have no exact category. Leave those values NULL.
    for name in ("report_category", "report_id"):
        if name not in columns:
            db.execute(f"ALTER TABLE crowd_feedback ADD COLUMN {name} TEXT")
    db.execute("""CREATE UNIQUE INDEX IF NOT EXISTS idx_feedback_report_id
                  ON crowd_feedback(report_id) WHERE report_id IS NOT NULL""")
    db.execute("""CREATE INDEX IF NOT EXISTS idx_feedback_route_slot
                  ON crowd_feedback(route_id,day_of_week,hour,stop_id)""")


def _validate_route(db, route, stop):
    if stop is None:
        found = db.execute("SELECT 1 FROM routes WHERE route_id=? LIMIT 1", (route,)).fetchone()
    else:
        found = db.execute("""
            SELECT 1 FROM stop_times s JOIN trips t ON t.trip_id=s.trip_id
            WHERE s.stop_id=? AND t.route_id=? LIMIT 1
        """, (stop, route)).fetchone()
    if not found:
        raise HTTPException(422, "Choose a valid route and boarding stand.")


def save_report(payload, get_db, get_day_and_hour):
    day, hour = get_day_and_hour(payload.day_of_week, payload.hour)
    route, stop = payload.route_id, payload.stop_id
    category, level = payload.report_category, payload.crowd_level
    key = str(payload.report_id) if payload.report_id else None
    weight = CATEGORY[category][1] if category else LEGACY[level]
    try:
        with closing(get_db()) as db, db:
            # Serialize concurrent first writes, migrations and retry checks.
            db.execute("BEGIN IMMEDIATE")
            _schema(db)
            previous = None
            if key:
                previous = db.execute("""
                    SELECT route_id,stop_id,crowd_level,report_category,day_of_week,hour
                    FROM crowd_feedback WHERE report_id=?
                """, (key,)).fetchone()
            if previous is not None:
                if payload.day_of_week is None:
                    day = previous[4]
                if payload.hour is None:
                    hour = previous[5]
                if tuple(previous) != (route, stop, level, category, day, hour):
                    raise HTTPException(409, "This report ID was already used for a different report.")
            else:
                _validate_route(db, route, stop)
                db.execute("""
                    INSERT INTO crowd_feedback
                        (route_id,stop_id,crowd_level,report_category,reported_passengers,
                         day_of_week,hour,created_at,report_id)
                    VALUES (?,?,?,?,?,?,?,?,?)
                """, (route, stop, level, category, weight, day, hour, time.time(), key))
            total = db.execute("SELECT COUNT(*) FROM crowd_feedback").fetchone()[0]
    except sqlite3.Error as exc:
        logger.exception("Unable to save crowd feedback")
        raise HTTPException(503, "Feedback storage is unavailable. Please retry.") from exc
    return {
        "status": "ok", "report_id": key, "duplicate": previous is not None,
        "route_id": route, "stop_id": stop, "day_of_week": day, "hour": hour,
        "crowd_level": level, "report_category": category, "total_reports": total,
    }
