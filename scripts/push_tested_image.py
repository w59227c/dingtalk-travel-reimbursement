"""Publish the two verified OCI archives without recompressing their layers."""

import argparse
import hashlib
import json
import os
import re
import sys
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path
from subprocess import PIPE, CalledProcessError, check_output, run
from time import sleep

SERVICES = ("backend", "web")
RELEASE = Path("release.json")
RETRY_DELAYS = (5, 15, None)


def inspect_image(source: str, *, just_pushed: bool = False) -> tuple[str, str]:
    command = ["skopeo", "inspect", "--raw", source]
    for delay in RETRY_DELAYS:
        try:
            raw = check_output(command, stderr=PIPE if just_pushed else None)
            break
        except CalledProcessError as error:
            message = (error.stderr or b"").decode("utf-8", errors="replace").strip()
            if message:
                print(message, file=sys.stderr)
            # A new attempt tag may not be readable immediately after a successful copy.
            missing = message == "manifest unknown" or re.search(
                r'reading manifest [^\n]*: manifest unknown"?$', message
            )
            if not just_pushed or delay is None or not missing:
                raise
            print(f"Retrying manifest read for {source} in {delay}s.", file=sys.stderr)
            sleep(delay)

    # Bake exports a single linux/amd64 image per file, with provenance disabled.
    config = json.loads(raw).get("config", {}).get("digest")
    if not config:
        raise SystemExit(f"Expected a single image manifest for {source}")
    return "sha256:" + hashlib.sha256(raw).hexdigest(), config


def push_tested_image(source: str, destination: str) -> None:
    command = ["skopeo", "copy", "--preserve-digests", source, destination]
    for delay in RETRY_DELAYS:
        result = run(command, stderr=PIPE, encoding="utf-8", errors="replace")
        sys.stderr.write(result.stderr)
        # Skopeo wraps registry errors in a timestamped manifest-write diagnostic.
        message = result.stderr.strip()
        missing_blob = message == "unknown blob" or re.search(
            r'writing manifest [^\n]*: (?:unknown blob|blob unknown to registry)"?$', message
        )
        if result.returncode == 0 or delay is None or not missing_blob:
            result.check_returncode()
            return
        print(
            f"GHCR reported unknown blob for {destination}, retrying in {delay}s.", file=sys.stderr
        )
        sleep(delay)


def push_tested_images(
    tested: dict[str, dict[str, str]], repositories: dict[str, str], release_tag: str
) -> dict[str, str]:
    # Check both files against the smoke job before uploading either one.
    sources = {service: f"oci-archive:handoff/{service}.tar" for service in SERVICES}
    expected = {}
    for service, source in sources.items():
        for field in ("id", "config_digest"):
            if not re.fullmatch(r"sha256:[0-9a-f]{64}", tested[service][field]):
                raise SystemExit(f"Invalid tested image {field} for {service}")
        expected[service] = inspect_image(source)
        if expected[service][1] != tested[service]["config_digest"]:
            raise SystemExit(f"Transferred {service} differs from the tested image")

    def upload(service: str) -> tuple[str, str]:
        repository = repositories[service]
        reference = f"docker://{repository}:{release_tag}"
        push_tested_image(sources[service], reference)
        if inspect_image(reference, just_pushed=True) != expected[service]:
            raise SystemExit(f"Pushed {reference} differs from the tested image")
        return f"{service}_image", f"{repository}@{expected[service][0]}"

    # Only the per-attempt tags are independent. Never return a partial release.
    with ThreadPoolExecutor(max_workers=2) as pool:
        return dict(pool.map(upload, SERVICES))


def push_release() -> None:
    repository = os.environ["GITHUB_REPOSITORY"]
    revision = os.environ["GITHUB_SHA"]
    release_tag = f"sha-{revision}-{os.environ['GITHUB_RUN_ID']}-{os.environ['GITHUB_RUN_ATTEMPT']}"
    tested = json.loads(Path("handoff/tested.json").read_text(encoding="utf-8"))
    repositories = {name: f"ghcr.io/{repository.lower()}-{name}" for name in SERVICES}
    release = {
        "revision": revision,
        "source": f"https://github.com/{repository}",
        "model_manifest_sha256": hashlib.sha256(
            Path("backend/app/ocr/model_manifest.json").read_bytes()
        ).hexdigest(),
        "image_tag": release_tag,
        **push_tested_images(tested, repositories, release_tag),
    }
    RELEASE.write_text(json.dumps(release, indent=2) + "\n", encoding="utf-8")


def promote_release(tag: str) -> None:
    release = json.loads(RELEASE.read_text(encoding="utf-8"))
    for service in SERVICES:
        # Promote only the exact digest verified in the push step, even on a rerun.
        source = release[f"{service}_image"]
        repository, expected_digest = source.rsplit("@", 1)
        reference = f"{repository}:{tag}"
        run(
            [
                "docker",
                "buildx",
                "imagetools",
                "create",
                "--prefer-index=false",
                "--tag",
                reference,
                source,
            ],
            check=True,
        )
        digest, _ = inspect_image(f"docker://{reference}")
        if digest != expected_digest:
            raise SystemExit(f"Promoted {reference} differs from {source}")


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("phase", choices=("push", "promote"))
    if parser.parse_args().phase == "push":
        push_release()
    else:
        promote_release(os.environ["GITHUB_REF_NAME"])
