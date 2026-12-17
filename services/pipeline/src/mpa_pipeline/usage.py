"""Model token counts for the usage meters (Enterprise Spec 4): one per request route."""

from __future__ import annotations

from dataclasses import dataclass


@dataclass
class TokenUsage:
    input_tokens: int = 0
    output_tokens: int = 0

    def add(self, usage: object) -> None:
        """Add an Anthropic ``usage`` object (cache reads and writes count as input)."""
        for name in (
            "input_tokens",
            "cache_creation_input_tokens",
            "cache_read_input_tokens",
        ):
            self.input_tokens += int(getattr(usage, name, 0) or 0)
        self.output_tokens += int(getattr(usage, "output_tokens", 0) or 0)

    def as_dict(self) -> dict[str, int]:
        return {
            "input_tokens": self.input_tokens,
            "output_tokens": self.output_tokens,
        }
