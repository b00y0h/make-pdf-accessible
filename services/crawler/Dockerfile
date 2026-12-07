# The `crawler` Container (Inventory Spec 2, ADR-0013): one batch of a crawl per request
# from the `crawl` Workflow, state in Postgres, then triage of the site's items. Build from
# services/ so the db and triage packages are in the context:
#   docker build -f services/crawler/Dockerfile services
# Cloudflare Containers run linux/amd64.
FROM python:3.11-slim

ENV PYTHONDONTWRITEBYTECODE=1 \
    PYTHONUNBUFFERED=1 \
    PIP_NO_CACHE_DIR=1 \
    PIP_DISABLE_PIP_VERSION_CHECK=1

RUN useradd --create-home --uid 10001 crawler
WORKDIR /app

# Postgres layer (services/db): engine and per-transaction tenant context
COPY db/ /tmp/mpa-db/
RUN pip install /tmp/mpa-db && rm -rf /tmp/mpa-db

# Triage rules (services/triage), run on a site's items after its crawl completes
COPY triage/ /tmp/mpa-triage/
RUN pip install "/tmp/mpa-triage[db]" && rm -rf /tmp/mpa-triage

COPY crawler/pyproject.toml crawler/README.md ./
COPY crawler/src ./src
RUN pip install .

USER crawler
EXPOSE 8081
HEALTHCHECK --interval=30s --timeout=3s CMD python -c "import urllib.request; urllib.request.urlopen('http://127.0.0.1:8081/healthz')"
CMD ["python", "-m", "mpa_crawler.server", "--port", "8081"]
