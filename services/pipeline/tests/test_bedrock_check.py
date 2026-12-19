"""The Bedrock reachability check behind GET /v1/diag/bedrock."""

from __future__ import annotations

from types import SimpleNamespace
from typing import Any

import pytest

from mpa_pipeline import bedrock_check


class FakeMessages:
    def __init__(self, fail: set[str]) -> None:
        self.fail = fail
        self.calls: list[dict[str, Any]] = []

    def create(self, **request: Any) -> Any:
        self.calls.append(request)
        if request["model"] in self.fail:
            error = PermissionError("You don't have access to the model")
            error.status_code = 403  # type: ignore[attr-defined]
            raise error
        return SimpleNamespace(
            content=[SimpleNamespace(type="text", text="OK")],
            stop_reason="end_turn",
            usage=SimpleNamespace(input_tokens=12, output_tokens=3),
        )


def fake_client(fail: set[str] | None = None) -> Any:
    return SimpleNamespace(messages=FakeMessages(fail or set()))


def test_every_model_answers() -> None:
    client = fake_client()
    result = bedrock_check.check(
        ["us.anthropic.claude-haiku-5-5", "us.anthropic.claude-haiku-5-5"],
        lambda: client,
    )
    assert result["ok"] is True
    assert [m["model"] for m in result["models"]] == ["us.anthropic.claude-haiku-5-5"]
    assert result["models"][0]["reply"] == "OK"
    assert client.messages.calls[0]["max_tokens"] == bedrock_check.MAX_TOKENS


def test_a_refused_model_is_reported_not_raised() -> None:
    result = bedrock_check.check(
        ["us.anthropic.claude-opus-5-5", "us.anthropic.claude-sonnet-5-5"],
        lambda: fake_client({"us.anthropic.claude-opus-5-5"}),
    )
    assert result["ok"] is False
    opus, sonnet = result["models"]
    assert (opus["ok"], opus["status"], opus["error"]) == (
        False,
        403,
        "PermissionError",
    )
    assert sonnet["ok"] is True


@pytest.mark.parametrize(
    "models",
    [[], ["anthropic.claude-opus-5-5"], ["global.anthropic.claude-opus-5-5"]],
)
def test_only_us_anthropic_profiles(models: list[str]) -> None:
    with pytest.raises(bedrock_check.CheckError):
        bedrock_check.check(models, fake_client)
