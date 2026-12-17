/*
 * Copyright 2026 Arayuz
 * SPDX-License-Identifier: AGPL-3.0-only
 */

package eu.kanade.tachiyomi.extension.all.jiance

import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.intOrNull
import kotlinx.serialization.json.longOrNull

/**
 * Jiance 章节 memo 身份解析。
 *
 * 能力：
 * - 从结构化章节 memo 读取卷 ID 与总页数。
 *
 * 契约：
 * - `volume_id` 与 `page_count` 必须为 JSON 数字，且分别为正整数。
 * - 字段缺失、类型错误、非数字或非正数时抛出中文 `IllegalStateException`。
 *
 * 边界：
 * - 仅解析 JSON 与 Kotlin 基础类型，不依赖 Mihon 宿主模型。
 */
internal data class JianceChapterIdentity(
    val volumeId: Long,
    val pageCount: Int,
)

/**
 * 解析整卷章节的卷 ID 与页数。
 *
 * 任一必需字段缺失、非 JSON 数字或不是正整数时显式失败。
 */
internal fun parseChapterIdentity(memo: JsonObject): JianceChapterIdentity {
    val volumeId = memo.requiredPositiveLong(
        key = "volume_id",
        message = INVALID_VOLUME_ID_MESSAGE,
    )
    val pageCount = memo.requiredPositiveInt(
        key = "page_count",
        message = INVALID_PAGE_COUNT_MESSAGE,
    )
    return JianceChapterIdentity(volumeId = volumeId, pageCount = pageCount)
}

private fun JsonObject.requiredPositiveLong(key: String, message: String): Long {
    val value = this[key] as? JsonPrimitive ?: throw IllegalStateException(message)
    if (value.isString) throw IllegalStateException(message)
    return value.longOrNull?.takeIf { it > 0L } ?: throw IllegalStateException(message)
}

private fun JsonObject.requiredPositiveInt(key: String, message: String): Int {
    val value = this[key] as? JsonPrimitive ?: throw IllegalStateException(message)
    if (value.isString) throw IllegalStateException(message)
    return value.intOrNull?.takeIf { it > 0 } ?: throw IllegalStateException(message)
}

private const val INVALID_VOLUME_ID_MESSAGE = "章节 memo 中的 volume_id 缺失或不是正整数"
private const val INVALID_PAGE_COUNT_MESSAGE = "章节 memo 中的 page_count 缺失或不是正整数"
