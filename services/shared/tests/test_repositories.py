"""The API's Postgres repositories keep each tenant's rows to that tenant."""

from __future__ import annotations

import hashlib
import uuid

import pytest

from services.shared.repositories.api_keys import APIKeyRepository
from services.shared.repositories.demo_sessions import (
    DemoSessionRepository,
    move_demo_document,
)
from services.shared.repositories.documents import DocumentRepository
from services.shared.repositories.records import RecordStore, find_integration
from services.shared.tenancy import PUBLIC_DEMO_TENANT_ID, NoTenantError, use_tenant


def _doc(owner: str, **extra):  # type: ignore[no-untyped-def]
    return {
        "docId": str(uuid.uuid4()),
        "ownerId": owner,
        "status": "pending",
        "filename": "report.pdf",
        "metadata": {"source": "test"},
        **extra,
    }


def test_documents_are_invisible_to_other_tenants(tenants) -> None:  # type: ignore[no-untyped-def]
    alpha, beta = tenants
    repo = DocumentRepository()
    with use_tenant(alpha.tenant_id):
        created = repo.create_document(_doc("alice", fileSize=10))
    assert created["tenantId"] == str(alpha.tenant_id)
    assert created["status"] == "pending"

    with use_tenant(beta.tenant_id):
        assert repo.get_document(created["docId"]) is None
        assert repo.update_document_status(created["docId"], "completed") is False
        assert repo.delete_by_id(created["docId"]) is False

    with use_tenant(alpha.tenant_id):
        assert repo.update_document_status(created["docId"], "completed")
        doc = repo.get_document(created["docId"])
        assert doc is not None
        assert doc["status"] == "completed"
        assert doc["metadata"]["source"] == "test"
        listed = repo.get_documents_by_owner("alice")
        assert created["docId"] in [d["docId"] for d in listed["documents"]]


def test_repository_calls_need_a_tenant() -> None:
    with pytest.raises(NoTenantError):
        DocumentRepository().get_document(str(uuid.uuid4()))


def test_same_bytes_twice_keeps_both_records(tenants) -> None:  # type: ignore[no-untyped-def]
    alpha, _ = tenants
    repo = DocumentRepository()
    digest = hashlib.sha256(b"same bytes").hexdigest()
    with use_tenant(alpha.tenant_id):
        first = repo.create_document(_doc("alice", sha256=digest))
        second = repo.create_document(_doc("alice", sha256=digest))
    assert first["sha256"] == digest
    assert second["sha256"] is None
    assert second["metadata"]["duplicateOf"] == first["docId"]


def test_api_key_resolves_its_tenant(tenants) -> None:  # type: ignore[no-untyped-def]
    alpha, _ = tenants
    repo = APIKeyRepository()
    with use_tenant(alpha.tenant_id, alpha.user_id):
        key, raw = repo.generate_api_key("alice", "ci", ["read"])

    found = repo.validate_api_key(raw)  # no tenant in context yet
    assert found is not None
    assert found.tenant_id == str(alpha.tenant_id)
    assert repo.validate_api_key(raw + "x") is None

    with use_tenant(alpha.tenant_id):
        assert repo.deactivate_api_key(key.id)
    assert repo.validate_api_key(raw) is None


def test_demo_upload_moves_into_the_claiming_tenant(tenants) -> None:  # type: ignore[no-untyped-def]
    alpha, beta = tenants
    sessions = DemoSessionRepository()
    docs = DocumentRepository()
    session_id = f"s-{uuid.uuid4().hex}"
    sessions.get_or_create_session(session_id, "203.0.113.9", "pytest")
    with use_tenant(PUBLIC_DEMO_TENANT_ID):
        demo_doc = docs.create_document(_doc(f"demo:{session_id}"))
    sessions.record_upload(session_id, demo_doc["docId"])
    assert sessions.get_session_documents(session_id) == [demo_doc["docId"]]

    with use_tenant(beta.tenant_id):
        assert docs.get_document(demo_doc["docId"]) is None

    assert move_demo_document(demo_doc["docId"], alpha.tenant_id, "alice")
    assert sessions.claim_session(session_id, "alice")
    assert not sessions.claim_session(session_id, "mallory")

    with use_tenant(PUBLIC_DEMO_TENANT_ID):
        assert docs.get_document(demo_doc["docId"]) is None
    with use_tenant(alpha.tenant_id):
        moved = docs.get_document(demo_doc["docId"])
    assert moved is not None
    assert moved["ownerId"] == "alice"
    assert moved["metadata"]["source"] == "test"


def test_records_are_per_tenant(tenants) -> None:  # type: ignore[no-untyped-def]
    alpha, beta = tenants
    store = RecordStore("ai_feedback")
    with use_tenant(alpha.tenant_id):
        rid = store.insert({"docId": "d1", "rating": 4})
        record = store.get(rid)
        assert record is not None and record["rating"] == 4
        assert store.count({"docId": "d1"}) == 1
    with use_tenant(beta.tenant_id):
        assert store.get(rid) is None
        assert store.find({"docId": "d1"}) == []


def test_integration_lookup_before_tenant_is_known(tenants) -> None:  # type: ignore[no-untyped-def]
    alpha, _ = tenants
    integration_id = f"int-{uuid.uuid4().hex}"
    with use_tenant(alpha.tenant_id):
        RecordStore("client_registrations").put(
            integration_id, {"integration_id": integration_id, "name": "LMS"}
        )
    found = find_integration(integration_id)
    assert found is not None
    assert found["tenantId"] == str(alpha.tenant_id)
    assert find_integration("int-unknown") is None
