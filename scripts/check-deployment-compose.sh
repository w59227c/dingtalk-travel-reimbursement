#!/bin/sh
set -eu

validation_dir=$(mktemp -d)
trap 'rm -rf "$validation_dir"' EXIT
cp docs/deployment/compose.yaml docs/deployment/compose.dev.yaml \
    docs/deployment/compose.low-memory.yaml "$validation_dir/"
cp .env.production.16c32g.example "$validation_dir/.env"
cd "$validation_dir"
export APP_ENV_FILE=.env

docker compose -f compose.yaml config --quiet
docker compose -f compose.dev.yaml config --quiet
docker compose -f compose.yaml -f compose.low-memory.yaml config --quiet
