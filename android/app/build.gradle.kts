plugins {
    alias(libs.plugins.android.application)
}

android {
    namespace = "io.github.shuymn.chaldea"
    compileSdk = 35

    defaultConfig {
        applicationId = "io.github.shuymn.chaldea"
        minSdk = 29
        targetSdk = 35
        versionCode = 1
        versionName = "0.1.0"
    }

    compileOptions {
        sourceCompatibility = JavaVersion.VERSION_21
        targetCompatibility = JavaVersion.VERSION_21
    }

    lint {
        disable += setOf("GradleDependency", "NewerVersionAvailable", "ObsoleteLintCustomCheck", "OldTargetApi")
        warningsAsErrors = true
    }

    testOptions {
        unitTests.isIncludeAndroidResources = true
    }
}

kotlin {
    compilerOptions {
        allWarningsAsErrors = true
    }
}

tasks.withType<Test>().configureEach {
    val sources =
        fileTree(rootDir.parentFile) { include("go.mod", "go.sum", "cmd/**", "internal/**", "web/embed.go", "web/dist/**") }
    inputs.files(providers.environmentVariable("CHALDEA_BIN").orNull ?: sources)
}

dependencies {
    implementation(libs.activity)
    implementation(libs.camera.camera2)
    implementation(libs.camera.lifecycle)
    implementation(libs.camera.view)
    implementation(libs.core)
    implementation(libs.okhttp)
    implementation(libs.webkit)
    implementation(libs.zxing)

    testImplementation(libs.junit)
    testImplementation(libs.mockwebserver)
    testImplementation(libs.okhttp.tls)
    testImplementation(libs.robolectric)
}
