"""The contract every remediation engine implements (ADR-0003).

Adapters are pure: bytes and models in, bytes and models out. They never touch
S3, DynamoDB or the network; the task entrypoints that call them own all I/O.
"""

from __future__ import annotations

from collections.abc import Sequence
from typing import Protocol, runtime_checkable

from mpa_pipeline.models import (
    DocMeta,
    EngineCapabilities,
    PageText,
    TaggedPage,
    TagOptions,
)


class EngineError(Exception):
    """A failure with a machine-readable code that the pipeline records."""

    def __init__(self, error_code: str, message: str) -> None:
        super().__init__(f"{error_code}: {message}")
        self.error_code = error_code
        self.message = message


@runtime_checkable
class EngineAdapter(Protocol):
    """Tag single pages, merge them into one document, and declare capabilities.

    Rules every adapter follows (checked by the contract tests):
    - ``tag_page`` takes exactly one page; anything else raises
      ``EngineError("INVALID_INPUT")``.
    - ``merge`` accepts pages in any order, sorts them by ``page_number`` and
      rejects gaps or duplicates with ``EngineError("INVALID_INPUT")``.
    - Neither method mutates its inputs.
    """

    @property
    def name(self) -> str: ...

    @property
    def version(self) -> str: ...

    def tag_page(
        self, page_pdf: bytes, page_text: PageText | None, options: TagOptions
    ) -> TaggedPage: ...

    def merge(self, pages: Sequence[TaggedPage], doc_meta: DocMeta) -> bytes: ...

    def capabilities(self) -> EngineCapabilities: ...
