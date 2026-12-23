#!/usr/bin/env bash
set -euo pipefail

ROOT_DIR="$(cd "$(dirname "$0")/../.." && pwd)"
. "$ROOT_DIR/wasm/build/emsdk-image.sh"

# emscripten/emsdk publishes multi-arch images (amd64 + arm64), so build on the
# host architecture natively — no qemu emulation (which segfaults the compiler on
# Apple Silicon). Override DOCKER_PLATFORM to force a specific arch if needed.
PLATFORM="${DOCKER_PLATFORM:-}"

# Run the build inside Docker, mounting the repo.
docker run $PLATFORM --rm -v "$ROOT_DIR":/work -w /work "$EMSDK_IMAGE" \
  /bin/sh -c "./wasm/build/build.sh"
