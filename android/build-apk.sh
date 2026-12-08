#!/usr/bin/env bash
# Build the signed Android APK in Docker (no local JDK/SDK needed) and write it
# where the control plane serves /download/android.
#   android/build-apk.sh <signing-dir with fleet.jks + password.txt> <output.apk>
# The Android SDK is cached next to the signing dir (../android-sdk).
set -euo pipefail
SRC=$(cd "$(dirname "$0")" && pwd)
KEYDIR=$(cd "${1:?signing dir}" && pwd)
OUT=${2:?output apk path}
SDK=${ANDROID_SDK_CACHE:-$(dirname "$KEYDIR")/android-sdk}
mkdir -p "$SDK" "$(dirname "$OUT")"
VC=$(git -C "$SRC" rev-list --count HEAD 2>/dev/null || echo 1)

docker run --rm \
  -v "$SRC":/src -v "$SDK":/sdk -v "$KEYDIR":/keys:ro \
  -e ANDROID_HOME=/sdk -e FLEET_KEYSTORE=/keys/fleet.jks \
  -e FLEET_KEYSTORE_PASSWORD="$(cat "$KEYDIR/password.txt")" \
  -e GRADLE_USER_HOME=/sdk/.gradle \
  -w /src gradle:8.7-jdk17 bash -euc "
    if [ ! -x /sdk/cmdline-tools/latest/bin/sdkmanager ]; then
      echo 'downloading Android command-line tools (first build only)'
      curl -fsSL -o /tmp/ct.zip https://dl.google.com/android/repository/commandlinetools-linux-11076708_latest.zip
      mkdir -p /sdk/cmdline-tools && cd /sdk/cmdline-tools && unzip -q -o /tmp/ct.zip && rm -rf latest && mv cmdline-tools latest
    fi
    yes | /sdk/cmdline-tools/latest/bin/sdkmanager --licenses >/dev/null 2>&1 || true
    /sdk/cmdline-tools/latest/bin/sdkmanager 'platforms;android-34' 'build-tools;34.0.0' >/dev/null
    cd /src && gradle assembleRelease -PversionCode=$VC --no-daemon -q --warning-mode=none
  "
cp "$SRC/app/build/outputs/apk/release/app-release.apk" "$OUT"
echo "built $OUT (versionCode $VC)"
