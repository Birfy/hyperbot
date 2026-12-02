FROM python:3.12-slim-bookworm

RUN apt-get update \
    && apt-get install -y --no-install-recommends curl file jq poppler-utils ripgrep sqlite3 unzip zip \
    && rm -rf /var/lib/apt/lists/*
