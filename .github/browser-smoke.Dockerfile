# Local reproduction of the browser job. Only dependencies enter this image.
ARG NODE_VERSION
ARG PYTHON_VERSION
FROM node:${NODE_VERSION}-bookworm-slim AS node
FROM python:${PYTHON_VERSION}-slim-bookworm AS python
FROM ubuntu:24.04
COPY --from=node /usr/local /usr/local
COPY --from=python /usr/local /usr/local
ENV DEBIAN_FRONTEND=noninteractive CI=true
RUN apt-get update && apt-get install -y --no-install-recommends ca-certificates make sudo tzdata

WORKDIR /work
COPY Makefile ./
COPY .github/browser-smoke.mk .github/
COPY frontend/package.json frontend/package-lock.json frontend/
RUN make -f .github/browser-smoke.mk ci-browser-runtime
COPY backend/pyproject.toml backend/uv.lock backend/.python-version backend/
COPY backend/app/__init__.py backend/app/
RUN make -f .github/browser-smoke.mk backend-install

# Chromium falls back to "download" for non-ASCII filenames in the C locale.
ENV LANG=C.UTF-8
