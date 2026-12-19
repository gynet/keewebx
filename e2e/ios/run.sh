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
# On fresh hosted Macs both WebDriver authorization and CoreSimulator startup
# can take over a minute. Warm them concurrently and let local Macs opt in once.
if [[ ${RUNNER_ENVIRONMENT:-} == github-hosted ]]; then
    sudo /usr/bin/safaridriver --enable &
    authorization=$!
fi
xcrun simctl list runtimes available | tee "$out/environment.txt"
runtime=$(xcrun simctl list runtimes -j | jq -er --arg ios "$ios" '
    [.runtimes[] | select(.isAvailable and (.identifier | contains(".iOS-")))
     | select($ios == "latest" or (.version | startswith($ios + ".")))]
    | max_by(.version | split(".") | map(tonumber)) | .identifier // error("iOS runtime unavailable")')
# Hosted Macs can list iOS 26 under the default Xcode 16. Use the matching
# installed Simulator for this process only, leaving local selections intact.
if [[ ${RUNNER_ENVIRONMENT:-} == github-hosted && $runtime == *.iOS-26-* ]]; then
    version=${runtime##*.iOS-}
    for xcode in "/Applications/Xcode_${version//-/.}.app" /Applications/Xcode_26.app; do
        if [[ -d "$xcode/Contents/Developer/Applications/Simulator.app" ]]; then
            export DEVELOPER_DIR="$xcode/Contents/Developer"
            break
        fi
    done
fi
xcodebuild -version | tee -a "$out/environment.txt"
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
xcrun simctl boot "$udid"
# simctl can finish booting a headless device without starting the Mac app.
# Warm the UI before WebDriver starts its short session-creation timeout.
if [[ ${RUNNER_ENVIRONMENT:-} == github-hosted ]]; then
    developer=${DEVELOPER_DIR:-$(xcode-select --print-path)}
    open "$developer/Applications/Simulator.app" --args -CurrentDeviceUDID "$udid"
fi
if [[ -n ${authorization:-} ]]; then wait "$authorization"; fi
/usr/bin/safaridriver -p 4444 &
driver=$!
KEEWEBX_E2E_PORT=8085 bun e2e/serve-app.ts &
server=$!
xcrun simctl bootstatus "$udid"
if [[ ${RUNNER_ENVIRONMENT:-} == github-hosted ]]; then
    for attempt in {1..30}; do
        if pgrep -x Simulator >/dev/null; then break; fi
        if [[ "$attempt" == 30 ]]; then
            echo 'Simulator.app did not start' >&2
            exit 1
        fi
        sleep 1
    done
fi
# Cold Safari startup can outlast the driver's remote inspector discovery window.
xcrun simctl launch "$udid" com.apple.mobilesafari
echo 'Waiting for Safari WebDriver'
for attempt in {1..60}; do
    kill -0 "$driver"
    if curl -fs --max-time 3 http://localhost:4444/status >/dev/null; then break; fi
    if [[ "$attempt" == 60 ]]; then
        lsof -nP -iTCP:4444 -sTCP:LISTEN || true
        echo 'Safari WebDriver did not become ready' >&2
        exit 1
    fi
    sleep 2
done
curl -fsS --retry 15 --retry-connrefused --retry-delay 1 http://127.0.0.1:8085/next.html >/dev/null
kill -0 "$server" "$driver"

# The storage workflow keeps only its checkpoint log. Avoid running a video
# encoder while Safari starts on a cold simulator.
if [[ ${IOS_SCENARIO:-demo} == demo ]]; then
    xcrun simctl io "$udid" recordVideo --codec=h264 "$out/demo.mp4" &
    recorder=$!
fi
node e2e/ios/demo.mjs "$udid"
if [[ -n ${recorder:-} ]]; then
    bun e2e/ios/resume.mjs "$udid"
    kill -INT "$recorder"
    wait "$recorder" || true
    recorder=''
    test -s "$out/demo.mp4"
fi
