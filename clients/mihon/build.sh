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
readonly BUILD_MODE="${1:-debug}"

case "${BUILD_MODE}" in
    debug)
        GRADLE_TASKS="testDebugUnitTest assembleDebug"
        APK_PATH="${MODULE_DIR}/build/outputs/apk/debug/jiance-mihon-debug.apk"
        ;;
    release)
        GRADLE_TASKS="testDebugUnitTest assembleRelease"
        APK_PATH="${MODULE_DIR}/build/outputs/apk/release/jiance-mihon-release.apk"
        ;;
    *)
        printf '错误：未知构建模式：%s（可选 debug / release）。\n' "${BUILD_MODE}" >&2
        exit 1
        ;;
esac

if ! command -v docker; then
    printf '错误：未找到 docker，无法构建 Mihon 扩展。\n' >&2
    exit 1
fi

if ! docker image inspect "${IMAGE}" >/dev/null 2>&1; then
    printf '错误：镜像 %s 不存在。请先手动执行：docker pull %s\n' "${IMAGE}" "${IMAGE}" >&2
    exit 1
fi

DOCKER_ARGS=(
    --rm
    --pull=never
    --interactive
    --workdir /workspace
    --env GRADLE_USER_HOME=/gradle-cache
    --env ANDROID_USER_HOME=/android-home
    --env MIHON_GRADLE_TASKS="${GRADLE_TASKS}"
    --volume "${MODULE_DIR}:/workspace:Z"
    --volume "${GRADLE_CACHE_DIR}:/gradle-cache:Z"
    --volume "${ANDROID_USER_DIR}:/android-home:Z"
    --volume "${SDK_LICENSES_DIR}:/opt/android/licenses:Z"
)

if [[ "${BUILD_MODE}" == "release" ]]; then
    MISSING_SIGNING_VARS=""
    for var_name in MIHON_KEYSTORE_PATH MIHON_KEYSTORE_PASSWORD MIHON_KEY_ALIAS MIHON_KEY_PASSWORD; do
        if [[ -z "${!var_name:-}" ]]; then
            MISSING_SIGNING_VARS="${MISSING_SIGNING_VARS:+${MISSING_SIGNING_VARS} }${var_name}"
        fi
    done
    if [[ -n "${MISSING_SIGNING_VARS}" ]]; then
        printf '错误：缺少签名凭据环境变量：%s。请在仓库根 .env 或进程环境中配置。\n' "${MISSING_SIGNING_VARS}" >&2
        exit 1
    fi

    if [[ ! -f "${MIHON_KEYSTORE_PATH}" ]]; then
        printf '错误：keystore 文件不存在：%s（MIHON_KEYSTORE_PATH）。\n' "${MIHON_KEYSTORE_PATH}" >&2
        exit 1
    fi

    DOCKER_ARGS+=(
        --volume "${MIHON_KEYSTORE_PATH}:/keystore.jks:ro"
        --env MIHON_KEYSTORE_PATH=/keystore.jks
        --env MIHON_KEYSTORE_PASSWORD
        --env MIHON_KEY_ALIAS
        --env MIHON_KEY_PASSWORD
    )
fi

mkdir -p "${GRADLE_CACHE_DIR}" "${ANDROID_USER_DIR}" "${SDK_LICENSES_DIR}"

docker run "${DOCKER_ARGS[@]}" \
    "${IMAGE}" \
    bash -c 'yes | sdkmanager --licenses --sdk_root="${ANDROID_SDK_ROOT}" && ./gradlew --no-daemon --console=plain --stacktrace ${MIHON_GRADLE_TASKS}'

if [[ "${BUILD_MODE}" == "release" ]]; then
    mkdir -p "${RELEASE_DIR}"
    RELEASE_APK_PATH="${RELEASE_DIR}/jiance-mihon-${JIANCE_MIHON_VERSION}.apk"
    cp "${APK_PATH}" "${RELEASE_APK_PATH}"
    printf 'Mihon release APK: %s\n' "${RELEASE_APK_PATH}"
else
    printf 'Mihon debug APK: %s\n' "${APK_PATH}"
fi
