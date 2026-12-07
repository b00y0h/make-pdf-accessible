"""Models for the describe step (Pipeline Spec 6): figure alt text."""

from __future__ import annotations

from typing import Literal

from pydantic import BaseModel, Field

from mpa_pipeline.models import Model


class AltTextProposal(BaseModel):
    """What a describer returns for one figure; also the model's output schema."""

    alt: str = Field(
        description="Alt text: one or two sentences, in the document's language. "
        "Empty only when decorative is true."
    )
    decorative: bool = Field(
        description="True when the image adds no information (a border, a flourish, "
        "a background); screen readers then skip it."
    )
    long_description: str | None = Field(
        default=None,
        description="A fuller description for charts, diagrams and tables shown as "
        "images: the data and trends a sighted reader would take away. Null otherwise.",
    )
    confidence: float = Field(
        description="0 to 1: how sure you are that the alt text is accurate and "
        "complete for this document's reader."
    )


DescribeStatus = Literal["described", "refused", "kept", "skipped"]
DescribeSource = Literal["stub", "bedrock", "document"]
CropKind = Literal["bbox", "image", "page"]


class FigureDescription(Model):
    """The outcome for one /Figure element of a page."""

    element_ref: str
    page_number: int = Field(ge=1)
    index: int = Field(ge=0)
    status: DescribeStatus
    alt: str | None = None
    decorative: bool = False
    long_description: str | None = None
    confidence: float | None = Field(default=None, ge=0, le=1)
    # Machine-written alt text always needs a person's approval before it reaches
    # a customer's document as final (legal review register L10).
    needs_review: bool
    source: DescribeSource
    model: str | None = None
    prompt_version: str | None = None
    crop: CropKind | None = None
    note: str | None = None
