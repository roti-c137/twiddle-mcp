#!/bin/bash
# Build the Android demo APK without Gradle (aapt2 + javac + d8 + apksigner)
# and install it on the running emulator/device.
set -euo pipefail
cd "$(dirname "$0")"

SDK="${ANDROID_HOME:-$HOME/Library/Android/sdk}"
BT="$SDK/build-tools/35.0.0"
PLATFORM="$SDK/platforms/android-34/android.jar"
OUT=build
mkdir -p "$OUT/classes"

# 1. Base APK from the manifest.
"$BT/aapt2" link -o "$OUT/base.apk" --manifest AndroidManifest.xml -I "$PLATFORM"

# 2. Compile and dex.
javac --release 11 -classpath "$PLATFORM" -d "$OUT/classes" MainActivity.java
"$BT/d8" --release --lib "$PLATFORM" --output "$OUT" $(find "$OUT/classes" -name '*.class')

# 3. Add classes.dex, align, sign with a throwaway debug key.
cp "$OUT/base.apk" "$OUT/unsigned.apk"
(cd "$OUT" && zip -q unsigned.apk classes.dex)
"$BT/zipalign" -f 4 "$OUT/unsigned.apk" "$OUT/aligned.apk"
KEYSTORE="$OUT/debug.keystore"
[ -f "$KEYSTORE" ] || keytool -genkeypair -keystore "$KEYSTORE" -storepass android \
  -alias androiddebugkey -keypass android -keyalg RSA -keysize 2048 -validity 10000 \
  -dname "CN=Android Debug,O=Android,C=US" 2>/dev/null
"$BT/apksigner" sign --ks "$KEYSTORE" --ks-pass pass:android \
  --out "$OUT/MobileVerifyDemo.apk" "$OUT/aligned.apk"

adb install -r "$OUT/MobileVerifyDemo.apk"
echo "Installed dev.mobileverify.demo — launch with: adb shell monkey -p dev.mobileverify.demo 1"
