"""Assemble the features that rule conditions read.

Inputs are an inventory item (the ``inventory_items`` columns, as a mapping),
what is known about the tenant (its domains, CMS file hosts, compliance date)
and, optionally, the classifier's document type. The item may also carry its
site's ``site_output_preference``. Anything not known is
``None`` (``null`` in a rule), never a guess: the rules decide what a missing
value means (Inventory Spec 3, 3B).
"""

from __future__ import annotations

import re
from collections.abc import Iterable, Mapping
from dataclasses import dataclass, field
from datetime import date, datetime
from typing import Any
from urllib.parse import unquote, urlsplit

from .classify import DocType

DEFAULT_COMPLIANCE_DATE = date(2027, 4, 26)

# Path or title words that mark records kept for reference: meeting minutes and
# agendas, superseded catalogs and handbooks, archives (PRD rule R-ARCH-01).
_ARCHIVE_WORDS = re.compile(
    r"(?<![a-z])(minutes|agendas?|archives?|archived|superseded|old[-_ ]catalogs?|"
    r"past[-_ ](catalogs?|handbooks?|bulletins?)|retired)(?![a-z])",
    re.IGNORECASE,
)
_YEAR = re.compile(r"(?<!\d)(19[89]\d|20\d\d)(?!\d)")

# Paths that serve people applying to or using a program: no exception applies
# to these whatever their age (PRD rule R-CUR-01).
_PROGRAM_WORDS = re.compile(
    r"(?<![a-z])(apply|application|applications|admissions?|financial[-_ ]?aid|aid|"
    r"scholarships?|housing|enroll|enrollment|registration|registrar|tuition)(?![a-z])",
    re.IGNORECASE,
)

# Document classes where layout carries meaning (ADR-0005, R-LAYOUT-01).
LAYOUT_TYPES = frozenset({"brochure", "poster", "flyer", "infographic", "newsletter"})


@dataclass(frozen=True)
class TenantContext:
    """What triage knows about the tenant beyond the item itself."""

    domains: frozenset[str] = frozenset()
    cms_hosts: frozenset[str] = frozenset()
    compliance_date: date = DEFAULT_COMPLIANCE_DATE
    today: date = field(default_factory=date.today)

    @classmethod
    def build(
        cls,
        domains: Iterable[str] = (),
        cms_hosts: Iterable[str] = (),
        compliance_date: date | None = None,
        today: date | None = None,
    ) -> TenantContext:
        return cls(
            domains=frozenset(_host(d) for d in domains if d),
            cms_hosts=frozenset(_host(h) for h in cms_hosts if h),
            compliance_date=compliance_date or DEFAULT_COMPLIANCE_DATE,
            today=today or date.today(),
        )


def _host(value: str) -> str:
    """A bare lower-case host from a host or a URL."""
    value = value.strip().lower()
    if "://" in value:
        value = urlsplit(value).hostname or ""
    return value.removeprefix("www.").rstrip(".")


def _under(host: str, domains: frozenset[str]) -> bool:
    return any(host == d or host.endswith("." + d) for d in domains)


def _as_date(value: Any) -> date | None:
    if isinstance(value, datetime):
        return value.date()
    if isinstance(value, date):
        return value
    if isinstance(value, str) and value:
        try:
            return datetime.fromisoformat(value.replace("Z", "+00:00")).date()
        except ValueError:
            return None
    return None


def _past_year(text: str, today: date) -> bool:
    return any(int(y) < today.year - 1 for y in _YEAR.findall(text))


def build_features(
    item: Mapping[str, Any],
    tenant: TenantContext,
    *,
    doc_type: DocType | None = None,
    linked_from: Iterable[str] = (),
) -> dict[str, Any]:
    """The feature mapping for one item; every value is JSON-serialisable."""
    url = str(item.get("url") or "")
    parts = urlsplit(url)
    host = _host(parts.hostname or "")
    path = unquote(parts.path or "")
    title = str(item.get("title") or "")
    flags = [str(f) for f in (item.get("source_flags") or [])]
    linked = [str(u) for u in linked_from]

    if tenant.domains:
        # The institution's own file hosts count as its own: its CMS, and the
        # SharePoint, Box or CDN hosts the crawler fetched as owned (flag
        # owned_host) or the site lists in crawl_config.owned_hosts.
        cms_hosted = _under(host, tenant.cms_hosts) or bool(
            {"wordpress", "drupal", "owned_host"} & set(flags)
        )
        third_party: bool | None = not (_under(host, tenant.domains) or cms_hosted)
    else:
        third_party = None  # no domains known: cannot tell

    last_modified = _as_date(item.get("last_modified"))
    pre_existing = (
        None if last_modified is None else last_modified < tenant.compliance_date
    )
    label_text = f"{path} {title}"
    archive_pattern = bool(_ARCHIVE_WORDS.search(label_text)) or _past_year(
        label_text, tenant.today
    )
    program_path = bool(_PROGRAM_WORDS.search(path)) or any(
        _PROGRAM_WORDS.search(unquote(urlsplit(u).path or "")) for u in linked
    )

    doc_type_value = doc_type if doc_type is not None else item.get("document_class")
    if doc_type_value in (None, "", "unknown"):
        doc_type_value = None

    return {
        "url": url,
        "host": host,
        "path": path,
        "title": title or None,
        "source_flags": flags,
        "page_count": item.get("page_count"),
        "byte_size": item.get("byte_size"),
        "has_text_layer": item.get("has_text_layer"),
        "is_tagged": item.get("is_tagged"),
        "is_form": item.get("is_form"),
        "is_encrypted": item.get("is_encrypted"),
        "claims_pdfua": item.get("claims_pdfua"),
        "in_media_library": item.get("in_media_library"),
        "views_90d": item.get("views_90d"),
        "inbound_page_count": item.get("inbound_page_count"),
        "external_issue_count": item.get("external_issue_count"),
        "removed": item.get("removed_at") is not None,
        "last_modified": last_modified.isoformat() if last_modified else None,
        "compliance_date": tenant.compliance_date.isoformat(),
        "pre_existing": pre_existing,
        "is_third_party": third_party,
        "archive_pattern": archive_pattern,
        "program_path": program_path,
        "doc_type": doc_type_value,
        "layout_heavy": (
            None if doc_type_value is None else doc_type_value in LAYOUT_TYPES
        ),
        # The item's site's sites.output_preference (rules, convert_html or
        # remediate_pdf); null when the item was read without it.
        "site_output_preference": item.get("site_output_preference"),
    }
