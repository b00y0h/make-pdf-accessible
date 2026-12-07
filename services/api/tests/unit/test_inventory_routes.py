"""Inventory, sites and triage routes: scopes, validation and wiring.

The repository is replaced by fakes here; services/shared/tests/test_inventory.py
runs it against Postgres with row-level security.
"""

from __future__ import annotations

from typing import Any

import pytest
from app.auth import User, get_current_user
from app.main import app
from app.routes import inventory as inventory_routes
from app.routes import sites as sites_routes
from app.routes import triage as triage_routes
from fastapi.testclient import TestClient

from services.shared.repositories import inventory as inv
from services.shared.tenancy import TenantContext, set_current_tenant

ITEM_ID = "11111111-1111-4111-8111-111111111111"
USER_ID = "22222222-2222-4222-8222-222222222222"


def _as(role: str | None = None, permissions: list[str] | None = None) -> None:
    async def fake_user() -> User:
        if permissions is not None:
            user = User(
                sub="apikey:k",
                token_claims={"api_key_id": "k-1", "permissions": permissions},
            )
        else:
            user = User(sub="ba_user", role="viewer")
            user.user_uuid = USER_ID
        set_current_tenant(
            TenantContext(
                tenant_id=__import__("uuid").UUID(
                    "00000000-0000-4000-8000-0000000000aa"
                ),
                role=role,
            )
        )
        return user

    app.dependency_overrides[get_current_user] = fake_user


@pytest.fixture
def client(monkeypatch: pytest.MonkeyPatch):  # type: ignore[no-untyped-def]
    calls: dict[str, Any] = {}

    def record(name: str, result: Any):  # type: ignore[no-untyped-def]
        def fn(*args: Any, **kwargs: Any) -> Any:
            calls[name] = (args, kwargs)
            if isinstance(result, Exception):
                raise result
            return result

        return fn

    monkeypatch.setattr(
        inv,
        "create_site",
        record("create_site", {"id": "s1", "base_url": "https://a.edu"}),
    )
    monkeypatch.setattr(inv, "list_sites", record("list_sites", []))
    monkeypatch.setattr(inv, "get_site", record("get_site", {"id": "s1"}))
    monkeypatch.setattr(
        inv, "list_items", record("list_items", {"items": [], "next_cursor": None})
    )
    monkeypatch.setattr(inv, "get_item", record("get_item", {"id": ITEM_ID}))
    monkeypatch.setattr(inv, "list_decisions", record("list_decisions", []))
    monkeypatch.setattr(
        inv, "override_decision", record("override_decision", {"decision": "delete"})
    )
    monkeypatch.setattr(
        inv,
        "upsert_items",
        record(
            "upsert_items",
            [{"id": ITEM_ID, "url": "https://a.edu/x.pdf", "created": True}],
        ),
    )
    monkeypatch.setattr(
        triage_routes,
        "run_triage",
        record("run_triage", {"items": 0, "by_decision": {}}),
    )
    test_client = TestClient(app)
    test_client.calls = calls  # type: ignore[attr-defined]
    yield test_client
    app.dependency_overrides.clear()
    set_current_tenant(None)


def test_routes_are_mounted() -> None:
    paths = set(app.openapi()["paths"])
    assert {
        "/v1/sites",
        "/v1/sites/{site_id}",
        "/v1/inventory/items",
        "/v1/inventory/items/{item_id}/decisions",
        "/v1/inventory/sync",
        "/v1/triage/run",
    } <= paths
    assert sites_routes.router and inventory_routes.router


def test_viewer_can_read_not_write(client: TestClient) -> None:
    _as(role="viewer")
    assert client.get("/v1/inventory/items").status_code == 200
    assert client.get("/v1/sites").status_code == 200
    assert (
        client.post("/v1/sites", json={"base_url": "https://a.edu"}).status_code == 403
    )
    assert client.post("/v1/triage/run", json={}).status_code == 403


def test_billing_role_cannot_read(client: TestClient) -> None:
    _as(role="billing")
    assert client.get("/v1/inventory/items").status_code == 403


def test_reviewer_can_override_not_add_sites(client: TestClient) -> None:
    _as(role="reviewer")
    resp = client.post(
        f"/v1/inventory/items/{ITEM_ID}/decisions",
        json={"decision": "delete", "note": "duplicate of the web page"},
    )
    assert resp.status_code == 201
    _, kwargs = client.calls["override_decision"]  # type: ignore[attr-defined]
    assert kwargs["user_id"] == USER_ID and kwargs["api_key_id"] is None
    assert (
        client.post("/v1/sites", json={"base_url": "https://a.edu"}).status_code == 403
    )


