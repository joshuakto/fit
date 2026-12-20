#!/bin/bash
# Runs inside the android-emulator-runner `script:` step. See #254 for why Appium is started
# here with NODE_OPTIONS cleared (wdio's tsx loader makes Appium crash on ESM-only deps).
#
# On top of that this script separates *infra setup* problems (emulator not ready, Obsidian
# download/install/launch timing out) from real *test failures*:
#   1. Phase "emulator": wait until the emulator's package manager and settings service answer.
#   2. Phase "tests": run wdio. If it fails with a known setup signature, collect diagnostics and
#      retry once (only that case; genuine assertion failures are never retried).
#   3. Write a one-line verdict to the job summary and to android-ci-verdict.txt:
#        PASS | INFRA FLAKE | TEST FAILURE
# Diagnostics land in android-diag/ (uploaded by the workflow on every run).
#
# Port 4723 is appium's default and must match wdio.mobile.conf.mjs.
set -u
set -o pipefail

DIAG=android-diag
MAX_SETUP_ATTEMPTS="${MAX_SETUP_ATTEMPTS:-2}"
# Output patterns meaning "the environment broke before/while the tests could run".
SETUP_SIGNATURES="Failed to download and setup Obsidian|Can't find service|cmd: Can't find|Unable to connect to appium|ECONNREFUSED 127.0.0.1:4723|adb: device offline|adb: no devices|device '.*' not found|Could not start a new session|INSTALL_FAILED|System UI isn't responding|UiAutomator2 server.*(did not start|crashed)"
mkdir -p "$DIAG"
: > appium-server.log

log() { echo "[android-ci] $*"; }
verdict() {
    # $1 = PASS | INFRA FLAKE | TEST FAILURE, $2 = details
    local line="Android E2E (obsidian ${OBSIDIAN_VERSIONS:-?}): $1 - $2"
    echo "$line" | tee android-ci-verdict.txt
    [ -n "${GITHUB_STEP_SUMMARY:-}" ] && echo "### $line" >> "$GITHUB_STEP_SUMMARY"
    [ "$1" = "INFRA FLAKE" ] && echo "::error title=Android infra flake::$2 (see android-diag/ in the artifacts)"
    [ "$1" = "TEST FAILURE" ] && echo "::error title=Android test failure::$2"
    return 0
}

start_appium() {
    unset NODE_OPTIONS
    node node_modules/appium/index.js \
        --base-path / \
        --allow-insecure "*:chromedriver_autodownload,*:adb_shell" \
        --port 4723 >> appium-server.log 2>&1 &
    APPIUM_PID=$!
    local i=0
    while [ "$i" -lt 30 ]; do
        if curl -sf --max-time 1 --connect-timeout 1 http://localhost:4723/status > /dev/null 2>&1; then
            log "Appium ready after $((i * 2)) seconds"
            return 0
        fi
        i=$((i + 1)); sleep 2
    done
    log "Appium did not become ready"
    return 1
}

collect_diag() {
    # $1 = label. Best effort; never fails the script.
    local d="$DIAG/$1"; mkdir -p "$d"
    adb exec-out screencap -p > "$d/screen.png" 2>/dev/null || true
    adb devices -l > "$d/adb-devices.txt" 2>&1 || true
    adb shell getprop > "$d/getprop.txt" 2>&1 || true
    adb shell dumpsys activity activities 2>&1 | head -200 > "$d/activities.txt" || true
    adb shell dumpsys meminfo 2>&1 | head -60 > "$d/meminfo.txt" || true
    adb shell pm list packages 2>&1 | head -50 > "$d/packages.txt" || true
    adb logcat -d -b crash,events -v threadtime 2>&1 | tail -500 > "$d/logcat-crash-events.txt" || true
    tail -300 appium-server.log > "$d/appium-tail.txt" 2>/dev/null || true
    df -h > "$d/df.txt" 2>&1; free -m >> "$d/df.txt" 2>&1
}

