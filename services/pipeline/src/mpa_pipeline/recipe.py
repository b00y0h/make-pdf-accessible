"""The recipe fingerprint (ADR-0001).

``recipe`` identifies everything that changes a job's output. It is the
``artifact_index`` sort key, ``jobs.cache_key``'s last part, a component of the
artifact and evidence prefixes, and is recorded in ``evidence.json``. Changing
any input produces a new recipe, so a cached artifact is never served for a
different profile, engine, validator, model, prompt, HTML builder or OCR engine.
"""

from __future__ import annotations

import hashlib
import json

from pydantic import Field, model_validator

from mpa_pipeline.models import Model, Profile


class RecipeInputs(Model):
    profile: Profile
    engine_name: str | None
    engine_version: str | None
    validator_name: str = Field(min_length=1)
    validator_version: str = Field(min_length=1)
    model_alt_text: str = Field(min_length=1)
    model_semantic_qa: str = Field(min_length=1)
    model_classify: str = Field(min_length=1)
    prompt_versions: dict[str, str]
    guardrail_version: str | None = None
    html_builder_version: str | None = None
    # OCR engine and version, e.g. "ocrmypdf-17.15.1+tesseract-5.3.4"; None when
    # OCR is off. Left out of the canonical JSON when None, so recipes from before
    # OCR existed keep their values.
    ocr_engine: str | None = None

    @model_validator(mode="after")
    def _profile_rules(self) -> RecipeInputs:
        html = self.profile is Profile.HTML_FIRST
        if html:
            if self.html_builder_version is None:
                raise ValueError("html_first requires html_builder_version")
            if self.engine_name is not None or self.engine_version is not None:
                raise ValueError("html_first has no tagging engine")
        else:
            if self.html_builder_version is not None:
                raise ValueError("html_builder_version is only for html_first")
            if not self.engine_name or not self.engine_version:
                raise ValueError("PDF profiles require engine_name and engine_version")
        return self


def canonical_json(inputs: RecipeInputs) -> str:
    """Sorted keys, no insignificant whitespace, non-ASCII kept as UTF-8."""
    data = inputs.model_dump(mode="json")
    if data.get("ocr_engine") is None:
        data.pop("ocr_engine", None)
    return json.dumps(
        data,
        sort_keys=True,
        separators=(",", ":"),
        ensure_ascii=False,
    )


def compute_recipe(inputs: RecipeInputs) -> str:
    """Lowercase hex SHA-256 of the canonical JSON of the inputs."""
    return hashlib.sha256(canonical_json(inputs).encode("utf-8")).hexdigest()
