plugins {
    alias(libs.plugins.android.application) apply false
    id("com.android.test") version libs.versions.agp.get() apply false
    alias(libs.plugins.kotlin.android) apply false
    alias(libs.plugins.kotlin.compose) apply false
    alias(libs.plugins.google.services) apply false
    alias(libs.plugins.ksp) apply false
}
