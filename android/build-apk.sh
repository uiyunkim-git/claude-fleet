#!/usr/bin/env bash
# Build the signed Android APK in Docker (no local JDK/SDK needed) and write it
# where the control plane serves /download/android.
#   android/build-apk.sh <signing-dir with fleet.jks + password.txt> <output.apk>
# The Android SDK is cached next to the signing dir (../android-sdk).
# Works on the host and from a fleet session (paths under /workspace are mapped
# to their host paths, and the key files are only read inside the build container).
set -euo pipefail
SRC=$(cd "$(dirname "$0")" && pwd)
KEYDIR=$(realpath -m "${1:?signing dir}")
OUT=$(realpath -m "${2:?output apk path}")
SDK=${ANDROID_SDK_CACHE:-$(dirname "$KEYDIR")/android-sdk}
hostpath() { if [ -n "${FLEET_HOST_WORKSPACE:-}" ] && [[ $1 == /workspace/* ]]; then echo "$FLEET_HOST_WORKSPACE${1#/workspace}"; else echo "$1"; fi; }
mkdir -p "$SDK" "$(dirname "$OUT")"
VC=$(git -c safe.directory='*' -C "$SRC" rev-list --count HEAD 2>/dev/null || echo 1)

docker run --rm \
  -v "$(hostpath "$SRC")":/src -v "$(hostpath "$SDK")":/sdk -v "$(hostpath "$KEYDIR")":/keys:ro \
  -e ANDROID_HOME=/sdk -e FLEET_KEYSTORE=/keys/fleet.jks \
  -e GRADLE_USER_HOME=/sdk/.gradle -e VC="$VC" -e HOST_UID="$(id -u)" -e HOST_GID="$(id -g)" \
  -w /src gradle:8.7-jdk17 bash -euc '
    export FLEET_KEYSTORE_PASSWORD="$(cat /keys/password.txt)"
    if [ ! -x /sdk/cmdline-tools/latest/bin/sdkmanager ]; then
      echo "downloading Android command-line tools (first build only)"
      curl -fsSL -o /tmp/ct.zip https://dl.google.com/android/repository/commandlinetools-linux-11076708_latest.zip
      mkdir -p /sdk/cmdline-tools && cd /sdk/cmdline-tools && unzip -q -o /tmp/ct.zip && rm -rf latest && mv cmdline-tools latest
    fi
    yes | /sdk/cmdline-tools/latest/bin/sdkmanager --licenses >/dev/null 2>&1 || true
    /sdk/cmdline-tools/latest/bin/sdkmanager "platforms;android-34" "build-tools;34.0.0" >/dev/null
    cd /src && gradle assembleRelease -PversionCode=$VC --no-daemon -q --warning-mode=none
    chown -R "$HOST_UID:$HOST_GID" /src/app/build /src/.gradle /src/build 2>/dev/null || true
  '
cp "$SRC/app/build/outputs/apk/release/app-release.apk" "$OUT"
echo "built $OUT (versionCode $VC)"
