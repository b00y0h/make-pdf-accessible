"""A deploy restarts the services in the middle of a job and of a crawl; neither notices.

Cloudflare replaces a Container during a rollout with SIGTERM (then SIGKILL 15 minutes
later). This test does the same to the local pipeline (:8080) and crawler (:8081)
services while work is running, then starts each again exactly as it was started, and
checks that:

- the job completes with every page done on its first attempt: running requests finish
  (the servers drain), and the Worker waits out the restart instead of spending a step
  retry (workers/pipeline/src/restarts.ts);
- the crawl completes without fetching any URL twice: the batch that was running
  finishes, and nothing starts over.

It reads the running servers' command line, environment, working directory and log file
from /proc, so it runs on Linux only (CI); elsewhere it is skipped.

    make local          # terminal 1
    make local-e2e      # terminal 2
"""

from __future__ import annotations

import os
import signal
import subprocess
import sys
import time
from collections import Counter
from collections.abc import Iterator
from pathlib import Path
from urllib.parse import urlsplit

import pytest

sys.path.insert(0, str(Path(__file__).resolve().parent))
from test_crawl_local import _json as crawl_json  # noqa: E402
from test_crawl_local import _new_site, _wait  # noqa: E402
from test_crawl_local import site as _site_fixture  # noqa: E402,F401
from test_remediate_local import (  # noqa: E402
    API,
    FIXTURES,
    _json,
    submit,
    unique,
    wait_for,
)

PROC = Path("/proc")
pytestmark = [
    pytest.mark.skipif(
        not API, reason="set MPA_LOCAL_API (make local-e2e) to run against `make local`"
    ),
    pytest.mark.skipif(not PROC.is_dir(), reason="needs /proc (Linux)"),
]


def _server_pid(module: str, port: int) -> int:
    """The pid of `python -m <module> ... --port <port>`."""
    for entry in PROC.iterdir():
        if not entry.name.isdigit():
            continue
        try:
            argv = (entry / "cmdline").read_bytes().split(b"\0")
        except OSError:
            continue
        args = [a.decode(errors="replace") for a in argv if a]
        if module in args and str(port) in args:
            return int(entry.name)
    raise AssertionError(f"no {module} process on port {port}")


def _restart(module: str, port: int) -> None:
    """SIGTERM the server, wait for it to drain and exit, start it again the same way."""
    pid = _server_pid(module, port)
    proc = PROC / str(pid)
    argv = [a.decode() for a in (proc / "cmdline").read_bytes().split(b"\0") if a]
    env = dict(
        item.decode().split("=", 1)
        for item in (proc / "environ").read_bytes().split(b"\0")
        if b"=" in item
    )
    cwd = os.readlink(proc / "cwd")
    log = os.readlink(proc / "fd" / "1")

    os.kill(pid, signal.SIGTERM)
    deadline = time.monotonic() + 120
    while (proc / "cmdline").exists() and time.monotonic() < deadline:
        state = (proc / "stat").read_text().split(") ", 1)[-1][:1]
        if state == "Z":  # exited; its parent (the shell that started it) is gone
            break
        time.sleep(0.1)
    assert not (proc / "cmdline").exists() or state == "Z", f"{module} did not exit"

    out = open(log, "ab") if log.startswith("/") and os.path.exists(log) else None
    subprocess.Popen(
        argv,
        env=env,
        cwd=cwd,
        stdout=out or subprocess.DEVNULL,
        stderr=subprocess.STDOUT,
        start_new_session=True,
    )


def _port(url: str) -> int:
    return urlsplit(url).port or 80


PIPELINE_PORT = _port(os.environ.get("MPA_LOCAL_PIPELINE", "http://127.0.0.1:8080"))
CRAWLER_PORT = int(os.environ.get("MPA_LOCAL_CRAWLER_PORT", "8081"))


def test_a_job_survives_a_pipeline_restart() -> None:
    status, job = submit(
        unique((FIXTURES / "born-digital-40p.pdf").read_bytes()), tier="free"
    )
    assert status == 202, job
    deadline = time.monotonic() + 120
    while time.monotonic() < deadline:
        _, seen = _json("GET", f"{API}/v1/jobs/{job['id']}")
        if seen["pages"]["succeeded"] >= 3:
            break
        time.sleep(0.2)
    assert seen["pages"]["succeeded"] < 40, "the job finished before the restart"

    _restart("mpa_pipeline.tasks.server", PIPELINE_PORT)

    done = wait_for(job["id"], timeout=300)
    assert done["status"] == "completed", done
    _, pages = _json("GET", f"{API}/v1/jobs/{job['id']}/pages")
    attempts = {p["page_number"]: p["attempts"] for p in pages["pages"]}
    assert len(attempts) == 40
    # Every page on its first attempt: the restart cost no step retry.
    assert set(attempts.values()) == {1}, attempts


@pytest.fixture
def slow_site(site: object) -> Iterator[object]:
    site.delay = 0.05  # type: ignore[attr-defined]
    try:
        yield site
    finally:
        site.delay = 0.0  # type: ignore[attr-defined]


site = _site_fixture


def test_a_crawl_survives_a_crawler_restart(slow_site: object) -> None:
    base = slow_site.base  # type: ignore[attr-defined]
    requests = slow_site.requests  # type: ignore[attr-defined]
    requests.clear()
    site_id = _new_site(base)
    status, body = crawl_json("POST", f"{API}/v1/sites/{site_id}/crawls")
    assert status == 202, body
    crawl_id = body["crawl"]["id"]

    deadline = time.monotonic() + 120
    while len(requests) < 20 and time.monotonic() < deadline:
        time.sleep(0.1)
    assert len(requests) < 200, "the crawl was nearly done before the restart"
    # The batch running now finishes before the crawler exits (a batch is up to 500
    # fetches or 4 minutes), and the next calls wait for the new crawler.
    _restart("mpa_crawler.server", CRAWLER_PORT)

    crawl = _wait(crawl_id)
    assert crawl["status"] == "completed", crawl
    assert crawl["pdfs_new"] == 50

    # Nothing fetched twice: the crawl went on where it was, it did not start over.
    fetched = Counter(
        path for path, _ in requests if path not in ("/robots.txt", "/sitemap.xml")
    )
    again = {path: n for path, n in fetched.items() if n > 1}
    assert again == {}, again
