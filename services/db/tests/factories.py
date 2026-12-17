"""Build one tenant's full object graph through the app role."""

from __future__ import annotations

import hashlib
import uuid
from dataclasses import dataclass, field
from typing import Any

from sqlalchemy import Engine, text

from mpa_db import hash_api_key, tenant_transaction, user_transaction


def sha(label: str) -> str:
    return hashlib.sha256(label.encode()).hexdigest()


@dataclass
class TenantGraph:
    tenant_id: uuid.UUID
    user_id: uuid.UUID
    document_id: uuid.UUID
    job_id: uuid.UUID
    api_key: str
    rows: dict[str, int] = field(default_factory=dict)


TENANT_TABLES = (
    "tenants",
    "memberships",
    "api_keys",
    "documents",
    "jobs",
    "page_tasks",
    "artifact_index",
    "artifacts",
    "review_items",
    "evidence_packs",
    "document_locations",
    "idempotency_keys",
    "demo_sessions",
    "api_records",
    "job_events",
    "tenant_domains",
    "sso_connections",
    "sites",
    "crawls",
    "inventory_items",
    "inventory_links",
    "triage_decisions",
    "analytics_imports",
    "crawl_frontier",
    "webhook_endpoints",
    "webhook_deliveries",
    "connectors",
    "publications",
    "billing_accounts",
    "billing_usage",
    "usage_meters",
)

# Tables app_rw may only insert into and read (no UPDATE or DELETE grant).
APPEND_ONLY_TABLES = ("triage_decisions",)
UPDATABLE_TABLES = tuple(t for t in TENANT_TABLES if t not in APPEND_ONLY_TABLES)


