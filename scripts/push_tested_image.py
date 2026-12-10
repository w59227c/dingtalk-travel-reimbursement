"""Retry the transient unknown-blob failure when pushing a tested release image."""

import sys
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
