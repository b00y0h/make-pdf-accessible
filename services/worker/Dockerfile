# Build context: ./services (so the Postgres layer in services/db can be installed)
FROM python:3.11-slim

WORKDIR /app

# Install system dependencies
RUN apt-get update && apt-get install -y \
    build-essential \
    && rm -rf /var/lib/apt/lists/*

# Copy requirements and install Python dependencies
COPY worker/requirements.txt /tmp/requirements.txt
RUN pip install --no-cache-dir -r /tmp/requirements.txt

# Postgres layer shared with the API: tenant transactions under RLS (services/db)
COPY db/ /tmp/mpa-db/
RUN pip install --no-cache-dir /tmp/mpa-db && rm -rf /tmp/mpa-db

# Copy application code and the shared repositories
COPY worker/ /app/
COPY shared/ /app/services/shared/

ENV PYTHONPATH=/app

# Run the worker
CMD ["celery", "-A", "worker", "worker", "--loglevel=info"]
