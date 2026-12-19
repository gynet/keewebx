#!/usr/bin/env bash
set -euo pipefail

cd "$(dirname "$0")/.."
case "$(uname -s)/$(uname -m)" in
    Linux/x86_64) target=bun-linux-x64-baseline ;;
    Linux/aarch64) target=bun-linux-arm64 ;;
    Darwin/x86_64) target=bun-darwin-x64 ;;
    Darwin/arm64) target=bun-darwin-arm64 ;;
    *) echo "Unsupported host for KeeWebX Headless" >&2; exit 1 ;;
esac

bun build src/native.ts --compile --target="$target" --outfile=dist/keewebx-headless
