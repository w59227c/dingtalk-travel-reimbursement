#!/bin/sh
set -eu

validation_dir=$(mktemp -d)
trap 'rm -rf "$validation_dir"' EXIT
cp docs/deployment/compose.yaml docs/deployment/compose.dev.yaml \
    docs/deployment/compose.low-memory.yaml "$validation_dir/"
cp .env.production.16c32g.example "$validation_dir/.env"
cp .env.production.example "$validation_dir/dev.env"
cp .env.example "$validation_dir/local.env"
cp docker-compose.yml "$validation_dir/compose.local.yaml"
cd "$validation_dir"
export APP_ENV_FILE=.env
# Use the sample limits even if the calling shell exports production overrides.
unset BACKEND_CPUS BACKEND_MEMORY_LIMIT BACKEND_PIDS_LIMIT WEB_CPUS WEB_MEMORY_LIMIT WEB_PIDS_LIMIT
unset COMPOSE_PROJECT_NAME APP_PORT APP_BIND_ADDRESS
# The deployment guide must still use the .env release with a stale exported tag.
export IMAGE_TAG=main

require_image_tag() {
    if env -u IMAGE_TAG docker compose -f "$1" config --quiet > missing-tag.log 2>&1; then
        printf '%s accepted an empty IMAGE_TAG\n' "$1" >&2
        exit 1
    fi
    if ! grep -Fq 'Set IMAGE_TAG to the release manifest image_tag' missing-tag.log; then
        cat missing-tag.log >&2
        exit 1
    fi
}

release_tag=sha-0123456789012345678901234567890123456789-1-1
require_image_tag compose.yaml
printf '\nIMAGE_TAG=%s\n' "$release_tag" >> .env
env -u IMAGE_TAG docker compose -f compose.yaml config --format json > production.json
env -u IMAGE_TAG docker compose -f compose.yaml -f compose.low-memory.yaml config --quiet
APP_BIND_ADDRESS=127.0.0.1 APP_PORT=18081 env -u IMAGE_TAG docker compose -p expense-restore \
    -f compose.yaml config --format json > restore.json
printf '\nIMAGE_TAG=local-rollback\n' >> .env
env -u IMAGE_TAG docker compose -f compose.yaml config --images > rollback-images.txt
docker compose --env-file local.env -f compose.local.yaml config --format json > local.json

# compose.dev.yaml reads .env directly. Exercise its own smaller defaults.
mv dev.env .env
require_image_tag compose.dev.yaml
printf '\nIMAGE_TAG=%s\n' "$release_tag" >> .env
env -u IMAGE_TAG docker compose -f compose.dev.yaml config --format json > dev.json
python3 - "$release_tag" <<'PY'
import json
import sys
from pathlib import Path

projects = {
    mode: json.loads(Path(f"{mode}.json").read_text())
    for mode in ("production", "dev", "local", "restore")
}
if projects["production"]["name"] != "dingtalk-travel-reimbursement":
    raise SystemExit("Production must keep the existing Compose project name")
if len({project["name"] for project in projects.values()}) != len(projects):
    raise SystemExit("Compose projects must be isolated")
for mode in ("production", "dev", "restore"):
    for service in ("backend", "web"):
        image = projects[mode]["services"][service]["image"]
        if image.rsplit(":", 1)[-1] != sys.argv[1]:
            raise SystemExit(f"{mode} {service} must use the configured release tag")
rollback_images = {
    f"{service['image'].rsplit(':', 1)[0]}:local-rollback"
    for service in projects["production"]["services"].values()
}
if set(Path("rollback-images.txt").read_text().splitlines()) != rollback_images:
    raise SystemExit("Compose must support the documented local rollback images")
volumes = [
    project["volumes"][key]["name"]
    for project in projects.values() for key in ("sqlite_data", "reimbursement_staging")
]
if len(set(volumes)) != len(volumes):
    raise SystemExit("Compose projects must use separate database and material volumes")
local_backend = projects["local"]["services"]["backend"]
database_mount = next(v for v in local_backend["volumes"] if v["source"] == "sqlite_data")
if local_backend["environment"].get("DATABASE_VOLUME_DIR") != database_mount["target"]:
    raise SystemExit("Source Compose must confine SQLite to its persistent volume")
port = projects["restore"]["services"]["web"]["ports"][0]
if port["host_ip"] != "127.0.0.1" or str(port["published"]) != "18081":
    raise SystemExit("Restore must bind its own local port")
services = projects["dev"]["services"]
for service, memory_mib, pids in (("backend", 3072, 128), ("web", 128, 64)):
    config = services[service]
    if int(config["mem_limit"]) != memory_mib * 1024**2 or int(config["pids_limit"]) != pids:
        raise SystemExit(f"Unexpected resource limits for {service} in compose.dev.yaml")
PY
