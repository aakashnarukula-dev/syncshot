#!/usr/bin/env bash
# Shared by the Firebase publisher and GitHub's native release job.
set -euo pipefail
cd "$(dirname "$0")/.."

if [[ "$(uname -s)" != Darwin || "$(uname -m)" != arm64 ]]; then
  echo "Native verification requires an Apple Silicon Mac running outside Rosetta." >&2
  exit 1
fi
if [[ -d /Library/Developer/CommandLineTools ]]; then
  export DEVELOPER_DIR=/Library/Developer/CommandLineTools
fi
host=$(rustc -vV | sed -n 's/^host: //p')
if [[ "$host" != aarch64-apple-darwin || "$(node -p process.arch)" != arm64 ]]; then
  echo "Install native ARM64 Node and Rust toolchains before releasing." >&2
  exit 1
fi
echo "Testing SyncShot on $host"
pnpm install --frozen-lockfile
pnpm build
pnpm test
# Explicitly select the host even if a cross target is configured locally.
CARGO_PROFILE_TEST_DEBUG=0 cargo test --locked --manifest-path src-tauri/Cargo.toml --target "$host"
