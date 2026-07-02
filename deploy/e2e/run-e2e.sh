#!/usr/bin/env bash
# Build everything, boot the two-server + relay network, run the e2e driver.
set -euo pipefail
cd "$(dirname "$0")"

(cd ../.. && pnpm install && pnpm -r build)

docker compose up -d --build
trap 'docker compose down -v' EXIT

node run-e2e.mjs
