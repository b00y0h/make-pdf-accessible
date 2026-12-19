"""Who writes the alt text: a canned stub (local default) or Claude on Bedrock.

``ALT_TEXT_MODE`` picks one:

- ``stub`` (default): a fixed placeholder, no network and no cost. Locally and
  in CI the pipeline runs end to end without AWS.
- ``bedrock``: Claude through Amazon Bedrock (ADR-0011), model from
  ``BEDROCK_MODEL_ALT_TEXT`` (a US inference profile, e.g.
  ``us.anthropic.claude-opus-5-5``), region from ``BEDROCK_REGION`` or
  ``AWS_REGION``, credentials from ``BEDROCK_AWS_PROFILE``, else the Container's
  IAM Roles Anywhere settings (``mpa_pipeline.aws``), else the usual AWS chain. ``ALT_TEXT_GATEWAY_URL``
  sends the calls through Cloudflare AI Gateway (ADR-0013) with payload logging
  off; whether SigV4 survives the gateway is still an open spike, so leave it
  unset to call bedrock-runtime directly. ``BEDROCK_MODEL_ALT_TEXT_FALLBACK``
  names a model to retry on when the main one declines a request (the SDK's
  client-side refusal fallback; Bedrock has no server-side fallback).
- ``off``: the describe step is not run (the Worker skips it).
"""

from __future__ import annotations

import base64
import os
from dataclasses import dataclass
from importlib import resources
from typing import TYPE_CHECKING, Any, Protocol

from mpa_pipeline.describe.models import AltTextProposal, DescribeSource
from mpa_pipeline.engines.base import EngineError
from mpa_pipeline.usage import TokenUsage

if TYPE_CHECKING:
    from anthropic import AnthropicBedrock

PROMPT_VERSION = "alt_text.v1"
STUB_MODEL = "stub"
STUB_ALT = (
    "Placeholder alt text for figure {index} on page {page} (stub: no model was called)"
)
MAX_TOKENS = 8000


@dataclass(frozen=True)
class FigureContext:
    page_number: int
    index: int
    lang: str
    page_text: str


class Refused(Exception):
    """The model declined to describe the image."""


class Describer(Protocol):
    @property
    def mode(self) -> DescribeSource: ...

    @property
    def model(self) -> str: ...

    @property
    def prompt_version(self) -> str: ...

    def describe(
        self, png: bytes, context: FigureContext, usage: TokenUsage | None = None
    ) -> AltTextProposal: ...


def load_prompt(version: str = PROMPT_VERSION) -> str:
    return (
        resources.files("mpa_pipeline.describe")
        .joinpath("prompts", f"{version}.md")
        .read_text(encoding="utf-8")
    )


class StubDescriber:
    """Canned output with zero confidence, so a reviewer cannot miss it."""

    mode: DescribeSource = "stub"
    model = STUB_MODEL
    prompt_version = PROMPT_VERSION

    def describe(
        self, png: bytes, context: FigureContext, usage: TokenUsage | None = None
    ) -> AltTextProposal:
        return AltTextProposal(
            alt=STUB_ALT.format(index=context.index + 1, page=context.page_number),
            decorative=False,
            long_description=None,
            confidence=0.0,
        )


