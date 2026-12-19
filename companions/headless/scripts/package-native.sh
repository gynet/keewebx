#!/usr/bin/env bash
# From companions/headless, after building the executable and the JS bundle.
set -euo pipefail

if (( $# > 1 )); then
    echo "Usage: bash scripts/package-native.sh [local-bun-license.md]" >&2
    exit 2
fi

case "$(uname -s)" in
    Linux) platform=linux ;;
    Darwin) platform=macos ;;
    *) echo 'Expected a Linux or macOS build host.' >&2; exit 1 ;;
esac
case "$(uname -m)" in
    x86_64) arch=x64 ;;
    aarch64|arm64) arch=arm64 ;;
    *) echo 'Expected an x64 or ARM64 build host.' >&2; exit 1 ;;
esac

version=$(bun -p "require('./package.json').version")
name="keewebx-headless-v$version-$platform-$arch"
revision=$(git rev-parse --verify HEAD)
runtime=$(bun --version)
stage=$(mktemp -d "dist/.native.XXXXXXXX")
trap 'rm -rf "$stage"' EXIT
package="$stage/$name"
mkdir "$package" "$stage/check"
install -m 755 dist/keewebx-headless "$package/keewebx-headless"
bun --no-install scripts/native-notices.ts > "$stage/THIRD-PARTY-NOTICES.txt"
install -m 644 ../../LICENSE README.md STORAGE.md dist/cli.js "$stage/THIRD-PARTY-NOTICES.txt" "$package/"
if [[ "$platform" == linux ]]; then
    mkdir "$package/systemd"
    install -m 644 systemd/keewebx-follow.service "$package/systemd/"
fi

notice="$package/BUN-LICENSE.md"
if (( $# == 1 )); then
    install -m 644 "$1" "$notice"
else
    curl --fail --silent --show-error --retry 3 --max-time 30 \
        "https://raw.githubusercontent.com/oven-sh/bun/bun-v$runtime/LICENSE.md" --output "$notice"
fi
grep -q 'JavaScriptCore' "$notice" || { echo 'Missing Bun runtime notices.' >&2; exit 1; }
cat > "$package/BUILD.txt" <<EOF
KeeWebX Headless $version ($platform $arch)
https://github.com/gynet/KeeWebX/tree/$revision

Built with Bun $runtime
https://github.com/oven-sh/bun/tree/bun-v$runtime

Run ./keewebx-headless --help to get started.
The standalone binary includes Bun. For storage commands with a separate Bun runtime, run bun cli.js --help.
See BUN-LICENSE.md and THIRD-PARTY-NOTICES.txt for dependency licenses.
EOF

# Preserve the executable bit through artifact downloads and test the exact
# archive before moving it into the output directory.
COPYFILE_DISABLE=1 tar -czf "$stage/$name.tar.gz" -C "$stage" "$name"
tar -xzf "$stage/$name.tar.gz" -C "$stage/check"
cmp "$stage/THIRD-PARTY-NOTICES.txt" "$stage/check/$name/THIRD-PARTY-NOTICES.txt"
(
    cd "$stage/check/$name"
    for dependency in werift trystero qrcode-generator; do
        grep -q "^## $dependency@" THIRD-PARTY-NOTICES.txt || { echo "Missing $dependency notice." >&2; exit 1; }
    done
    grep -q 'The WebRTC project authors' THIRD-PARTY-NOTICES.txt || { echo 'Missing libwebrtc notice.' >&2; exit 1; }
    actual=$(bun --no-install cli.js --version)
    [[ "$actual" == "keewebx-headless $version" ]] || { echo "Unexpected JS bundle version: $actual" >&2; exit 1; }
    export PATH=''
    actual=$(./keewebx-headless --version)
    [[ "$actual" == "keewebx-headless $version" ]] || { echo "Unexpected version: $actual" >&2; exit 1; }
    ./keewebx-headless --help
    ./keewebx-headless start --help
    ./keewebx-headless unpair --help
)
(
    cd "$stage"
    shasum -a 256 "$name.tar.gz" > "$name.tar.gz.sha256"
    shasum -a 256 --check "$name.tar.gz.sha256"
)
mv "$stage/$name.tar.gz" "$stage/$name.tar.gz.sha256" dist/
if [[ -n "${GITHUB_OUTPUT:-}" ]]; then
    printf 'package_name=%s\n' "$name" >> "$GITHUB_OUTPUT"
fi
echo "Created dist/$name.tar.gz and dist/$name.tar.gz.sha256"
