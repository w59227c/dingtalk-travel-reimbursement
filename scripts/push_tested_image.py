"""Push a tested release pair and verify both remote images before promotion."""

import re
import sys
from collections.abc import Callable
from concurrent.futures import ThreadPoolExecutor
from subprocess import PIPE, run
from time import sleep


def push_tested_image(reference: str) -> None:
    command = ["docker", "push", reference]
    for delay in (5, 15, None):
        result = run(command, stderr=PIPE, encoding="utf-8", errors="replace")
        sys.stderr.write(result.stderr)
        if result.returncode == 0 or delay is None or result.stderr.strip() != "unknown blob":
            result.check_returncode()
            return
        print(f"GHCR reported unknown blob for {reference}, retrying in {delay}s.", file=sys.stderr)
        sleep(delay)


def push_tested_images(
    tested: dict[str, dict[str, str]],
    repositories: dict[str, str],
    release_tag: str,
    inspect_remote: Callable[[str], tuple[str, str]],
) -> dict[str, str]:
    services = ("backend", "web")
    for service in services:
        for field in ("id", "config_digest"):
            if not re.fullmatch(r"sha256:[0-9a-f]{64}", tested[service][field]):
                raise SystemExit(f"Invalid tested image {field} for {service}")

    def upload(service: str) -> tuple[str, str]:
        image = tested[service]
        repository = repositories[service]
        reference = f"{repository}:{release_tag}"
        run(["docker", "tag", image["id"], reference], check=True)
        push_tested_image(reference)
        digest, config_digest = inspect_remote(reference)
        if config_digest != image["config_digest"]:
            raise SystemExit(f"Pushed {reference} differs from the tested image")
        return f"{service}_image", f"{repository}@{digest}"

    # Only the per-attempt tags are independent. Never return a partial release.
    with ThreadPoolExecutor(max_workers=2) as pool:
        return dict(pool.map(upload, services))
