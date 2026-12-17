#!/usr/bin/env bash
# Copyright 2026 Arayuz
# SPDX-License-Identifier: AGPL-3.0-only

set -euo pipefail

readonly IMAGE="docker.io/beevelop/android:v2026.03.1"
readonly MODULE_DIR="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)"
readonly WORKSPACE_ROOT="$(cd -- "${MODULE_DIR}/../.." && pwd)"
readonly BUILD_STATE_DIR="${WORKSPACE_ROOT}/.agent-workspace/mihon-build"
readonly GRADLE_CACHE_DIR="${BUILD_STATE_DIR}/gradle"
readonly ANDROID_USER_DIR="${BUILD_STATE_DIR}/android"
readonly SDK_LICENSES_DIR="${BUILD_STATE_DIR}/sdk-licenses"
readonly GRADLE_PROPERTIES="${MODULE_DIR}/gradle.properties"
readonly JIANCE_MIHON_VERSION="$(
    while IFS='=' read -r key value; do
        if [[ "${key}" == "JIANCE_MIHON_VERSION" ]]; then
            printf '%s\n' "${value}"
            break
        fi
    done < "${GRADLE_PROPERTIES}"
)"
readonly RELEASE_DIR="${WORKSPACE_ROOT}/release/mihon"
readonly APK_PATH="${MODULE_DIR}/build/outputs/apk/debug/jiance-mihon-debug.apk"
readonly RELEASE_APK_PATH="${RELEASE_DIR}/jiance-mihon-${JIANCE_MIHON_VERSION}-debug.apk"

if ! command -v docker; then
    printf '错误：未找到 docker，无法构建 Mihon 扩展。\n' >&2
    exit 1
fi

if ! docker image inspect "${IMAGE}" >/dev/null 2>&1; then
    printf '错误：镜像 %s 不存在。请先手动执行：docker pull %s\n' "${IMAGE}" "${IMAGE}" >&2
    exit 1
fi

mkdir -p "${GRADLE_CACHE_DIR}" "${ANDROID_USER_DIR}" "${SDK_LICENSES_DIR}"

docker run --rm \
    --pull=never \
    --interactive \
    --workdir /workspace \
    --env GRADLE_USER_HOME=/gradle-cache \
    --env ANDROID_USER_HOME=/android-home \
    --volume "${MODULE_DIR}:/workspace:Z" \
    --volume "${GRADLE_CACHE_DIR}:/gradle-cache:Z" \
    --volume "${ANDROID_USER_DIR}:/android-home:Z" \
    --volume "${SDK_LICENSES_DIR}:/opt/android/licenses:Z" \
    "${IMAGE}" \
    bash -c 'yes | sdkmanager --licenses --sdk_root="${ANDROID_SDK_ROOT}" && ./gradlew --no-daemon --console=plain --stacktrace testDebugUnitTest assembleDebug'

mkdir -p "${RELEASE_DIR}"
cp "${APK_PATH}" "${RELEASE_APK_PATH}"
printf 'Mihon debug APK: %s\n' "${RELEASE_APK_PATH}"
