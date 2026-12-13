package com.app.syncshot.benchmark

import androidx.benchmark.macro.CompilationMode
import androidx.benchmark.macro.FrameTimingMetric
import androidx.benchmark.macro.MacrobenchmarkScope
import androidx.benchmark.macro.StartupMode
import androidx.benchmark.macro.StartupTimingMetric
import androidx.benchmark.macro.junit4.BaselineProfileRule
import androidx.benchmark.macro.junit4.MacrobenchmarkRule
import androidx.test.uiautomator.By
import androidx.test.uiautomator.Direction
import androidx.test.uiautomator.Until
import org.junit.Rule
import org.junit.Test

private const val PACKAGE = "com.app.syncshot"
private val grid = By.res("screenshots_grid")
private val tile = By.res("screenshot_tile")
private val viewer = By.res("screenshot_viewer")

class SyncShotBenchmark {
    @get:Rule val benchmark = MacrobenchmarkRule()

    @Test fun coldLaunch() = benchmark.measureRepeated(
        packageName = PACKAGE,
        metrics = listOf(StartupTimingMetric()),
        compilationMode = CompilationMode.DEFAULT,
        startupMode = StartupMode.COLD,
        iterations = 8,
        setupBlock = { pressHome() },
    ) {
        startActivityAndWait()
    }

    @Test fun warmLaunch() = benchmark.measureRepeated(
        packageName = PACKAGE,
        metrics = listOf(StartupTimingMetric()),
        startupMode = StartupMode.WARM,
        iterations = 8,
        setupBlock = { pressHome() },
    ) {
        startActivityAndWait()
    }

    @Test fun scrollAndPreview() = benchmark.measureRepeated(
        packageName = PACKAGE,
        metrics = listOf(FrameTimingMetric()),
        iterations = 8,
        setupBlock = {
            pressHome()
            startActivityAndWait()
            awaitGallery()
        },
    ) {
        browseGallery()
    }
}

class SyncShotBaselineProfile {
    @get:Rule val profile = BaselineProfileRule()

    @Test fun launchAndBrowse() = profile.collect(packageName = PACKAGE, includeInStartupProfile = true) {
        pressHome()
        startActivityAndWait()
        awaitGallery()
        browseGallery()
    }
}

private fun MacrobenchmarkScope.awaitGallery() {
    check(device.wait(Until.hasObject(tile), 15_000)) {
        "Sign in to the benchmark build and load a gallery with screenshots before running this test."
    }
}

private fun MacrobenchmarkScope.browseGallery() {
    val gallery = device.findObject(grid) ?: error("The screenshot grid is missing")
    gallery.setGestureMargin(device.displayWidth / 5)
    gallery.fling(Direction.DOWN)
    device.waitForIdle()
    (device.findObject(tile) ?: error("No screenshot tile is visible")).click()
    check(device.wait(Until.hasObject(viewer), 5_000)) { "The screenshot preview did not open" }
    device.pressBack()
    check(device.wait(Until.hasObject(grid), 5_000)) { "The screenshot grid did not reopen" }
}
