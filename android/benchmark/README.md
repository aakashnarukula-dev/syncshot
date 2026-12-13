# SyncShot Android performance checks

Use a physical phone with API 33 or newer for performance or profile comparison. The benchmark variant is release-optimized and uses local debug signing. Use a test phone that can install that variant and sign in with a SyncShot account with enough screenshots to scroll.

From `android/`, install the variant, then sign in and open the gallery before running the suite:

```sh
./gradlew :app:installBenchmark
./gradlew :benchmark:connectedBenchmarkAndroidTest \
  -Pandroid.testInstrumentationRunnerArguments.class=com.app.syncshot.benchmark.SyncShotBenchmark
```

The suite captures cold-launch and warm-launch display timing, plus frame timing for scrolling, opening a screenshot, and returning to the gallery. Compare before and after on the same device, gallery, and refresh rate. Use the JSON and Perfetto traces in the connected-test outputs. Check time to full display and p95 frame overruns. Use `adb shell dumpsys meminfo com.app.syncshot` to compare idle memory and memory during a burst of high-resolution transfers.

To generate the app-specific profile, install the non-obfuscated profile variant. Sign in and open a gallery with screenshots if needed before running the generator:

```sh
./gradlew :app:installBaselineProfile
./gradlew :benchmark:connectedBaselineProfileAndroidTest \
  -Pandroid.testInstrumentationRunnerArguments.class=com.app.syncshot.benchmark.SyncShotBaselineProfile
```

Copy the resulting Baseline Profile to `app/src/main/baseline-prof.txt`. Build the benchmark variant with and without that profile on the same device to measure its effect.
