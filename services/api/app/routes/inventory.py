"""Inventory items and their triage decisions (Inventory Spec 1)."""

from __future__ import annotations

from typing import Any, Literal

from fastapi import APIRouter, Depends, HTTPException, Query, status
from pydantic import BaseModel, Field

from services.shared.repositories import inventory as inv

from ..auth import User
from ..permissions import INVENTORY_READ, INVENTORY_WRITE, TRIAGE_WRITE, require_scope

router = APIRouter(prefix="/inventory", tags=["Inventory"])

DecisionName = Literal[
    "delete",
    "archive",
    "convert_html",
    "remediate_pdf",
    "review",
    "exempt_third_party",
    "exempt_archived",
    "keep_as_is",
]


class SyncItem(BaseModel):
    url: str = Field(..., max_length=4096)
    title: str | None = Field(None, max_length=1000)
    language: str | None = Field(None, max_length=35)
    page_count: int | None = Field(None, ge=0)
    byte_size: int | None = Field(None, ge=0)
    sha256: str | None = Field(None, pattern=r"^[0-9a-f]{64}$")
    has_text_layer: bool | None = None
    is_tagged: bool | None = None
    is_form: bool | None = None
    is_encrypted: bool | None = None
    claims_pdfua: bool | None = None
    in_media_library: bool | None = None
    last_modified: str | None = None
    owner: str | None = Field(None, max_length=200)
    views_90d: int | None = Field(None, ge=0)
    external_issue_count: int | None = Field(None, ge=0)
    linked_from: list[str] = Field(default_factory=list, max_length=1000)


class SyncRequest(BaseModel):
    site_id: str
    source: Literal["wordpress", "drupal", "crawler", "sitemap", "import"] = "import"
    items: list[SyncItem] = Field(..., min_length=1, max_length=1000)


class Override(BaseModel):
    decision: DecisionName
    note: str | None = Field(None, max_length=2000)
    priority: int | None = Field(None, ge=1, le=5)


@router.post("/sync")
def sync_items(
    body: SyncRequest, _: User = Depends(require_scope(INVENTORY_WRITE))
) -> dict[str, Any]:
    """A connector or import batch: insert or refresh items by URL."""
    items = [i.model_dump(exclude_unset=True) for i in body.items]
    try:
        rows = inv.upsert_items(body.site_id, items, source=body.source)
    except inv.InventoryError as exc:
        raise HTTPException(status_code=422, detail=str(exc)) from exc
    return {
        "items": rows,
        "created": sum(1 for r in rows if r["created"]),
        "updated": sum(1 for r in rows if not r["created"]),
    }


@router.get("/items")
def list_items(
    site_id: str | None = None,
    decision: str | None = Query(None, description="a decision, or 'none'"),
    owner: str | None = None,
    document_class: str | None = None,
    priority: int | None = Query(None, ge=1, le=5),
    source: str | None = Query(None, description="a source flag"),
    include_removed: bool = False,
    cursor: str | None = None,
    limit: int = Query(50, ge=1, le=inv.MAX_PAGE),
    _: User = Depends(require_scope(INVENTORY_READ)),
) -> dict[str, Any]:
    try:
        return inv.list_items(
            site_id=site_id,
            decision=decision,
            owner=owner,
            document_class=document_class,
            priority=priority,
            source_flag=source,
            include_removed=include_removed,
            cursor=cursor,
            limit=limit,
        )
    except inv.InventoryError as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from exc


@router.get("/items/{item_id}")
def get_item(
    item_id: str, _: User = Depends(require_scope(INVENTORY_READ))
) -> dict[str, Any]:
    item = inv.get_item(item_id)
    if item is None:
        raise HTTPException(status_code=404, detail="Item not found")
    return item


@router.get("/items/{item_id}/decisions")
def list_decisions(
    item_id: str, _: User = Depends(require_scope(INVENTORY_READ))
) -> dict[str, Any]:
    if inv.get_item(item_id) is None:
        raise HTTPException(status_code=404, detail="Item not found")
    return {"decisions": inv.list_decisions(item_id)}


@router.post("/items/{item_id}/decisions", status_code=status.HTTP_201_CREATED)
def override_decision(
    item_id: str, body: Override, user: User = Depends(require_scope(TRIAGE_WRITE))
) -> dict[str, Any]:
    """A staff override; the earlier decisions stay in the history."""
    if inv.get_item(item_id) is None:
        raise HTTPException(status_code=404, detail="Item not found")
    api_key_id = (user.token_claims or {}).get("api_key_id")
    if not user.user_uuid and not api_key_id:
        raise HTTPException(status_code=403, detail="An override needs a named caller")
    return inv.override_decision(
        item_id,
        decision=body.decision,
        note=body.note,
        user_id=user.user_uuid,
        api_key_id=None if user.user_uuid else api_key_id,
        priority=body.priority,
    )
