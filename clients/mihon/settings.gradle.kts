/*
 * Copyright 2026 Arayuz
 * SPDX-License-Identifier: AGPL-3.0-only
 */

pluginManagement {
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
        gradlePluginPortal()
    }
}

dependencyResolutionManagement {
    @Suppress("UnstableApiUsage")
    repositoriesMode.set(RepositoriesMode.FAIL_ON_PROJECT_REPOS)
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
        maven("https://www.jitpack.io") {
            content {
                includeGroup("com.github.mihonapp")
            }
        }
        maven("https://maven.aliyun.com/repository/public")
        mavenCentral()
    }
}

rootProject.name = "jiance-mihon"
