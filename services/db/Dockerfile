# One-shot migration and seed image for local development (docker compose
# service `db-setup`). Build from services/db.
FROM python:3.13-slim

WORKDIR /app
COPY pyproject.toml README.md alembic.ini ./
COPY src/ src/
RUN pip install --no-cache-dir .

CMD ["mpa-db", "setup"]