class BedrockDescriber:
    """Claude on Bedrock with structured output (one request per figure)."""

    mode: DescribeSource = "bedrock"

    def __init__(
        self,
        client: AnthropicBedrock,
        model: str,
        *,
        fallback: bool = False,
        prompt_version: str = PROMPT_VERSION,
        effort: str = "medium",
    ) -> None:
        if not model.startswith("us."):
            raise ValueError(
                f"BEDROCK_MODEL_ALT_TEXT must be a US inference profile, got {model!r}"
            )
        self.client = client
        self.model = model
        self.fallback = fallback
        self.prompt_version = prompt_version
        self.effort = effort
        self.system = load_prompt(prompt_version)

    def _request(self, png: bytes, context: FigureContext) -> dict[str, Any]:
        page_text = context.page_text.strip()[:4000] or "(no text on this page)"
        return {
            "model": self.model,
            "max_tokens": MAX_TOKENS,
            "system": self.system,
            "output_config": {"effort": self.effort},
            "messages": [
                {
                    "role": "user",
                    "content": [
                        {
                            "type": "image",
                            "source": {
                                "type": "base64",
                                "media_type": "image/png",
                                "data": base64.b64encode(png).decode(),
                            },
                        },
                        {
                            "type": "text",
                            "text": (
                                f"Document language: {context.lang}\n"
                                f"Page {context.page_number}, figure {context.index + 1}.\n"
                                "Text found on the page:\n"
                                f"<page_text>\n{page_text}\n</page_text>"
                            ),
                        },
                    ],
                }
            ],
        }

    def describe(
        self, png: bytes, context: FigureContext, usage: TokenUsage | None = None
    ) -> AltTextProposal:
        request = self._request(png, context)
        if self.fallback:
            from anthropic import BetaFallbackState

            # One state per figure: each figure is its own conversation.
            with BetaFallbackState():
                # The Bedrock client's beta namespace confuses mypy's self check.
                beta = self.client.beta.messages.parse(  # type: ignore[misc]
                    **request, output_format=AltTextProposal
                )
            stop, parsed = beta.stop_reason, beta.parsed_output
            if usage is not None:
                usage.add(beta.usage)
        else:
            message = self.client.messages.parse(
                **request, output_format=AltTextProposal
            )
            stop, parsed = message.stop_reason, message.parsed_output
            if usage is not None:
                usage.add(message.usage)
        if stop == "refusal":
            raise Refused("the model declined to describe this image")
        if parsed is None:
            raise RuntimeError(f"no structured output (stop_reason {stop})")
        return parsed.model_copy(
            update={"confidence": min(1.0, max(0.0, parsed.confidence))}
        )


def bedrock_client_from_env() -> AnthropicBedrock:
    try:
        from anthropic import AnthropicBedrock, BetaRefusalFallbackMiddleware
    except ImportError as exc:  # pragma: no cover - depends on the install
        raise EngineError(
            "DESCRIBER_UNAVAILABLE",
            "ALT_TEXT_MODE=bedrock needs the llm extra (pip install '.[llm]')",
        ) from exc
    from mpa_pipeline import aws

    region = os.environ.get("BEDROCK_REGION") or os.environ.get("AWS_REGION")
    # Locally a named profile (BEDROCK_AWS_PROFILE); on Cloudflare the Container's
    # Roles Anywhere credentials, which the default chain does not know about.
    profile = os.environ.get("BEDROCK_AWS_PROFILE") or aws.roles_anywhere_profile()
    gateway = os.environ.get("ALT_TEXT_GATEWAY_URL") or None
    fallback = os.environ.get("BEDROCK_MODEL_ALT_TEXT_FALLBACK") or None
    return AnthropicBedrock(
        aws_region=region or "us-east-1",
        aws_profile=profile,
        base_url=gateway,
        default_headers=({"cf-aig-collect-log-payload": "false"} if gateway else None),
        middleware=(
            [BetaRefusalFallbackMiddleware([{"model": fallback}])] if fallback else None
        ),
    )


def describer_from_env() -> Describer | None:
    """The describer ``ALT_TEXT_MODE`` asks for, or None when it is ``off``."""
    mode = os.environ.get("ALT_TEXT_MODE", "stub")
    if mode == "off":
        return None
    if mode == "stub":
        return StubDescriber()
    if mode == "bedrock":
        model = os.environ.get("BEDROCK_MODEL_ALT_TEXT", "us.anthropic.claude-opus-5-5")
        return BedrockDescriber(
            bedrock_client_from_env(),
            model,
            fallback=bool(os.environ.get("BEDROCK_MODEL_ALT_TEXT_FALLBACK")),
        )
    raise ValueError(f"ALT_TEXT_MODE must be off, stub or bedrock, got {mode!r}")
