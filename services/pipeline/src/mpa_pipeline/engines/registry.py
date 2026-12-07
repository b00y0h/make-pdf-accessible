"""Look up an engine adapter by name."""

from __future__ import annotations

from collections.abc import Callable

from mpa_pipeline.engines.base import EngineAdapter, EngineError
from mpa_pipeline.engines.fake import FakeEngine
from mpa_pipeline.engines.inhouse import InhouseEngine

_ENGINES: dict[str, Callable[[], EngineAdapter]] = {
    FakeEngine.NAME: FakeEngine,
    InhouseEngine.NAME: InhouseEngine,
}


def available_engines() -> tuple[str, ...]:
    """Names of the engines this build can construct, sorted."""
    return tuple(sorted(_ENGINES))


def get_engine(name: str) -> EngineAdapter:
    """Return a new adapter, or raise ``ENGINE_NOT_CONFIGURED`` for an unknown name."""
    try:
        factory = _ENGINES[name]
    except KeyError:
        raise EngineError(
            "ENGINE_NOT_CONFIGURED", f"no engine named {name!r} is available"
        ) from None
    return factory()
