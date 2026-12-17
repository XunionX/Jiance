/*
 * Copyright 2026 Arayuz
 * SPDX-License-Identifier: AGPL-3.0-only
 */

package eu.kanade.tachiyomi.extension.all.jiance

import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.booleanOrNull
import kotlinx.serialization.json.intOrNull
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.longOrNull
import java.io.IOException

/**
 * Jiance 卷列表与详情的线级数据模型及严格 JSON 解码。
 *
 * 能力：
 * - 承载卷条目、标签与卷列表分页。
 * - 共用卷条目与标签字段解码。
 *
 * 契约：
 * - 卷条目要求 `id`、`source_path`、`source_kind`、`display_title`、`page_count`、`indexed`、`failed` 与 `labels`。
 * - `labels` 每项要求 `id`、`type`、`name`、`disabled`，其中 `type` 对应线级 JSON 键名。
 * - 列表 `total` 使用 `Long` 承载。
 *
 * 边界：
 * - 不推断章节或页内容。
 */
internal data class JianceLabel(
    val id: Long,
    val type: String,
    val name: String,
    val disabled: Boolean,
)

internal data class JianceVolume(
    val id: Long,
    val sourcePath: String,
    val sourceKind: String,
    val displayTitle: String,
    val pageCount: Int,
    val indexed: Boolean,
    val failed: Boolean,
    val labels: List<JianceLabel>,
)

internal data class JianceVolumesPage(
    val items: List<JianceVolume>,
    val total: Long,
    val page: Int,
    val perPage: Int,
)

/**
 * 将卷列表响应 JSON 解码为线级数据。
 *
 * JSON 无效、必需字段缺失或字段类型错误时抛出 `IOException`，不以空列表表示失败。
 */
internal fun parseVolumesPage(body: String): JianceVolumesPage {
    val root = try {
        Json.parseToJsonElement(body).jsonObject
    } catch (e: Exception) {
        throw IOException(INVALID_LIST_JSON_MESSAGE, e)
    }

    val items = root.requiredArray("items").mapIndexed { index, element ->
        val item = element as? JsonObject ?: throw invalidField("items[$index]")
        parseVolumeItem(item)
    }

    return JianceVolumesPage(
        items = items,
        total = root.requiredLong("total"),
        page = root.requiredInt("page"),
        perPage = root.requiredInt("per_page"),
    )
}

/**
 * 将单卷详情响应 JSON 解码为线级数据。
 *
 * JSON 无效、必需字段缺失或字段类型错误时抛出 `IOException`，不以空值表示失败。
 */
internal fun parseVolume(body: String): JianceVolume {
    val root = try {
        Json.parseToJsonElement(body).jsonObject
    } catch (e: Exception) {
        throw IOException(INVALID_VOLUME_JSON_MESSAGE, e)
    }
    return parseVolumeItem(root)
}

private fun parseVolumeItem(item: JsonObject): JianceVolume {
    return JianceVolume(
        id = item.requiredLong("id"),
        sourcePath = item.requiredString("source_path"),
        sourceKind = item.requiredString("source_kind"),
        displayTitle = item.requiredString("display_title"),
        pageCount = item.requiredInt("page_count"),
        indexed = item.requiredBoolean("indexed"),
        failed = item.requiredBoolean("failed"),
        labels = item.requiredArray("labels").mapIndexed { index, element ->
            val label = element as? JsonObject ?: throw invalidField("labels[$index]")
            JianceLabel(
                id = label.requiredLong("id"),
                type = label.requiredString("type"),
                name = label.requiredString("name"),
                disabled = label.requiredBoolean("disabled"),
            )
        },
    )
}

private fun JsonObject.requiredString(key: String): String {
    val value = requiredPrimitive(key)
    if (!value.isString) throw invalidField(key)
    return value.content
}

private fun JsonObject.requiredLong(key: String): Long {
    val value = requiredPrimitive(key)
    if (value.isString) throw invalidField(key)
    return value.longOrNull ?: throw invalidField(key)
}

private fun JsonObject.requiredInt(key: String): Int {
    val value = requiredPrimitive(key)
    if (value.isString) throw invalidField(key)
    return value.intOrNull ?: throw invalidField(key)
}

private fun JsonObject.requiredBoolean(key: String): Boolean {
    val value = requiredPrimitive(key)
    if (value.isString) throw invalidField(key)
    return value.booleanOrNull ?: throw invalidField(key)
}

private fun JsonObject.requiredArray(key: String): JsonArray {
    return this[key] as? JsonArray ?: throw invalidField(key)
}

private fun JsonObject.requiredPrimitive(key: String): JsonPrimitive {
    return this[key] as? JsonPrimitive ?: throw invalidField(key)
}

private const val INVALID_LIST_JSON_MESSAGE = "Jiance 服务器返回的卷列表 JSON 无效"
private const val INVALID_VOLUME_JSON_MESSAGE = "Jiance 服务器返回的卷详情 JSON 无效"
private const val INVALID_FIELD_MESSAGE = "Jiance 服务器返回的卷字段无效"

private fun invalidField(key: String): IOException {
    return IOException("$INVALID_FIELD_MESSAGE：$key")
}
