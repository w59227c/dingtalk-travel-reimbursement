#!/bin/sh
set -eu

validation_dir=$(mktemp -d)
trap 'rm -rf "$validation_dir"' EXIT
cp docs/deployment/compose.yaml docs/deployment/compose.dev.yaml \
    docs/deployment/compose.low-memory.yaml "$validation_dir/"
cp .env.production.16c32g.example "$validation_dir/.env"
cp .env.production.example "$validation_dir/dev.env"
cd "$validation_dir"
export APP_ENV_FILE=.env
# Use the sample limits even if the calling shell exports production overrides.
unset BACKEND_CPUS BACKEND_MEMORY_LIMIT BACKEND_PIDS_LIMIT WEB_CPUS WEB_MEMORY_LIMIT WEB_PIDS_LIMIT

docker compose -f compose.yaml config --quiet
docker compose -f compose.yaml -f compose.low-memory.yaml config --quiet

# compose.dev.yaml reads .env directly. Exercise its own smaller defaults.
mv dev.env .env
docker compose -f compose.dev.yaml config --format json > dev.json
python3 - <<'PY'
import json
from pathlib import Path

services = json.loads(Path("dev.json").read_text())["services"]
for service, memory_mib, pids in (("backend", 3072, 128), ("web", 128, 64)):
    config = services[service]
    if int(config["mem_limit"]) != memory_mib * 1024**2 or int(config["pids_limit"]) != pids:
        raise SystemExit(f"Unexpected resource limits for {service} in compose.dev.yaml")
PY
