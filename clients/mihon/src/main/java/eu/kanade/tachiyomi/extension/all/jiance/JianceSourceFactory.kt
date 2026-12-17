/*
 * Copyright 2026 Arayuz
 * SPDX-License-Identifier: AGPL-3.0-only
 */

package eu.kanade.tachiyomi.extension.all.jiance

import eu.kanade.tachiyomi.source.Source
import eu.kanade.tachiyomi.source.SourceFactory

/**
 * Jiance 的 Mihon 扩展入口工厂。
 *
 * 能力：
 * - 向宿主注册 Jiance 漫画源。
 *
 * 边界：
 * - 当前已注册一个 Source；服务器地址、列表、详情、标签、整卷章节与页阅读已可用；下载由 Mihon 本地完成。
 */
class JianceSourceFactory : SourceFactory {
    override fun createSources(): List<Source> = listOf(JianceSource())
}