def test_editor_creates_a_site(client: TestClient) -> None:
    _as(role="editor")
    resp = client.post(
        "/v1/sites", json={"base_url": "https://a.edu", "crawl_config": {"rps": 2}}
    )
    assert resp.status_code == 201
    _, kwargs = client.calls["create_site"]  # type: ignore[attr-defined]
    assert kwargs["crawl_config"] == {"rps": 2} and kwargs["created_by"] == USER_ID


def test_duplicate_site_is_409(
    client: TestClient, monkeypatch: pytest.MonkeyPatch
) -> None:
    _as(role="owner")

    def dup(**_: Any) -> Any:
        raise inv.InventoryError("a site with base_url https://a.edu already exists")

    monkeypatch.setattr(inv, "create_site", dup)
    assert (
        client.post("/v1/sites", json={"base_url": "https://a.edu"}).status_code == 409
    )


def test_api_key_scopes(client: TestClient) -> None:
    _as(permissions=["inventory:read"])
    assert client.get("/v1/inventory/items").status_code == 200
    assert client.post("/v1/triage/run", json={}).status_code == 403
    _as(permissions=["triage.write"])  # dotted spelling works too
    assert client.post("/v1/triage/run", json={}).status_code == 200
    _as(permissions=["admin"])
    resp = client.post(
        f"/v1/inventory/items/{ITEM_ID}/decisions", json={"decision": "keep_as_is"}
    )
    assert resp.status_code == 201
    _, kwargs = client.calls["override_decision"]  # type: ignore[attr-defined]
    assert kwargs["api_key_id"] == "k-1"


def test_list_filters_pass_through(client: TestClient) -> None:
    _as(role="viewer")
    resp = client.get(
        "/v1/inventory/items",
        params={"decision": "none", "priority": 1, "source": "wordpress", "limit": 10},
    )
    assert resp.status_code == 200
    _, kwargs = client.calls["list_items"]  # type: ignore[attr-defined]
    assert (
        kwargs["decision"],
        kwargs["priority"],
        kwargs["source_flag"],
        kwargs["limit"],
    ) == (
        "none",
        1,
        "wordpress",
        10,
    )
    assert client.get("/v1/inventory/items", params={"limit": 500}).status_code == 422


def test_bad_cursor_is_400(client: TestClient, monkeypatch: pytest.MonkeyPatch) -> None:
    _as(role="viewer")

    def bad(**_: Any) -> Any:
        raise inv.InventoryError("invalid cursor")

    monkeypatch.setattr(inv, "list_items", bad)
    assert client.get("/v1/inventory/items", params={"cursor": "x"}).status_code == 400


def test_override_validates_the_decision(client: TestClient) -> None:
    _as(role="owner")
    resp = client.post(
        f"/v1/inventory/items/{ITEM_ID}/decisions", json={"decision": "burn"}
    )
    assert resp.status_code == 422


def test_unknown_item_is_404(
    client: TestClient, monkeypatch: pytest.MonkeyPatch
) -> None:
    _as(role="owner")
    monkeypatch.setattr(inv, "get_item", lambda *_: None)
    assert client.get(f"/v1/inventory/items/{ITEM_ID}").status_code == 404
    assert client.get(f"/v1/inventory/items/{ITEM_ID}/decisions").status_code == 404


def test_sync_counts_created(client: TestClient) -> None:
    _as(role="editor")
    resp = client.post(
        "/v1/inventory/sync",
        json={
            "site_id": "s1",
            "source": "wordpress",
            "items": [
                {
                    "url": "https://a.edu/x.pdf",
                    "page_count": 3,
                    "in_media_library": True,
                }
            ],
        },
    )
    assert resp.status_code == 200
    assert resp.json()["created"] == 1
    args, kwargs = client.calls["upsert_items"]  # type: ignore[attr-defined]
    assert args[1] == [
        {"url": "https://a.edu/x.pdf", "page_count": 3, "in_media_library": True}
    ]
    assert kwargs["source"] == "wordpress"


def test_triage_run_checks_the_site(
    client: TestClient, monkeypatch: pytest.MonkeyPatch
) -> None:
    _as(role="owner")
    monkeypatch.setattr(inv, "get_site", lambda *_: None)
    assert client.post("/v1/triage/run", json={"site_id": "nope"}).status_code == 404
