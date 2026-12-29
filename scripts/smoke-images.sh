#!/usr/bin/env bash
# Run against the exact two final images that will be pushed. No real secrets.
set -euo pipefail

if [[ $# -lt 2 || $# -gt 3 ]]; then
  echo "Usage: $0 BACKEND_IMAGE WEB_IMAGE [TESTED_IMAGES_JSON]" >&2
  exit 2
fi
# Keep every check and the publication handoff pinned to the same images.
backend_image=$(docker image inspect --format '{{.Id}}' "$1")
web_image=$(docker image inspect --format '{{.Id}}' "$2")
identity_output=${3:-}
repository_root=$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)
smoke_id="expense-smoke-$(python3 -c 'import uuid; print(uuid.uuid4().hex[:12])')"
backend_container="$smoke_id-backend"
web_container="$smoke_id-web"
offline_container="$smoke_id-offline"
migration_container="$smoke_id-migration"
replacement_container="$smoke_id-replacement"
network="$smoke_id-network"
replacement_network="$smoke_id-replacement-network"

cleanup() {
  status=$?
  trap - EXIT
  if [[ $status -ne 0 ]]; then
    # The script creates only synthetic credentials; never run on production containers.
    docker logs --tail 100 "$backend_container" >&2 2>/dev/null || true
    docker logs --tail 100 "$web_container" >&2 2>/dev/null || true
    docker logs --tail 100 "$migration_container" >&2 2>/dev/null || true
  fi
  docker rm -f "$offline_container" "$web_container" "$backend_container" "$migration_container" "$replacement_container" >/dev/null 2>&1 || true
  docker network rm "$network" "$replacement_network" >/dev/null 2>&1 || true
  exit "$status"
}
trap cleanup EXIT
trap 'exit 130' INT
trap 'exit 143' TERM

# Inspect saved layers, including files deleted by a later layer. Spooling one
# layer at a time bounds memory and supports both Docker and OCI export layouts.
tested_images=$(python3 - "$backend_image" "$web_image" <<'PY'
import json
import re
import subprocess
import sys
import tarfile
import tempfile
from pathlib import PurePosixPath

canary = b"never-bake-runtime-credentials-9c02e28f"

def copy_and_check(source, destination=None):
    tail = b""
    while chunk := source.read(1024 * 1024):
        if canary in tail + chunk:
            raise SystemExit("Environment canary found in an image layer")
        tail = chunk[-len(canary):]
        if destination is not None:
            destination.write(chunk)

tested = {}
for service, image in zip(("backend", "web"), sys.argv[1:]):
    records = []
    process = subprocess.Popen(["docker", "image", "save", image], stdout=subprocess.PIPE)
    try:
        with tarfile.open(fileobj=process.stdout, mode="r|*") as exported:
            for entry in exported:
                if not entry.isfile():
                    continue
                with tempfile.SpooledTemporaryFile(max_size=4 * 1024 * 1024) as layer:
                    copy_and_check(exported.extractfile(entry), layer)
                    layer.seek(0)
                    if entry.name == "manifest.json":
                        records = json.load(layer)
                        continue
                    try:
                        archive = tarfile.open(fileobj=layer, mode="r:*")
                    except tarfile.ReadError:
                        continue  # Image config or manifest, already checked above.
                    with archive:
                        for member in archive:
                            path = PurePosixPath(member.name)
                            if path.match("*.private.json") or path.match("production-oa-*.json"):
                                raise SystemExit("Private export found in an image layer")
                            if path.name == ".env" or path.name.startswith(".env."):
                                if str(path.parent) in {".", "app", "app/frontend", "usr/share/nginx/html"}:
                                    raise SystemExit("Environment file found in an image layer")
                            if member.isfile():
                                copy_and_check(archive.extractfile(member))
        if process.wait() != 0:
            raise SystemExit("Could not inspect saved image layers")
    finally:
        if process.poll() is None:
            process.terminate()
        process.wait()
    if len(records) != 1:
        raise SystemExit(f"Expected one exported image for {image}")
    # With the containerd store, the local image ID can be the manifest digest.
    config_hash = PurePosixPath(records[0]["Config"]).stem
    if not re.fullmatch(r"[0-9a-f]{64}", config_hash):
        raise SystemExit(f"Invalid configuration digest for {image}")
    tested[service] = {"id": image, "config_digest": f"sha256:{config_hash}"}
print(json.dumps(tested))
PY
)
echo 'Final image layers contain no environment canaries or application dotenv files'

for image in "$backend_image" "$web_image"; do
  docker image inspect "$image" | python3 -c '
import json, sys
image = json.load(sys.stdin)[0]
assert image["Os"] == "linux" and image["Architecture"] == "amd64", "Expected linux/amd64"
user = image["Config"].get("User", "").split(":")[0]
assert user and user not in {"root", "0"}, "Image must default to a non-root user"
assert "never-bake-runtime-credentials-9c02e28f" not in json.dumps(image), "Environment canary in image config"
'
  docker history --no-trunc "$image" | python3 -c '
import sys
assert "never-bake-runtime-credentials-9c02e28f" not in sys.stdin.read(), "Environment canary in image history"
'
  docker run --rm --platform linux/amd64 --network none --read-only \
    --cap-drop ALL --security-opt no-new-privileges --entrypoint sh "$image" -ec '
      for path in /app/.env /app/.env.* /app/frontend/.env /app/frontend/.env.* /usr/share/nginx/html/.env /usr/share/nginx/html/.env.*; do
        if [ -e "$path" ]; then echo "Environment file found in final image" >&2; exit 1; fi
      done
      if [ -d /usr/share/nginx/html ]; then
        if grep -R -F "never-bake-runtime-credentials-9c02e28f" /usr/share/nginx/html >/dev/null; then
          echo "Environment canary found in frontend assets" >&2; exit 1
        fi
      fi
    '
done

# The manifest inside the final image must be the manifest recorded by the release.
expected_manifest=$(python3 -c 'import hashlib, pathlib, sys; print(hashlib.sha256(pathlib.Path(sys.argv[1]).read_bytes()).hexdigest())' \
  "$repository_root/backend/app/ocr/model_manifest.json")
actual_manifest=$(docker run --rm --platform linux/amd64 --network none --read-only \
  --entrypoint python "$backend_image" -c \
  'import hashlib, pathlib; print(hashlib.sha256(pathlib.Path("/app/app/ocr/model_manifest.json").read_bytes()).hexdigest())')
[[ "$actual_manifest" == "$expected_manifest" ]] || { echo 'Final image has the wrong model manifest' >&2; exit 1; }

backend_options=(
  --platform linux/amd64 --read-only --cap-drop ALL --security-opt no-new-privileges
  --memory 3g --pids-limit 128
  --tmpfs /app/data:uid=10001,gid=10001,mode=0700,size=268435456
  --tmpfs /app/staging:uid=10001,gid=10001,mode=0700,size=268435456
  --tmpfs /tmp/expense:uid=10001,gid=10001,mode=0700,size=1073741824
  --tmpfs /var/tmp:uid=10001,gid=10001,mode=0700,size=4194304
  --env APP_ENV=production --env DATABASE_URL=sqlite:////app/data/app.db
  --env REIMBURSEMENT_STAGING_DIR=/app/staging
  --env DINGTALK_CLIENT_ID=ci-smoke-client --env DINGTALK_CLIENT_SECRET=ci-smoke-noncredential
  --env DINGTALK_CORP_ID=ci-smoke-corp --env DINGTALK_AGENT_ID=1 --env ADMIN_USER_IDS=ci-admin
  --env "SESSION_SECRET=$(python3 -c 'import secrets; print(secrets.token_hex(32))')"
  --env DINGTALK_OA_WORKER_ENABLED=false --env AUTH_MOCK_ENABLED=false
  --env OCR_ENABLED=true --env OCR_FAKE_ENABLED=false
  --env PADDLE_PDX_DISABLE_MODEL_SOURCE_CHECK=1
)

echo 'Checking workbook preview conversion with networking disabled'
docker run --rm --network none "${backend_options[@]}" --env TMPDIR=/tmp/expense \
  --entrypoint python "$backend_image" -c '
import asyncio
from io import BytesIO
from pathlib import Path
from pypdf import PdfReader
from app.domain.expenses import calculate_expense_totals
from app.schemas.reimbursements import ReimbursementDraftInput
from app.services.document_preview import render_workbook_pdf
from app.services.excel_generator import ResolvedProject, generate_expense_workbook
from app.services.reimbursement.reimbursement_drafts import complete_expense_items

# Exercise word wrapping, hard line breaks and currency width using the image fonts.
spaced = [
    ("A" * size + " ") * (480 // (size + 1)) + f"FIN{size}" for size in (15, 16, 17)
] + [("发票编号ABC0" + "1" * 23 + " ") * 15 + "完成标记"]
descriptions = ["W" * 497 + "END", "x\r" * 44 + "FINISH", *spaced]
draft = ReimbursementDraftInput.model_validate({"items": [
    dict(category="other", date="2026-06-30", displayDate="2026-06-30",
         description=description, amount="1.00" if index else "999999999994.99", receiptCount=1)
    for index, description in enumerate(descriptions)
]})
items = complete_expense_items(draft)
workbook = generate_expense_workbook(
    template_path=Path("app/templates/expense_template.xlsx"),
    employee_name="合成员工",
    department_name="合成部门",
    project=ResolvedProject("合成报销预览", "合成预算"),
    trip=None,
    items=items,
    subsidy=None,
    totals=calculate_expense_totals(items, None),
)
pdf = asyncio.run(render_workbook_pdf(workbook.content, Path("/tmp/expense")))
pages = PdfReader(BytesIO(pdf)).pages
assert "合成报销预览" in pages[0].extract_text()
text = "".join("".join(page.extract_text().split()) for page in pages).replace(",", "")
assert text.count("W") == 497 and "END" in text, "Wide description truncated"
assert text.count("x") == 44 and "FINISH" in text, "Multiline description truncated"
assert text.count("A") == sum(value.count("A") for value in spaced), "Long word truncated"
assert all(marker in text for marker in ("FIN15", "FIN16", "FIN17", "完成标记")), "Tail missing"
assert "###" not in text and text.count("999999999994.99") == text.count("999999999999.99") == 1
'

echo 'Checking real OCR initialization and inference with networking disabled'
# Mount the checker as a real script so its OCR worker can spawn. Only the
# checker and synthetic inputs are mounted; the runtime and models are bundled.
for memory_profile in standard low; do
  docker run --rm --name "$offline_container" --network none "${backend_options[@]}" \
    --mount "type=bind,src=$repository_root/scripts/check-ocr-runtime.py,dst=/ocr-check.py,readonly" \
    --mount "type=bind,src=$repository_root/backend/tests/fixtures/ocr,dst=/ocr-fixtures,readonly" \
    --env PYTHONPATH=/app --env TMPDIR=/tmp/expense --entrypoint python "$backend_image" /ocr-check.py \
    --detection /opt/expense/models/PP-OCRv6_small_det \
    --recognition /opt/expense/models/PP-OCRv6_small_rec --fixtures /ocr-fixtures \
    --memory-profile "$memory_profile"
done

# Exercise alternating image sizes in one real engine under a hard container
# limit; constructor mocks cannot catch native allocator or tensor regressions.
docker run --rm --name "$offline_container" --network none "${backend_options[@]}" \
  --memory 700m --memory-swap 700m \
  --mount "type=bind,src=$repository_root/scripts/check-ocr-memory.py,dst=/ocr-memory.py,readonly" \
  --mount "type=bind,src=$repository_root/backend/tests/fixtures/ocr,dst=/ocr-fixtures,readonly" \
  --env PYTHONPATH=/app --env TMPDIR=/tmp/expense --env OCR_CPU_THREADS=2 \
  --env OPENBLAS_NUM_THREADS=1 --env OMP_NUM_THREADS=2 \
  --entrypoint python "$backend_image" /ocr-memory.py \
  --detection /opt/expense/models/PP-OCRv6_small_det \
  --recognition /opt/expense/models/PP-OCRv6_small_rec --fixtures /ocr-fixtures

# Internal Docker network gives the Web image access to the backend but no
# external network. The production startup path runs migrations and OCR smoke.
docker network create --internal "$network" >/dev/null
docker run --detach --name "$backend_container" --network "$network" --network-alias backend \
  "${backend_options[@]}" "$backend_image" >/dev/null

probe='import json, urllib.request; r=json.load(urllib.request.urlopen("http://127.0.0.1:8000/api/ready", timeout=5)); assert r["success"] is True and r["data"]["status"] == "ready" and r["data"]["checks"]["ocr"] == "configured"'
backend_ready=false
for ((attempt = 0; attempt < 90; attempt++)); do
  if docker exec "$backend_container" python -c "$probe" >/dev/null 2>&1; then
    backend_ready=true
    break
  fi
  [[ $(docker inspect --format '{{.State.Running}}' "$backend_container") == true ]] || break
  sleep 2
done
[[ "$backend_ready" == true ]] || { echo 'Production backend did not become ready' >&2; exit 1; }

web_options=(
  --platform linux/amd64 --network "$network" --read-only --cap-drop ALL
  --security-opt no-new-privileges --memory 128m --pids-limit 64
  --tmpfs /var/cache/nginx:uid=101,gid=101,mode=0700,size=33554432
  --tmpfs /var/run:uid=101,gid=101,mode=0700,size=1048576
)
docker run --rm "${web_options[@]}" "$web_image" -t
docker run --detach --name "$web_container" --network-alias web "${web_options[@]}" "$web_image" >/dev/null

web_ready=false
for ((attempt = 0; attempt < 30; attempt++)); do
  if docker exec "$backend_container" python -c '
import json, urllib.request
with urllib.request.urlopen("http://web:8080/", timeout=5) as response:
    html = response.read().decode()
    assert response.status == 200 and "<html" in html.lower()
    assert "Content-Security-Policy" in response.headers
    assert "X-Content-Type-Options" in response.headers
with urllib.request.urlopen("http://web:8080/api/ready", timeout=5) as response:
    report = json.load(response)
    assert report["success"] is True
    assert report["data"]["status"] == "ready"
    assert report["data"]["checks"]["ocr"] == "configured"
'; then
    web_ready=true
    break
  fi
  [[ $(docker inspect --format '{{.State.Running}}' "$web_container") == true ]] || break
  sleep 1
done
[[ "$web_ready" == true ]] || { echo 'Web integration check failed' >&2; exit 1; }

# Exercise the largest bundle of each type in the final image, including the
# separate PDF worker. Vite's build-time size estimates do not verify HTTP.
assets=$(docker exec "$web_container" ls -S /usr/share/nginx/html/assets)
docker exec "$backend_container" python -c '
import gzip, sys, urllib.error, urllib.request

def fetch(path, encoding):
    request = urllib.request.Request("http://web:8080" + path, headers={"Accept-Encoding": encoding})
    with urllib.request.urlopen(request, timeout=5) as response:
        assert response.status == 200
        return response.headers, response.read()

for ext in ("js", "mjs", "css"):
    name = next(name for name in sys.argv[1].splitlines() if name.endswith("." + ext))
    path = "/assets/" + name
    plain_headers, plain = fetch(path, "identity")
    headers, encoded = fetch(path, "gzip")
    for response_headers in (plain_headers, headers):
        assert response_headers["Cache-Control"] == "public, max-age=31536000, immutable"
    assert not plain_headers.get("Content-Encoding")
    assert headers.get("Content-Encoding") == "gzip", f"Missing gzip for {ext}"
    assert int(headers["Content-Length"]) == len(encoded), "Expected a precompressed static file"
    assert "accept-encoding" in headers.get("Vary", "").lower()
    assert headers.get_content_type() == ("text/css" if ext == "css" else "application/javascript")
    assert gzip.decompress(encoded) == plain and len(encoded) < len(plain)
    try:
        fetch(path + ".gz", "identity")
    except urllib.error.HTTPError as error:
        assert error.code == 404
    else:
        raise AssertionError("Compressed copies must only be served via content negotiation")
    print(f"Nginx {ext} bytes identity={len(plain)} gzip={len(encoded)}")
try:
    fetch("/assets/missing-AbCd1234.js", "gzip")
except urllib.error.HTTPError as error:
    assert error.code == 404 and error.headers["Cache-Control"] == "no-store"
else:
    raise AssertionError("Missing hashed assets must return 404")
headers, _ = fetch("/api/ready", "gzip")
assert not headers.get("Content-Encoding"), "API responses must stay uncompressed"
' "$assets"

# Error logs normally append the original request and upstream URL. Exercise an
# actual proxy failure, rather than checking only a successful request's logs.
docker stop "$backend_container" >/dev/null
privacy_marker='synthetic-query-never-log-6d3f09'
proxy_failure=$(docker exec "$web_container" wget -S -T 15 -O /dev/null \
  "http://127.0.0.1:8080/api/oa/travel-approvals?q=$privacy_marker" 2>&1 || true)
if ! printf '%s' "$proxy_failure" | grep -Eq 'HTTP/1\.[01] 50[24]'; then
  echo 'Expected an upstream failure for the Nginx log privacy check' >&2
  exit 1
fi
if docker logs "$web_container" 2>&1 | grep -F "$privacy_marker" >/dev/null; then
  echo 'Nginx persisted sensitive request query values' >&2
  exit 1
fi
echo 'Nginx proxy failures preserve HTTP errors without logging request query values'

record_reconnect_time() {
  local timestamp=${EPOCHREALTIME:-}
  if [[ -z "$timestamp" ]]; then
    timestamp=$(python3 -c 'import time; print(time.time())')
  fi
  printf -v "$1" '%s' "$timestamp"
}

# A separate internal subnet guarantees the new backend gets a different IP.
# Keep the same Web container running throughout the failure and recovery.
record_reconnect_time reconnect_started_at
docker network create --internal "$replacement_network" >/dev/null
record_reconnect_time replacement_network_created_at
docker network connect "$replacement_network" "$web_container"
record_reconnect_time web_connected_at
docker run --detach --name "$replacement_container" --network "$replacement_network" --network-alias backend \
  "${backend_options[@]}" --entrypoint python "$backend_image" -c '
import time
from http.server import BaseHTTPRequestHandler, HTTPServer

class Ready(BaseHTTPRequestHandler):
    def do_GET(self):
        if self.path != "/api/ready":
            self.send_error(404)
            return
        self.send_response(200)
        self.end_headers()
        self.wfile.write(b"synthetic-replacement-ready")
        print("smoke-replacement-served", time.monotonic() - listening, flush=True)

server = HTTPServer(("0.0.0.0", 8000), Ready)
listening = time.monotonic()
print("smoke-replacement-listening", time.time(), flush=True)
server.serve_forever()
' >/dev/null
replacement_ready=false
for replacement_attempt in {1..20}; do
  if [[ $(docker exec "$web_container" wget -q -T 2 -O - http://127.0.0.1:8080/api/ready) == synthetic-replacement-ready ]]; then
    replacement_ready=true
    break
  fi
  sleep 1
done
record_reconnect_time reconnect_probe_finished_at
# Measure the deadline on the replacement's monotonic clock. Host/container
# clock skew and time spent creating the network must not change the verdict.
replacement_timings=$(docker logs "$replacement_container" 2>/dev/null)
python3 - "$reconnect_started_at" "$replacement_network_created_at" "$web_connected_at" \
  "$replacement_timings" "$reconnect_probe_finished_at" "$replacement_attempt" "$replacement_ready" <<'PY'
import sys

start, network, web, timings, end, attempts, recovered = sys.argv[1:]
start, network, web, end = map(float, (start, network, web, end))
markers = dict(line.split() for line in timings.splitlines() if line.startswith("smoke-replacement-"))
listening = float(markers.get("smoke-replacement-listening", "nan"))
elapsed = float(markers.get("smoke-replacement-served", "nan"))
backend_ready = f"{listening - web:.3f}" if web <= listening <= end else "n/a"
proxy_wait = f"{elapsed:.3f}" if elapsed >= 0 else "n/a"
print(
    f"Nginx reconnect timing (s) network_create={network - start:.3f} "
    f"web_connect={web - network:.3f} backend_ready={backend_ready} "
    f"proxy_wait={proxy_wait} total={end - start:.3f} "
    f"attempts={attempts} recovered={recovered}"
)
if recovered == "true" and not 0 <= elapsed < 10:
    raise SystemExit("Expected the replacement backend to serve a proxied request within 10 seconds")
PY
[[ "$replacement_ready" == true ]] || { echo 'Nginx did not recover after the backend address changed' >&2; exit 1; }
echo 'Nginx resumed proxying to the replacement backend without restarting'

# A populated file table spills SQLite statement journals to disk during a
# rebuild. Empty-schema checks cannot detect a missing writable temp directory.
docker run --detach --name "$migration_container" --network none "${backend_options[@]}" \
  --env PYTHONPATH=/app --env ATTENDANCE_CALENDAR_SYNC_ENABLED=false \
  --mount "type=bind,src=$repository_root/backend/scripts/check-populated-migration.py,dst=/migration-smoke.py,readonly" \
  --entrypoint sh "$backend_image" -ec '
    python /migration-smoke.py seed
    exec /app/docker-entrypoint.sh uvicorn app.main:app --host 0.0.0.0 --port 8000 --no-access-log
  ' >/dev/null
migration_ready=false
for ((attempt = 0; attempt < 90; attempt++)); do
  if docker exec "$migration_container" python -c "$probe" >/dev/null 2>&1; then
    migration_ready=true
    break
  fi
  [[ $(docker inspect --format '{{.State.Running}}' "$migration_container") == true ]] || break
  sleep 2
done
[[ "$migration_ready" == true ]] || { echo 'Populated database upgrade did not become ready' >&2; exit 1; }
docker exec "$migration_container" python /migration-smoke.py verify
if [[ -n "$identity_output" ]]; then
  printf '%s\n' "$tested_images" > "$identity_output"
fi
echo 'Final images passed offline OCR, migrations, production readiness and Web/API checks'
