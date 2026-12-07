"""Run the triage rules (Inventory Spec 3)."""

from __future__ import annotations

from typing import Any

from fastapi import APIRouter, Depends, HTTPException
from pydantic import BaseModel

from services.shared.repositories import inventory as inv

from ..auth import User
from ..permissions import TRIAGE_WRITE, require_scope
from ..services.triage import run_triage

router = APIRouter(prefix="/triage", tags=["Inventory"])


class TriageRun(BaseModel):
    site_id: str | None = None
    only_undecided: bool = False


@router.post("/run")
def run(
    body: TriageRun, _: User = Depends(require_scope(TRIAGE_WRITE))
) -> dict[str, Any]:
    """Re-run the rules for a site (or every site) and append the decisions."""
    if body.site_id is not None and inv.get_site(body.site_id) is None:
        raise HTTPException(status_code=404, detail="Site not found")
    return run_triage(site_id=body.site_id, only_undecided=body.only_undecided)
