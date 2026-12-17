#!/usr/bin/env bash
set -euo pipefail

# A fresh simulator keeps screenshots and recordings free of existing browser data.
model=${MODEL:-iPhone 16}
ios=${IOS:-latest}
case "$model" in
    'iPhone 16'|'iPhone 16 Pro Max'|'iPhone SE (3rd generation)') ;;
    *) echo 'Unsupported iPhone model' >&2; exit 1 ;;
esac
case "$ios" in
    latest|18|26) ;;
    *) echo 'Unsupported iOS version' >&2; exit 1 ;;
esac

out=test-results/ios
mkdir -p "$out"
xcodebuild -version | tee "$out/environment.txt"
xcrun simctl list runtimes available | tee -a "$out/environment.txt"
runtime=$(xcrun simctl list runtimes -j | jq -er --arg ios "$ios" '
    [.runtimes[] | select(.isAvailable and (.identifier | contains(".iOS-")))
     | select($ios == "latest" or (.version | startswith($ios + ".")))]
    | max_by(.version | split(".") | map(tonumber)) | .identifier // error("iOS runtime unavailable")')
device_type=$(xcrun simctl list devicetypes -j | jq -er --arg model "$model" '
    first(.devicetypes[] | select(.name == $model) | .identifier) // error("iPhone model unavailable")')

cleanup() {
    if [[ -n ${recorder:-} ]]; then
        kill -INT "$recorder" 2>/dev/null || true
        wait "$recorder" || true
    fi
    if [[ -n ${driver:-} ]]; then kill "$driver" 2>/dev/null || true; fi
    if [[ -n ${server:-} ]]; then kill "$server" 2>/dev/null || true; fi
    xcrun simctl shutdown "$udid" || true
    xcrun simctl delete "$udid" || true
}
udid=$(xcrun simctl create "KeeWebX $model" "$device_type" "$runtime")
trap cleanup EXIT
echo "$model · $runtime · $(git rev-parse HEAD)" | tee -a "$out/environment.txt" "${GITHUB_STEP_SUMMARY:-/dev/null}"
xcrun simctl bootstatus "$udid" -b
if [[ ${GITHUB_ACTIONS:-} == true ]]; then sudo /usr/bin/safaridriver --enable; fi
/usr/bin/safaridriver -p 4444 &
driver=$!
KEEWEBX_E2E_PORT=8085 bun e2e/serve-app.ts &
server=$!
curl -fsS --retry 15 --retry-connrefused --retry-delay 1 http://127.0.0.1:4444/status >/dev/null
curl -fsS --retry 15 --retry-connrefused --retry-delay 1 http://127.0.0.1:8085/next.html >/dev/null
kill -0 "$server" "$driver"

xcrun simctl io "$udid" recordVideo --codec=h264 "$out/demo.mp4" &
recorder=$!
node e2e/ios/demo.mjs "$udid"
kill -INT "$recorder"
wait "$recorder" || true
recorder=''
test -s "$out/demo.mp4"
