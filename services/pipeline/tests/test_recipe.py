"""The recipe fingerprint: golden values, sensitivity and profile rules."""

from __future__ import annotations

from typing import Any

import pytest
from pydantic import ValidationError

from mpa_pipeline.recipe import RecipeInputs, canonical_json, compute_recipe

BASE: dict[str, Any] = {
    "profile": "pdf_ua1_standard",
    "engine_name": "pdfix",
    "engine_version": "8.4.0",
    "validator_name": "veraPDF",
    "validator_version": "1.28.1",
    "model_alt_text": "us.anthropic.claude-opus-5-5",
    "model_semantic_qa": "us.anthropic.claude-opus-5-5",
    "model_classify": "us.anthropic.claude-haiku-5-5",
    "prompt_versions": {"alt_text": "alt_text.v1", "qa": "qa.v1"},
    "guardrail_version": "1",
}
HTML: dict[str, Any] = {
    **BASE,
    "profile": "html_first",
    "engine_name": None,
    "engine_version": None,
    "validator_name": "axe-core+nu",
    "validator_version": "4.11.0+26.1.1",
    "html_builder_version": "1.0.0",
}
UA2: dict[str, Any] = {**BASE, "profile": "pdf_ua2_math", "guardrail_version": None}

# Golden values: changing the canonical form or hash breaks every cache key, so
# these must only change together with a deliberate, documented migration.
GOLDEN = {
    "pdf_ua1": (
        BASE,
        "a2d0fc0b7cebf137c166d257c055c2c36d93fa1cc80f305b9abc027a14642601",
    ),
    "html_first": (
        HTML,
        "4ce868de3345b0dd25e6047b5b9c45eb7f0e2e89786f1f1b9c5ba68732dff878",
    ),
    "pdf_ua2": (
        UA2,
        "4bf852a08f45c8dfe727a06967baf98a79938ac09b1a2d5db913a6f0256d8396",
    ),
}

OCR_GOLDEN = "6e19ea68b963c97d1c2ea6a16cf5aa43a78018459ef931aabf2d585ec03991b9"


@pytest.mark.parametrize("name", sorted(GOLDEN))
def test_golden_values(name: str) -> None:
    fields, expected = GOLDEN[name]
    assert compute_recipe(RecipeInputs.model_validate(fields)) == expected


def test_recipe_is_lowercase_hex_sha256() -> None:
    value = compute_recipe(RecipeInputs.model_validate(BASE))
    assert len(value) == 64
    assert value == value.lower()
    int(value, 16)


def test_key_order_does_not_matter() -> None:
    reordered = dict(reversed(list(BASE.items())))
    reordered["prompt_versions"] = {"qa": "qa.v1", "alt_text": "alt_text.v1"}
    assert compute_recipe(RecipeInputs.model_validate(reordered)) == compute_recipe(
        RecipeInputs.model_validate(BASE)
    )


@pytest.mark.parametrize(
    ("field", "value"),
    [
        ("profile", "forms"),
        ("engine_name", "adobe_autotag"),
        ("engine_version", "8.4.1"),
        ("validator_name", "other"),
        ("validator_version", "1.28.2"),
        ("model_alt_text", "us.anthropic.claude-sonnet-5-5"),
        ("model_semantic_qa", "us.anthropic.claude-sonnet-5-5"),
        ("model_classify", "us.anthropic.claude-sonnet-5-5"),
        ("prompt_versions", {"alt_text": "alt_text.v2", "qa": "qa.v1"}),
        ("guardrail_version", "2"),
        ("ocr_engine", "ocrmypdf-17.15.1+tesseract-5.3.4"),
    ],
)
def test_every_field_changes_the_recipe(field: str, value: Any) -> None:
    changed = {**BASE, field: value}
    assert compute_recipe(RecipeInputs.model_validate(changed)) != compute_recipe(
        RecipeInputs.model_validate(BASE)
    )


def test_html_builder_version_changes_html_recipe() -> None:
    changed = {**HTML, "html_builder_version": "1.0.1"}
    assert compute_recipe(RecipeInputs.model_validate(changed)) != compute_recipe(
        RecipeInputs.model_validate(HTML)
    )


@pytest.mark.parametrize(
    "fields",
    [
        {**BASE, "html_builder_version": "1.0.0"},
        {**HTML, "html_builder_version": None},
        {**HTML, "engine_name": "pdfix"},
        {**BASE, "engine_name": None},
        {**BASE, "engine_version": ""},
    ],
)
def test_profile_rules(fields: dict[str, Any]) -> None:
    with pytest.raises(ValidationError):
        RecipeInputs.model_validate(fields)


def test_canonical_json_is_compact_and_sorted() -> None:
    text = canonical_json(RecipeInputs.model_validate(BASE))
    assert ", " not in text and ": " not in text
    assert text.startswith('{"engine_name":')


def test_canonical_json_literal() -> None:
    # Hand-checked: `printf '%s' "$EXPECTED" | sha256sum` gives the pdf_ua1 golden.
    expected = (
        '{"engine_name":"pdfix","engine_version":"8.4.0","guardrail_version":"1",'
        '"html_builder_version":null,"model_alt_text":"us.anthropic.claude-opus-5-5",'
        '"model_classify":"us.anthropic.claude-haiku-5-5",'
        '"model_semantic_qa":"us.anthropic.claude-opus-5-5",'
        '"profile":"pdf_ua1_standard",'
        '"prompt_versions":{"alt_text":"alt_text.v1","qa":"qa.v1"},'
        '"validator_name":"veraPDF","validator_version":"1.28.1"}'
    )
    assert canonical_json(RecipeInputs.model_validate(BASE)) == expected


def test_ocr_engine_none_keeps_the_old_recipe() -> None:
    # Recipes computed before OCR existed must not change.
    text = canonical_json(RecipeInputs.model_validate({**BASE, "ocr_engine": None}))
    assert "ocr_engine" not in text
    assert compute_recipe(RecipeInputs.model_validate(BASE)) == GOLDEN["pdf_ua1"][1]


def test_ocr_engine_golden() -> None:
    # Also asserted by workers/pipeline/test/recipe.test.ts.
    fields = {**BASE, "ocr_engine": "ocrmypdf-17.15.1+tesseract-5.3.4"}
    assert compute_recipe(RecipeInputs.model_validate(fields)) == OCR_GOLDEN
