/*
 * Copyright 2026 Arayuz
 * SPDX-License-Identifier: AGPL-3.0-only
 */

package eu.kanade.tachiyomi.extension.all.jiance

import eu.kanade.tachiyomi.source.model.MangasPage
import eu.kanade.tachiyomi.source.model.SChapter
import eu.kanade.tachiyomi.source.model.SManga
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.longOrNull
import kotlinx.serialization.json.put
import java.util.UUID

/**
 * Jiance 卷数据到 Mihon 漫画与章节模型的映射。
 *
 * 能力：
 * - 将一卷映射为一个漫画条目，并按后端总数计算下一页。
 * - 用卷详情刷新漫画信息与标签分类。
 * - 从结构化 memo 读取卷身份并生成单个整卷章节。
 *
 * 契约：
 * - 业务卷 ID 只写入结构化 `memo.volume_id`，不从持久化 URL 反解。
 * - `url` 是由固定来源命名空间与卷 ID 生成的确定性不透明键；缩略图地址使用后端卷 ID 构造。
 * - 漫画标题取 `display_title`，描述仅呈现页数与内容格式；详情标签名去重后映射为 `genre`。
 * - 整卷章节携带 `volume_id` 与 `page_count`；失败卷不生成详情或章节，页数非正仅阻止章节生成。
 *
 * 边界：
 * - 不生成页阅读数据。
 */
internal object JianceMapper {

    /**
     * 将后端卷列表页转换为 Mihon 漫画页。
     *
     * 下一页判定只使用 `total`、0 基 `page` 与 `perPage`，不依赖本页条目是否满额。
     */
    fun toMangasPage(page: JianceVolumesPage, baseUrl: String): MangasPage {
        return MangasPage(
            mangas = page.items.map { volume -> volume.toManga(baseUrl) },
            hasNextPage = (page.page.toLong() + 1) * page.perPage < page.total,
        )
    }

    /**
     * 从结构化 memo 读取正整数卷 ID。
     *
     * 缺失、非数字、非正整数均显式失败，不从漫画 URL 反解身份。
     */
    fun volumeIdFromMemo(manga: SManga): Long {
        val value = manga.memo["volume_id"] as? JsonPrimitive
            ?: throw IllegalStateException(INVALID_VOLUME_ID_MESSAGE)
        if (value.isString) throw IllegalStateException(INVALID_VOLUME_ID_MESSAGE)
        val volumeId = value.longOrNull
            ?: throw IllegalStateException(INVALID_VOLUME_ID_MESSAGE)
        if (volumeId <= 0L) throw IllegalStateException(INVALID_VOLUME_ID_MESSAGE)
        return volumeId
    }

    /** 用有效卷详情刷新漫画展示字段与 memo，保留原 URL；描述仅含页数与内容格式，标签名去重后映射为分类。 */
    fun toMangaDetails(manga: SManga, volume: JianceVolume, baseUrl: String): SManga {
        requireValidVolume(volume, requirePageCount = false)
        return manga.apply {
            title = volume.displayTitle
            description = volume.clientDescription()
            thumbnail_url = "${baseUrl.trimEnd('/')}/api/volumes/${volume.id}/thumbnails/0"
            genre = volume.labels.map { it.name }.distinct().joinToString(", ").takeIf { it.isNotEmpty() }
            memo = buildJsonObject {
                put("volume_id", volume.id)
            }
            initialized = true
        }
    }

    /** 将有效卷详情映射为名为 Chapter 的单个整卷章节；失败卷或页数非正时显式失败。 */
    fun toVolumeChapter(volume: JianceVolume): SChapter {
        requireValidVolume(volume, requirePageCount = true)
        return SChapter.create().apply {
            name = "Chapter"
            chapter_number = 1f
            date_upload = 0L
            scanlator = null
            url = stableChapterKey(volume.id)
            memo = buildJsonObject {
                put("volume_id", volume.id)
                put("page_count", volume.pageCount)
            }
        }
    }

    private fun requireValidVolume(volume: JianceVolume, requirePageCount: Boolean) {
        if (volume.failed) {
            throw IllegalStateException(FAILED_VOLUME_MESSAGE)
        }
        if (requirePageCount && volume.pageCount <= 0) {
            throw IllegalStateException(INVALID_PAGE_COUNT_MESSAGE)
        }
    }

    private fun JianceVolume.toManga(baseUrl: String): SManga {
        return SManga.create().apply {
            url = stableVolumeKey(this@toManga)
            title = displayTitle
            description = clientDescription()
            thumbnail_url = "${baseUrl.trimEnd('/')}/api/volumes/$id/thumbnails/0"
            status = SManga.UNKNOWN
            genre = null
            memo = buildJsonObject {
                put("volume_id", id)
            }
        }
    }

    private fun JianceVolume.clientDescription(): String {
        val pageCountText = if (pageCount > 0) pageCount.toString() else "未索引"
        val formatText = when (sourceKind) {
            "folder" -> "文件夹"
            "zip" -> "ZIP 压缩包"
            "7z" -> "7Z 压缩包"
            "rar" -> "RAR 压缩包"
            else -> "未知格式"
        }
        return "页数：$pageCountText\n格式：$formatText"
    }

    /** 以固定 Jiance 来源命名空间与业务卷 ID 生成不透明持久化键，不承担身份反解职责。 */
    private fun stableVolumeKey(volume: JianceVolume): String {
        val identity = "jiance\u0000${volume.id}"
        return UUID.nameUUIDFromBytes(identity.toByteArray(Charsets.UTF_8)).toString()
    }

    private fun stableChapterKey(volumeId: Long): String {
        val identity = "jiance-chapter\u0000$volumeId"
        return UUID.nameUUIDFromBytes(identity.toByteArray(Charsets.UTF_8)).toString()
    }
}

private const val INVALID_VOLUME_ID_MESSAGE = "漫画记录中的 Jiance 卷 ID 缺失或无效"
private const val FAILED_VOLUME_MESSAGE = "Jiance 卷处理失败，无法用于详情或章节"
private const val INVALID_PAGE_COUNT_MESSAGE = "Jiance 卷页数无效，无法生成整卷章节"
