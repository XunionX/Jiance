/*
 * Copyright 2026 Arayuz
 * SPDX-License-Identifier: AGPL-3.0-only
 */

buildscript {
    repositories {
        maven("https://maven.aliyun.com/repository/google") {
            content {
                includeGroupByRegex("^com\\.android(\\..*)?$")
                includeGroupByRegex("^androidx(\\..*)?$")
            }
        }
        google {
            content {
                includeGroupByRegex("^com\\.android(\\..*)?$")
                includeGroupByRegex("^androidx(\\..*)?$")
            }
        }
        maven("https://maven.aliyun.com/repository/public")
        mavenCentral()
    }
    dependencies {
        classpath(libs.kotlin.gradle)
    }
}

plugins {
    alias(libs.plugins.android.application)
}

val mihonVersion = providers.gradleProperty("JIANCE_MIHON_VERSION").orNull
    ?: error("JIANCE_MIHON_VERSION must be defined in gradle.properties")

val mihonSemver = Regex("""^(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)$""")
    .matchEntire(mihonVersion)
    ?: error("JIANCE_MIHON_VERSION must be major.minor.patch: $mihonVersion")

val (major, minor, patch) = mihonSemver.destructured
val mihonVersionCode = (
    major.toLong() * 1_000_000 +
        minor.toLong() * 1_000 +
        patch.toLong()
    )
    .also { versionCode ->
        require(versionCode <= Int.MAX_VALUE) {
            "JIANCE_MIHON_VERSION produces an invalid Android versionCode: $versionCode"
        }
    }
    .toInt()

val releaseBuildRequested = gradle.startParameter.taskNames.any { it.contains("Release") }
val mihonSigningEnv = mapOf(
    "MIHON_KEYSTORE_PATH" to providers.environmentVariable("MIHON_KEYSTORE_PATH").orNull,
    "MIHON_KEYSTORE_PASSWORD" to providers.environmentVariable("MIHON_KEYSTORE_PASSWORD").orNull,
    "MIHON_KEY_ALIAS" to providers.environmentVariable("MIHON_KEY_ALIAS").orNull,
    "MIHON_KEY_PASSWORD" to providers.environmentVariable("MIHON_KEY_PASSWORD").orNull,
)
val missingMihonSigningEnv =
    if (releaseBuildRequested) {
        mihonSigningEnv.filterValues { it.isNullOrBlank() }.keys
    } else {
        emptySet()
    }
if (missingMihonSigningEnv.isNotEmpty()) {
    error("Missing Mihon release signing environment variables: ${missingMihonSigningEnv.joinToString(", ")}")
}

android {
    namespace = "eu.kanade.tachiyomi.extension.all.jiance"
    compileSdk = 36

    defaultConfig {
        applicationId = "eu.kanade.tachiyomi.extension.all.jiance"
        minSdk = 26
        targetSdk = 36
        versionCode = mihonVersionCode
        versionName = mihonVersion
    }

    signingConfigs {
        if (releaseBuildRequested) {
            create("release") {
                storeFile = file(mihonSigningEnv.getValue("MIHON_KEYSTORE_PATH")!!)
                storePassword = mihonSigningEnv.getValue("MIHON_KEYSTORE_PASSWORD")
                keyAlias = mihonSigningEnv.getValue("MIHON_KEY_ALIAS")
                keyPassword = mihonSigningEnv.getValue("MIHON_KEY_PASSWORD")
            }
        }
    }

    buildTypes {
        release {
            if (releaseBuildRequested) {
                signingConfig = signingConfigs.getByName("release")
            }
            isMinifyEnabled = false
        }
    }

    buildFeatures {
        buildConfig = false
    }

    compileOptions {
        sourceCompatibility = JavaVersion.VERSION_17
        targetCompatibility = JavaVersion.VERSION_17
    }
}

dependencies {
    compileOnly(libs.kotlin.stdlib)
    compileOnly("com.github.mihonapp:tachiyomix:1.6.0")
    compileOnly("uy.kohesive.injekt:injekt-core:1.16.1")
    compileOnly("uy.kohesive.injekt:injekt-api:1.16.1")
    compileOnly("com.squareup.okhttp3:okhttp:5.4.0")
    compileOnly("org.jetbrains.kotlinx:kotlinx-coroutines-core:1.11.0")
    compileOnly("org.jetbrains.kotlinx:kotlinx-serialization-json:1.11.0")
    compileOnly("androidx.preference:preference:1.2.1")
    testImplementation("junit:junit:4.13.2")
    testImplementation("org.jetbrains.kotlinx:kotlinx-coroutines-core:1.11.0")
    testImplementation("org.jetbrains.kotlinx:kotlinx-serialization-json:1.11.0")
}