def build_tenant(engine: Engine, label: str) -> TenantGraph:
    tenant_id, user_id = uuid.uuid4(), uuid.uuid4()
    document_id, job_id = uuid.uuid4(), uuid.uuid4()
    api_key = f"mpa_test_{label}_{uuid.uuid4().hex}"
    recipe = sha(f"recipe-{label}")
    doc_sha = sha(f"doc-{label}")

    with user_transaction(engine, user_id) as conn:
        conn.execute(
            text("INSERT INTO users (id, email) VALUES (:id, :email)"),
            {"id": user_id, "email": f"{label}-{user_id.hex[:8]}@example.edu"},
        )

    def run(conn: Any, sql: str, **params: Any) -> None:
        conn.execute(
            text(sql), {"t": tenant_id, "d": document_id, "j": job_id, **params}
        )

    with tenant_transaction(engine, tenant_id, user_id=user_id) as conn:
        run(
            conn,
            "INSERT INTO tenants (id, slug, name) VALUES (:t, :slug, :name)",
            slug=f"{label}-{tenant_id.hex[:8]}",
            name=f"Tenant {label}",
        )
        run(
            conn,
            "INSERT INTO memberships (user_id, tenant_id, role) VALUES (:u, :t, 'owner')",
            u=user_id,
        )
        run(
            conn,
            "INSERT INTO api_keys (tenant_id, name, key_hash, prefix, scopes)"
            " VALUES (:t, 'test', :h, :p, ARRAY['jobs:read'])",
            h=hash_api_key(api_key),
            p=api_key[:12],
        )
        connection_id = uuid.uuid4()
        run(
            conn,
            "INSERT INTO sso_connections (id, tenant_id, provider_id, protocol, name)"
            " VALUES (:c, :t, :pid, 'saml', 'Campus SAML')",
            c=connection_id,
            pid=f"{label}-{tenant_id.hex[:8]}",
        )
        run(
            conn,
            "INSERT INTO tenant_domains (tenant_id, domain, verification_token,"
            " verified_at, sso_connection_id) VALUES (:t, :dom, 'tok', now(), :c)",
            dom=f"{label}-{tenant_id.hex[:8]}.test",
            c=connection_id,
        )
        run(
            conn,
            "INSERT INTO documents (id, tenant_id, sha256, page_count, title)"
            " VALUES (:d, :t, :sha, 3, 'Syllabus')",
            sha=doc_sha,
        )
        run(
            conn,
            "INSERT INTO jobs (id, tenant_id, document_id, profile, source_sha256,"
            " recipe, cache_key, page_count, requested_by)"
            " VALUES (:j, :t, :d, 'pdf_ua1_standard', :sha, :r, :ck, 3, :u)",
            sha=doc_sha,
            r=recipe,
            ck=f"{tenant_id}#{doc_sha}#{recipe}",
            u=user_id,
        )
        run(conn, "UPDATE documents SET current_job_id = :j WHERE id = :d")
        for page in (1, 2, 3):
            run(
                conn,
                "INSERT INTO page_tasks (tenant_id, job_id, page_number)"
                " VALUES (:t, :j, :n)",
                n=page,
            )
        run(
            conn,
            "INSERT INTO artifact_index (tenant_id, sha256, recipe, job_id,"
            " artifact_prefix) VALUES (:t, :sha, :r, :j, :prefix)",
            sha=doc_sha,
            r=recipe,
            prefix=f"{tenant_id}/artifacts/{doc_sha}/{recipe}/",
        )
        run(
            conn,
            "INSERT INTO artifacts (tenant_id, job_id, document_id, kind, bucket,"
            " object_key) VALUES (:t, :j, :d, 'tagged_pdf', 'artifacts', :k)",
            k=f"{tenant_id}/artifacts/{doc_sha}/{recipe}/tagged.pdf",
        )
        run(
            conn,
            "INSERT INTO review_items (tenant_id, document_id, job_id, element_ref,"
            " kind, confidence) VALUES (:t, :d, :j, 'p1/Figure[1]', 'alt_text', 0.42)",
        )
        run(
            conn,
            "INSERT INTO evidence_packs (tenant_id, document_id, job_id,"
            " evidence_prefix, manifest_sha256, retain_until)"
            " VALUES (:t, :d, :j, :prefix, :m, now() + interval '3 years')",
            prefix=f"{tenant_id}/evidence/{doc_sha}/{recipe}/{job_id}/",
            m=sha(f"manifest-{label}"),
        )
        run(
            conn,
            "INSERT INTO document_locations (tenant_id, document_id, kind, locator)"
            " VALUES (:t, :d, 'url', :loc)",
            loc=f"https://{label}.example.edu/syllabus.pdf",
        )
        run(
            conn,
            "INSERT INTO idempotency_keys (tenant_id, key, scope, request_sha256)"
            " VALUES (:t, 'client-key-1', 'POST /v1/jobs', :h)",
            h=sha(f"request-{label}"),
        )
        run(
            conn,
            "INSERT INTO demo_sessions (tenant_id, session_id, ip_address)"
            " VALUES (:t, :sid, '203.0.113.7')",
            sid=f"session-{label}",
        )
        run(
            conn,
            "INSERT INTO api_records (tenant_id, collection, id, data)"
            " VALUES (:t, 'ai_feedback', :rid, '{}')",
            rid=f"feedback-{label}",
        )
        run(
            conn,
            "INSERT INTO job_events (id, tenant_id, job_id, type, step, at)"
            " VALUES (:e, :t, :j, 'step.finished', 'split', now())",
            e=uuid.uuid4(),
        )
        site_id, crawl_id, item_id = uuid.uuid4(), uuid.uuid4(), uuid.uuid4()
        run(
            conn,
            "INSERT INTO sites (id, tenant_id, base_url) VALUES (:s, :t, :url)",
            s=site_id,
            url=f"https://{label}.example.edu",
        )
        run(
            conn,
            "INSERT INTO crawls (id, tenant_id, site_id, status)"
            " VALUES (:c, :t, :s, 'running')",
            c=crawl_id,
            s=site_id,
        )
        run(
            conn,
            "INSERT INTO inventory_items (id, tenant_id, site_id, url, document_id,"
            " sha256, page_count) VALUES (:i, :t, :s, :url, :d, :sha, 3)",
            i=item_id,
            s=site_id,
            url=f"https://{label}.example.edu/syllabus.pdf",
            sha=doc_sha,
        )
        run(
            conn,
            "INSERT INTO inventory_links (tenant_id, inventory_item_id, from_url)"
            " VALUES (:t, :i, :url)",
            i=item_id,
            url=f"https://{label}.example.edu/courses",
        )
        run(
            conn,
            "INSERT INTO triage_decisions (tenant_id, inventory_item_id, decision,"
            " rule_id, rationale, decided_by) VALUES (:t, :i, 'convert_html',"
            " 'R-HTML-01', 'Text-heavy web document', 'rules')",
            i=item_id,
        )
        run(
            conn,
            "INSERT INTO analytics_imports (tenant_id, site_id, kind, rows, matched)"
            " VALUES (:t, :s, 'ga4', 10, 1)",
            s=site_id,
        )
        run(
            conn,
            "INSERT INTO crawl_frontier (tenant_id, crawl_id, url_hash, url)"
            " VALUES (:t, :c, :h, :url)",
            c=crawl_id,
            h=hashlib.sha256(label.encode()).digest(),
            url=f"https://{label}.example.edu/",
        )
        endpoint_id, connector_id = uuid.uuid4(), uuid.uuid4()
        run(
            conn,
            "INSERT INTO webhook_endpoints (id, tenant_id, url, secret_encrypted,"
            " secret_hint) VALUES (:w, :t, :url, '\\x00', 'whsec_ab')",
            w=endpoint_id,
            url=f"https://{label}.example.edu/hooks",
        )
        run(
            conn,
            "INSERT INTO webhook_deliveries (tenant_id, endpoint_id, event_id, event,"
            " payload, payload_sha256) VALUES (:t, :w, :e, 'job.completed', '{}', :h)",
            w=endpoint_id,
            e=uuid.uuid4(),
            h=sha(f"payload-{label}"),
        )
        run(
            conn,
            "INSERT INTO connectors (id, tenant_id, site_id, kind, external_id)"
            " VALUES (:c, :t, :s, 'wordpress', :url)",
            c=connector_id,
            s=site_id,
            url=f"https://{label}.example.edu",
        )
        run(
            conn,
            "INSERT INTO publications (tenant_id, connector_id, document_id, job_id,"
            " kind, target_url, redirect_from_url) VALUES (:t, :c, :d, :j,"
            " 'html_page', :url, :old)",
            c=connector_id,
            url=f"https://{label}.example.edu/syllabus/",
            old=f"https://{label}.example.edu/syllabus.pdf",
        )
        run(
            conn,
            "INSERT INTO billing_accounts (tenant_id, stripe_customer_id, status,"
            " allowance_pages) VALUES (:t, :cus, 'active', 1500)",
            cus=f"cus_{label}_{tenant_id.hex[:8]}",
        )
        run(
            conn,
            "INSERT INTO billing_usage (job_id, tenant_id, pages, overage_pages)"
            " VALUES (:j, :t, 3, 0)",
        )
        run(
            conn,
            "INSERT INTO usage_meters (tenant_id, job_id, stage, meter, quantity)"
            " VALUES (:t, :j, 'tag', 'pages', 3)",
        )
    return TenantGraph(tenant_id, user_id, document_id, job_id, api_key)
