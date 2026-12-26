/*
 * Copyright 2026 Arayuz
 * SPDX-License-Identifier: AGPL-3.0-only
 */

package eu.kanade.tachiyomi.extension.all.jiance

import kotlinx.coroutines.runBlocking
import org.junit.Assert.assertEquals
import org.junit.Assert.assertSame
import org.junit.Assert.assertThrows
import org.junit.Test
import java.io.IOException

class JianceCacheWaitTest {

    @Test
    fun ensurePageCacheReadyReturnsWhenProbeReady() = runBlocking {
        val calls = mutableListOf<String>()

        ensurePageCacheReady(
            probe = {
                calls += "probe"
                JiancePageProbeResult.Ready
            },
            delayMs = { throw AssertionError("就绪时不应延迟") },
        )

        assertEquals(listOf("probe"), calls)
    }

    @Test
    fun ensurePageCacheReadyRetriesAfterIntervalWhenNotReady() = runBlocking {
        val calls = mutableListOf<String>()
        val delays = mutableListOf<Long>()
        val probes = ArrayDeque(
            listOf(
                JiancePageProbeResult.NotReady,
                JiancePageProbeResult.Ready,
            ),
        )

        ensurePageCacheReady(
            probe = {
                calls += "probe"
                probes.removeFirst()
            },
            delayMs = { ms ->
                calls += "delay:$ms"
                delays += ms
            },
        )

        assertEquals(listOf("probe", "delay:5000", "probe"), calls)
        assertEquals(listOf(5000L), delays)
    }

    @Test
    fun ensurePageCacheReadyRepeatsIntervalForMultipleNotReady() = runBlocking {
        val calls = mutableListOf<String>()
        val delays = mutableListOf<Long>()
        val probes = ArrayDeque(
            listOf(
                JiancePageProbeResult.NotReady,
                JiancePageProbeResult.NotReady,
                JiancePageProbeResult.Ready,
            ),
        )

        ensurePageCacheReady(
            probe = {
                calls += "probe"
                probes.removeFirst()
            },
            delayMs = { ms ->
                calls += "delay:$ms"
                delays += ms
            },
        )

        assertEquals(listOf(5000L, 5000L), delays)
        assertEquals(
            listOf("probe", "delay:5000", "probe", "delay:5000", "probe"),
            calls,
        )
    }

    @Test
    fun ensurePageCacheReadyPropagatesProbeFailureUnchanged() {
        val failure = IOException("探测失败")
        val caught = assertThrows(IOException::class.java) {
            runBlocking {
                ensurePageCacheReady(
                    probe = { throw failure },
                    delayMs = { throw AssertionError("探测失败不应延迟") },
                )
            }
        }

        assertSame(failure, caught)
    }
}
