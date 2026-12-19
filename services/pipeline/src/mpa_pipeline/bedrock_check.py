"""Can this Container call Claude on Bedrock? One tiny request per model.

``GET /bedrock/check?model=...`` on the pipeline server (workers/pipeline
bedrockdiag.ts, ``GET /v1/diag/bedrock`` outside production) sends each named
model a one-line prompt and reports whether it answered, with the error class
and message when it did not. It proves the whole path a real job takes: the
Roles Anywhere credentials, the IAM grant on the US inference profiles, the
account's model access (Anthropic's use-case form and the Marketplace
subscription) and its quotas. Each call costs a few hundred tokens at most.
"""

from __future__ import annotations

import time
from collections.abc import Callable, Iterable
from typing import TYPE_CHECKING, Any

if TYPE_CHECKING:
    from anthropic import AnthropicBedrock

PROMPT = "Reply with the single word OK."
# Opus 5.5 always thinks, so leave room for a little thinking before the word.
MAX_TOKENS = 256
MAX_MODELS = 6


class CheckError(ValueError):
    pass


def validate_models(models: Iterable[str]) -> list[str]:
    """Distinct US Anthropic inference profiles, in order; anything else is refused."""
    seen: list[str] = []
    for model in models:
        if not model.startswith("us.anthropic."):
            raise CheckError(
                f"{model!r} is not a US Anthropic inference profile (us.anthropic.*)"
            )
        if model not in seen:
            seen.append(model)
    if not seen:
        raise CheckError("name at least one model")
    if len(seen) > MAX_MODELS:
        raise CheckError(f"at most {MAX_MODELS} models")
    return seen


def check_model(client: AnthropicBedrock, model: str) -> dict[str, Any]:
    started = time.monotonic()
    try:
        message = client.messages.create(
            model=model,
            max_tokens=MAX_TOKENS,
            messages=[{"role": "user", "content": PROMPT}],
        )
    except Exception as error:  # noqa: BLE001 - reported to the caller
        return {
            "model": model,
            "ok": False,
            "error": type(error).__name__,
            "status": getattr(error, "status_code", None),
            "message": str(error)[:500],
            "ms": round((time.monotonic() - started) * 1000),
        }
    text = "".join(
        getattr(block, "text", "") for block in message.content if block.type == "text"
    )
    return {
        "model": model,
        "ok": True,
        "stop_reason": message.stop_reason,
        "reply": text.strip()[:40],
        "input_tokens": message.usage.input_tokens,
        "output_tokens": message.usage.output_tokens,
        "ms": round((time.monotonic() - started) * 1000),
    }


def check(
    models: Iterable[str],
    client_factory: Callable[[], AnthropicBedrock] | None = None,
) -> dict[str, Any]:
    """``{"ok": all answered, "models": [...]}`` for the named models."""
    names = validate_models(models)
    if client_factory is None:
        from mpa_pipeline.describe.describers import bedrock_client_from_env

        client_factory = bedrock_client_from_env
    client = client_factory()
    results = [check_model(client, name) for name in names]
    return {"ok": all(r["ok"] for r in results), "models": results}
