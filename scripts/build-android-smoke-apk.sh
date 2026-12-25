#!/usr/bin/env bash
set -Eeuo pipefail

# Build a tiny, deterministic Android APK without Gradle or third-party app code.
# Requires Android SDK platform 35, build-tools 35.0.0 and NDK 27.2.12479018.
SDK_ROOT="${ANDROID_SDK_ROOT:-${ANDROID_HOME:-$HOME/Android/Sdk}}"
PLATFORM="$SDK_ROOT/platforms/android-35"
TOOLS="$SDK_ROOT/build-tools/35.0.0"
NDK="$SDK_ROOT/ndk/27.2.12479018"
CLANG="$NDK/toolchains/llvm/prebuilt/linux-x86_64/bin/clang"
for tool in "$PLATFORM/android.jar" "$TOOLS/aapt2" "$TOOLS/d8" "$TOOLS/zipalign" "$TOOLS/apksigner" "$CLANG"; do
  [[ -f "$tool" ]] || { echo "Missing Android SDK component: $tool" >&2; exit 2; }
done
command -v javac >/dev/null
command -v zip >/dev/null
WORK="$(mktemp -d)"
trap 'rm -rf "$WORK"' EXIT
PKG="org.runeverything.smoketest"
mkdir -p "$WORK/src/org/runeverything/smoketest" "$WORK/classes" "$WORK/dex" "$WORK/apk/lib/arm64-v8a"
cat > "$WORK/src/org/runeverything/smoketest/SmokeActivity.java" <<'JAVA'
package org.runeverything.smoketest;
import android.app.Activity;
import android.os.Bundle;
import android.graphics.Color;
import android.view.Gravity;
import android.widget.TextView;
import java.net.HttpURLConnection;
import java.net.URL;
public final class SmokeActivity extends Activity {
  private static native int nativeAbiValue();
  @Override public void onCreate(Bundle state) {
    super.onCreate(state);
    TextView view = new TextView(this);
    int nativeValue;
    try {
      System.loadLibrary("arm64probe");
      nativeValue = nativeAbiValue();
    } catch (UnsatisfiedLinkError error) {
      nativeValue = -1;
    }
    view.setText(nativeValue == 37 ? "ARM64 NATIVE OK · CHECKING HTTPS" : "ARM64 NATIVE LOAD FAILED");
    view.setTextColor(Color.WHITE);
    view.setBackgroundColor(Color.rgb(32, 32, 32));
    view.setTextSize(22);
    view.setGravity(Gravity.CENTER);
    setContentView(view);

    if (nativeValue == 37) {
      new Thread(() -> {
        HttpURLConnection connection = null;
        String status;
        try {
          connection = (HttpURLConnection) new URL("https://example.com/").openConnection();
          connection.setRequestMethod("GET");
          connection.setConnectTimeout(12000);
          connection.setReadTimeout(12000);
          int response = connection.getResponseCode();
          status = response >= 200 && response < 400
            ? "RUNEVERYTHING APK NETWORK OK"
            : "NETWORK HTTP STATUS " + response;
        } catch (Exception error) {
          status = "NETWORK FAILED: " + error.getClass().getSimpleName();
        } finally {
          if (connection != null) connection.disconnect();
        }
        final String result = status;
        view.post(() -> view.setText(result));
      }, "RunEverything-Network-Smoke").start();
    }
  }
}
JAVA
cat > "$WORK/AndroidManifest.xml" <<'XML'
<manifest xmlns:android="http://schemas.android.com/apk/res/android" package="org.runeverything.smoketest">
  <uses-permission android:name="android.permission.INTERNET"/>
  <uses-sdk android:minSdkVersion="23" android:targetSdkVersion="28"/>
  <application android:label="RunEverything Smoke Test" android:theme="@android:style/Theme.Material.NoActionBar">
    <activity android:name=".SmokeActivity" android:exported="true">
      <intent-filter>
        <action android:name="android.intent.action.MAIN"/>
        <category android:name="android.intent.category.LAUNCHER"/>
      </intent-filter>
    </activity>
  </application>
</manifest>
XML
cat > "$WORK/smoke.c" <<'C'
typedef void *JNIEnv;
typedef void *jobject;
__attribute__((visibility("default")))
int Java_org_runeverything_smoketest_SmokeActivity_nativeAbiValue(JNIEnv *env, jobject self) {
  return 37;
}
C
"$CLANG" --target=aarch64-linux-android26 -fPIC -shared -nostdlib -fno-stack-protector \
  -Wl,-soname,libarm64probe.so -Wl,-z,max-page-size=16384 \
  "$WORK/smoke.c" -o "$WORK/apk/lib/arm64-v8a/libarm64probe.so"
javac -source 8 -target 8 -classpath "$PLATFORM/android.jar" -d "$WORK/classes" "$WORK/src/org/runeverything/smoketest/SmokeActivity.java"
"$TOOLS/d8" --lib "$PLATFORM/android.jar" --output "$WORK/dex" "$WORK/classes/org/runeverything/smoketest/SmokeActivity.class"
"$TOOLS/aapt2" link -o "$WORK/unsigned.apk" --manifest "$WORK/AndroidManifest.xml" -I "$PLATFORM/android.jar" --min-sdk-version 23 --target-sdk-version 28
(
  cd "$WORK/apk"
  unzip -q "$WORK/unsigned.apk"
  cp "$WORK/dex/classes.dex" .
  zip -q -r "$WORK/unsigned-with-dex.apk" .
)
"$TOOLS/zipalign" -f 4 "$WORK/unsigned-with-dex.apk" "$WORK/aligned.apk"
keytool -genkeypair -keystore "$WORK/smoke.keystore" -storepass changeit -keypass changeit -alias smoke -dname "CN=RunEverything Smoke Test" -keyalg RSA -keysize 2048 -validity 2 >/dev/null 2>&1
"$TOOLS/apksigner" sign --ks "$WORK/smoke.keystore" --ks-pass pass:changeit --key-pass pass:changeit --out "$1" "$WORK/aligned.apk"
"$TOOLS/apksigner" verify "$1"
echo "Built signed smoke APK: $1"
