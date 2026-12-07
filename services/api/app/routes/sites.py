"""Sites: the websites and connections whose documents are inventoried."""

from __future__ import annotations

from typing import Any, Literal

from fastapi import APIRouter, Depends, HTTPException, status
from pydantic import BaseModel, Field

from services.shared.repositories import inventory as inv

from ..auth import User
from ..permissions import INVENTORY_READ, INVENTORY_WRITE, require_scope

router = APIRouter(prefix="/sites", tags=["Inventory"])


class SiteCreate(BaseModel):
    base_url: str = Field(..., max_length=2048, examples=["https://www.example.edu"])
    kind: Literal["web", "wordpress", "drupal", "lms", "import"] = "web"
    name: str | None = Field(None, max_length=200)
    crawl_config: dict[str, Any] = Field(
        default_factory=dict,
        description="include/exclude patterns, rps, depth, sitemap_urls, cms_hosts",
    )
    schedule: str | None = Field(
        None, max_length=100, description="cron; none = manual"
    )
    owner: str | None = Field(None, max_length=200)


@router.post("", status_code=status.HTTP_201_CREATED)
def create_site(
    body: SiteCreate, user: User = Depends(require_scope(INVENTORY_WRITE))
) -> dict[str, Any]:
    try:
        return inv.create_site(
            base_url=body.base_url,
            kind=body.kind,
            name=body.name,
            crawl_config=body.crawl_config,
            schedule=body.schedule,
            owner=body.owner,
            created_by=user.user_uuid,
        )
    except inv.InventoryError as exc:
        code = 409 if "already exists" in str(exc) else 422
        raise HTTPException(status_code=code, detail=str(exc)) from exc


@router.get("")
def list_sites(
    _: User = Depends(require_scope(INVENTORY_READ)),
) -> dict[str, Any]:
    return {"sites": inv.list_sites()}


@router.get("/{site_id}")
def get_site(
    site_id: str, _: User = Depends(require_scope(INVENTORY_READ))
) -> dict[str, Any]:
    site = inv.get_site(site_id)
    if site is None:
        raise HTTPException(status_code=404, detail="Site not found")
    return site
