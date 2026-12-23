#!/usr/bin/env bash
set -euo pipefail

ROOT_DIR="$(cd "$(dirname "$0")/../.." && pwd)"
. "$ROOT_DIR/wasm/build/emsdk-image.sh"

# Host architecture by default, as in docker-build.sh.
PLATFORM="${DOCKER_PLATFORM:-}"

# Run smoke tests inside Docker.
docker run $PLATFORM --rm -v "$ROOT_DIR":/work -w /work "$EMSDK_IMAGE" \
  /bin/sh -c "./wasm/build/run-smoke-tests.sh"
