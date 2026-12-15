#!/usr/bin/env bash
set -euo pipefail

# Pin both the dependency image and the test sources to the commit being pushed.
commit=$(git rev-parse --verify HEAD)
echo "Running the Ubuntu browser suite for $commit (uncommitted edits excluded)"
image=$(git -c tar.umask=0022 archive "$commit" Makefile .github/browser-smoke.{mk,Dockerfile} \
    frontend/package{,-lock}.json backend/{pyproject.toml,uv.lock,.python-version,app/__init__.py} |
  docker build --platform linux/amd64 --load --quiet -t expense-browser-smoke:local -f .github/browser-smoke.Dockerfile \
    --build-arg NODE_VERSION="$(git show "$commit:.node-version")" \
    --build-arg PYTHON_VERSION="$(git show "$commit:backend/.python-version")" -)

git archive "$commit" | docker run --rm --init -i --platform linux/amd64 --network none \
  --shm-size 1g -e UV_NO_SYNC=1 "$image" bash -ec 'tar -xf - && make browser-smoke'