# Phase 1: emulator readiness. sys.boot_completed alone is not enough: the "settings" and
# package services can still be missing, which shows up later as "Can't find service: settings".
emulator_ready() {
    local i=0
    while [ "$i" -lt 30 ]; do
        if adb shell settings get global airplane_mode_on > /dev/null 2>&1 \
            && adb shell pm path android > /dev/null 2>&1; then
            return 0
        fi
        i=$((i + 1)); sleep 2
    done
    return 1
}

log "Phase 1/2: emulator readiness"
if ! emulator_ready; then
    collect_diag emulator-not-ready
    verdict "INFRA FLAKE" "emulator never exposed settings/package services (phase: emulator)"
    exit 1
fi

adb logcat -c > /dev/null 2>&1 || true
# Keep the device log for the whole run. Obsidian's WebView console (plugin load errors, crashes,
# out-of-memory kills) only shows up here; the Appium log and the report never see it.
adb logcat -v threadtime > logcat.txt 2>&1 &
LOGCAT_PID=$!

STATUS=1
attempt=1
while [ "$attempt" -le "$MAX_SETUP_ATTEMPTS" ]; do
    log "Phase 2/2: tests (attempt $attempt/$MAX_SETUP_ATTEMPTS)"
    if ! start_appium; then
        STATUS=1; echo "Unable to connect to appium (not ready)" > "$DIAG/wdio-attempt-$attempt.log"
    else
        EXTERNAL_APPIUM=1 npm run test:android 2>&1 | tee "$DIAG/wdio-attempt-$attempt.log"
        STATUS=${PIPESTATUS[0]}
    fi
    kill "$APPIUM_PID" 2>/dev/null || true
    # Wait for port 4723 to be released so a retry can't attach to the dying server.
    w=0
    while curl -sf --max-time 1 --connect-timeout 1 http://localhost:4723/status > /dev/null 2>&1; do
        w=$((w + 1))
        [ "$w" -eq 10 ] && kill -9 "$APPIUM_PID" 2>/dev/null
        [ "$w" -ge 30 ] && break
        sleep 1
    done
    [ "$STATUS" -eq 0 ] && break

    if grep -Eq "$SETUP_SIGNATURES" "$DIAG/wdio-attempt-$attempt.log"; then
        SIG=$(grep -Eo "$SETUP_SIGNATURES" "$DIAG/wdio-attempt-$attempt.log" | head -1)
        collect_diag "attempt-$attempt"
        if [ "$attempt" -lt "$MAX_SETUP_ATTEMPTS" ]; then
            log "Setup problem ('$SIG'); resetting Obsidian and retrying"
            adb shell am force-stop md.obsidian > /dev/null 2>&1 || true
            # Uninstall (not `pm clear`) so the service's install/provisioning runs again.
            adb uninstall md.obsidian > /dev/null 2>&1 || true
            [ -d allure-results ] && mv allure-results "$DIAG/allure-results-attempt-$attempt"
            [ -d test-results ] && mv test-results "$DIAG/test-results-attempt-$attempt"
            emulator_ready || true
            attempt=$((attempt + 1)); continue
        fi
        break
    fi
    break  # real test failure: never retried
done

kill "$LOGCAT_PID" 2>/dev/null || true

if [ "$STATUS" -eq 0 ]; then
    if [ "$attempt" -gt 1 ]; then
        verdict "PASS" "passed on attempt $attempt after a setup flake (see android-diag/attempt-1)"
    else
        verdict "PASS" "all tests passed"
    fi
elif grep -Eq "$SETUP_SIGNATURES" "$DIAG/wdio-attempt-$attempt.log"; then
    verdict "INFRA FLAKE" "setup failed on $attempt attempt(s): '${SIG:-?}'"
else
    collect_diag test-failure
    verdict "TEST FAILURE" "tests failed; setup was healthy"
fi
exit "$STATUS"
