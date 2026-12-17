"""Run semantic QA over one merged file: sample, then judge."""

from __future__ import annotations

import io

import pikepdf

from mpa_pipeline.models import QAElement
from mpa_pipeline.qa.judges import Judge
from mpa_pipeline.qa.sample import sample_pdf
from mpa_pipeline.usage import TokenUsage


def run_qa(
    merged_pdf: bytes,
    *,
    lang: str,
    judge: Judge,
    usage: TokenUsage | None = None,
) -> list[QAElement]:
    with pikepdf.open(io.BytesIO(merged_pdf)) as pdf:
        samples = sample_pdf(pdf, merged_pdf)
    return judge.judge(samples, lang, usage)
