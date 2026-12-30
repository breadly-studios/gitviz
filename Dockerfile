# syntax=docker/dockerfile:1
#
# One Dockerfile with two targets, used by docker-compose.yml:
#   web      serves the viewer and the generated JSON (python -m gitviz.serve)
#   extract  mirrors the repositories and writes the JSON (python -m gitviz.runner)
# Both share the builder stage, the base image pin, git and the non-root user. web needs
# git for repositories that are opened by URL.

ARG PYTHON_IMAGE=python:3.12.16-slim-trixie@sha256:df5f432ededef71dda688441d1e57f631b2427541ac6cce5cf65da41745d3f76
ARG UV_IMAGE=ghcr.io/astral-sh/uv:0.14.0@sha256:63f073253f2826c7776cfd6072c08003422c4ada0ed87c7edc734ad2358f2c7f

FROM ${UV_IMAGE} AS uv

# --- build: install the package (stdlib only, no dev tools) into /app/.venv ---------
FROM ${PYTHON_IMAGE} AS builder
COPY --from=uv /uv /usr/local/bin/uv
ENV UV_COMPILE_BYTECODE=1 \
    UV_LINK_MODE=copy \
    UV_PYTHON_DOWNLOADS=never \
    UV_PYTHON=/usr/local/bin/python3 \
    UV_PROJECT_ENVIRONMENT=/app/.venv
WORKDIR /src
COPY pyproject.toml uv.lock README.md LICENSE NOTICE .python-version ./
COPY src ./src
RUN uv sync --frozen --no-dev --no-editable

# --- shared runtime base ---------------------------------------------------------
FROM ${PYTHON_IMAGE} AS base
ARG APP_UID=10001
RUN groupadd --system --gid "${APP_UID}" gitviz \
    && useradd --system --uid "${APP_UID}" --gid gitviz --no-create-home \
       --home-dir /nonexistent --shell /usr/sbin/nologin gitviz
RUN apt-get update \
    && apt-get install -y --no-install-recommends git ca-certificates \
    && rm -rf /var/lib/apt/lists/*
# Nothing is installed at run time, so pip is only something more to keep up to date.
RUN python -m pip uninstall --yes --root-user-action=ignore pip \
    && rm -rf /usr/local/lib/python3.*/ensurepip
ENV PATH=/app/.venv/bin:$PATH \
    PYTHONUNBUFFERED=1 \
    PYTHONDONTWRITEBYTECODE=1
COPY --from=builder /app/.venv /app/.venv
WORKDIR /app

# --- extract ---------------------------------------------------------------------
FROM base AS extract
RUN mkdir /data && chown gitviz:gitviz /data
ENV GITVIZ_DATA_DIR=/data
USER 10001:10001
HEALTHCHECK --interval=60s --timeout=10s --start-period=60s --retries=3 \
    CMD ["python", "-m", "gitviz.runner", "--healthcheck"]
CMD ["python", "-m", "gitviz.runner"]

# --- web -------------------------------------------------------------------------
FROM base AS web
COPY web/ /app/web/
RUN mkdir /fetched && chown gitviz:gitviz /fetched
# The container's address is reached only through the port that Docker publishes.
ENV GITVIZ_HOST=0.0.0.0 \
    GITVIZ_WEB_ROOT=/app/web \
    GITVIZ_FETCH_DIR=/fetched
USER 10001:10001
EXPOSE 8080
HEALTHCHECK --interval=30s --timeout=6s --start-period=5s --retries=3 \
    CMD ["python", "-m", "gitviz.serve", "--healthcheck"]
CMD ["python", "-m", "gitviz.serve"]
