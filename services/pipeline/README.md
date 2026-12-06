# mpa-pipeline

The core of the remediation pipeline (`docs/REMEDIATION-PIPELINE-SPECS.md`, Spec 2). Every pipeline step imports it as `mpa_pipeline`.

| Module                 | What it holds                                                                                                                                               |
| ---------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `mpa_pipeline.models`  | Frozen Pydantic v2 models: `JobStatus`, `Profile`, `PageText`, `TagOptions`, `TaggedPage`, `DocMeta`, `EngineCapabilities`, `QAElement`, `EvidenceManifest` |
| `mpa_pipeline.engines` | The `EngineAdapter` protocol, `EngineError`, the engine registry and `FakeEngine`                                                                           |
| `mpa_pipeline.recipe`  | The recipe fingerprint that keys the artifact cache (ADR-0001)                                                                                              |
| `mpa_pipeline.storage` | The `{tenant_id}/{kind}/...` S3 key layout (ADR-0008)                                                                                                       |

## The adapter contract

An engine tags one page at a time (`tag_page`), merges tagged pages into a document (`merge`), and declares what it supports (`capabilities`). Adapters are pure: bytes and models in, bytes and models out, with no S3, database or network access. `merge` sorts pages by number, rejects duplicates and accepts gaps, so a partial job can still merge the pages that succeeded. Failures raise `EngineError` with a machine-readable `error_code` (`INVALID_INPUT`, `ENCRYPTED_PDF`, `ENGINE_NOT_CONFIGURED`).

`FakeEngine` needs no licence. It produces a structurally valid tagged PDF (marked, with a structure tree, `/Lang`, title and `pdfuaid:part`), but it does not tag page content, so a PDF/UA validator still fails its output. It reports its own name and version, so the recipe never confuses its output with a real engine's.

A new engine joins the contract tests (`tests/test_engine_contract.py`) by registering in `mpa_pipeline/engines/registry.py`.

## Develop

Python 3.11 or later.

```bash
make test-pipeline        # installs the package into venv/ and runs pytest
make typecheck-pipeline   # mypy --strict
```

Or directly:

```bash
cd services/pipeline
pip install -e ".[dev]"
ruff check . && black --check . && mypy && pytest
```

`tests/fixtures/generate.py` writes the committed fixtures (`born-digital-40p.pdf`, `scanned-3p.pdf`); `tests/test_fixtures.py` checks that they still match it.
