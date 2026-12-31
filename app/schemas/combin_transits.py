"""Request-Schema für die Combin-Transit-Auswertung (COMB-03, COMB-05)."""
from __future__ import annotations

from pydantic import BaseModel, Field

from app.schemas.transits import DateObject


class CombinTransitRequest(BaseModel):
    """Request für Combin-Transite: zwei eigene Personen und ein Stichtag.

    Keine Namens-, Filter- oder Transit-Ort-Felder (D-01, D-20): Namen kommen aus
    der Datenbank, der Aspektfilter ist fest (IDs 2..12), und der Transit wird am
    Combin-Ort gerechnet. Fachliche Prüfungen liegen im gemeinsamen Lader, nicht
    in Pydantic-Validatoren (sonst antwortet der Chart-Daten-Weg mit 500).
    """

    person_a_id: int | None = Field(
        default=None,
        ge=1,
        le=2147483647,
        description="Person A's user_persons.id (None = logged-in user's own profile)",
    )
    person_b_id: int | None = Field(
        default=None,
        ge=1,
        le=2147483647,
        description="Person B's user_persons.id (None = logged-in user's own profile)",
    )
    interpretation_id: int | None = Field(
        default=None,
        ge=1,
        le=2147483647,
        description="ID of an existing combin_transits session to append to",
    )
    transitdate: DateObject
    additional_question: str | None = Field(
        default=None,
        max_length=255,
        description="Optional follow-up question that should be considered in the AI interpretation",
    )
