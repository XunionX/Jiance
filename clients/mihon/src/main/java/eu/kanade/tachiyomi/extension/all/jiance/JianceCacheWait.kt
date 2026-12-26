/*
 * Copyright 2026 Arayuz
 * SPDX-License-Identifier: AGPL-3.0-only
 */

package eu.kanade.tachiyomi.extension.all.jiance

/**
 * 卷压缩缓存就绪等待。
 *
 * 能力：
 * - 探测卷首页是否就绪；未就绪时按固定间隔重试探测，直到就绪。
 *
 * 契约：
 * - 重试间隔固定为 `PAGE_RETRY_INTERVAL_MS`，不设总等待上限。
 * - 探测与延迟经调用方注入的协作者执行，异常原样传播。
 *
 * 边界：
 * - 不自行发起 HTTP 请求，不读取真实时钟，不持有跨调用的等待状态。
 */
internal const val PAGE_RETRY_INTERVAL_MS = 5000L

/**
 * 确保卷压缩缓存就绪后返回。
 *
 * 探测就绪即返回；未就绪时按固定间隔延迟后继续探测。协作者抛出的异常原样传播。
 */
internal suspend fun ensurePageCacheReady(
    probe: suspend () -> JiancePageProbeResult,
    delayMs: suspend (Long) -> Unit,
) {
    while (true) {
        when (probe()) {
            JiancePageProbeResult.Ready -> return
            JiancePageProbeResult.NotReady -> delayMs(PAGE_RETRY_INTERVAL_MS)
        }
    }
}
