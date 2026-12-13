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

docker compose -f compose.yaml config --format json > production.json
docker compose -f compose.yaml -f compose.low-memory.yaml config --quiet
APP_BIND_ADDRESS=127.0.0.1 APP_PORT=18081 docker compose -p expense-restore \
    -f compose.yaml config --format json > restore.json
docker compose --env-file local.env -f compose.local.yaml config --format json > local.json

# compose.dev.yaml reads .env directly. Exercise its own smaller defaults.
mv dev.env .env
docker compose -f compose.dev.yaml config --format json > dev.json
python3 - <<'PY'
import json
from pathlib import Path

projects = {
    mode: json.loads(Path(f"{mode}.json").read_text())
    for mode in ("production", "dev", "local", "restore")
}
if projects["production"]["name"] != "dingtalk-travel-reimbursement":
    raise SystemExit("Production must keep the existing Compose project name")
if len({project["name"] for project in projects.values()}) != len(projects):
    raise SystemExit("Compose projects must be isolated")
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
