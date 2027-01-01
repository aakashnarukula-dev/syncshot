#!/bin/bash
# Run from the release Mac. Nothing here can publish or send notifications.
set -euo pipefail
cd "$(dirname "$0")/.."
export DEVELOPER_DIR=/Library/Developer/CommandLineTools
export ANDROID_HOME="${ANDROID_HOME:-${ANDROID_SDK_ROOT:-$HOME/Library/Android/sdk}}"
export JAVA_HOME="${SYNCSHOT_ANDROID_JAVA_HOME:-/opt/homebrew/opt/openjdk@17/libexec/openjdk.jdk/Contents/Home}"
rules_java="${SYNCSHOT_RULES_JAVA_HOME:-/opt/homebrew/opt/openjdk@25/libexec/openjdk.jdk/Contents/Home}"
export PATH="$JAVA_HOME/bin:$ANDROID_HOME/platform-tools:$PATH"
export CARGO_BUILD_JOBS="${CARGO_BUILD_JOBS:-3}" NEXT_TELEMETRY_DISABLED=1
for tool in "$DEVELOPER_DIR/usr/bin/clang" "$JAVA_HOME/bin/java" "$rules_java/bin/java" "$ANDROID_HOME/platform-tools/adb"; do
  [[ -x "$tool" ]] || { echo "Missing release tool: $tool" >&2; exit 1; }
done
command -v firebase >/dev/null
if [[ "${1:-}" == "--android-only" ]]; then
  python3 -B -m unittest discover -s scripts/tests -v
  python3 -B -m unittest discover -s android/tests -v
  (cd android && ./gradlew --no-daemon --max-workers=2 testDebugUnitTest lintDebug assembleRelease)
  pnpm --dir syncshot-landing install --frozen-lockfile
  pnpm --dir syncshot-landing build
  exit 0
fi
./scripts/check-apple-silicon.sh
tmp=$(mktemp -d)
trap 'rm -rf -- "$tmp"' EXIT
for test in rail_position rail_hover rail_render staged_drag; do
  xcrun clang -O2 -fobjc-arc -framework AppKit -framework WebKit -framework QuartzCore -framework Metal "src-tauri/tests/$test.m" -o "$tmp/$test"
  "$tmp/$test" dist/assets/*.css
done
xcrun clang -O2 -fobjc-arc -framework AppKit -framework ScreenCaptureKit -framework ImageIO \
  src-tauri/tests/fullscreen_lookup.m -o "$tmp/fullscreen_lookup"
"$tmp/fullscreen_lookup"
pnpm tauri build --bundles app --target aarch64-apple-darwin -- --locked
python3 -B -m unittest discover -s scripts/tests -v
python3 -B -m unittest discover -s android/tests -v
(cd android && ./gradlew --no-daemon --max-workers=2 assembleDebug testDebugUnitTest assembleRelease)
pnpm --dir syncshot-landing install --frozen-lockfile
pnpm --dir syncshot-landing build
npm ci --prefix firebase/functions
npm --prefix firebase/functions run build
node --test firebase/functions/access.test.cjs firebase/scripts/storage-access.test.mjs
(
  cd firebase
  export JAVA_HOME="$rules_java" PATH="$rules_java/bin:$PATH"
  firebase emulators:exec --project demo-syncshot --config emulators.test.json --only firestore,storage 'node --test rules.test.mjs'
)
