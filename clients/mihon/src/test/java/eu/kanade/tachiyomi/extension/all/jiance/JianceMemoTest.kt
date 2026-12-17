/*
 * Copyright 2026 Arayuz
 * SPDX-License-Identifier: AGPL-3.0-only
 */

package eu.kanade.tachiyomi.extension.all.jiance

import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import org.junit.Assert.assertEquals
import org.junit.Assert.assertThrows
import org.junit.Test

class JianceMemoTest {

    @Test
    fun parseChapterIdentityReturnsVolumeIdAndPageCountForPositiveNumbers() {
        val memo = JsonObject(
            mapOf(
                "volume_id" to JsonPrimitive(42L),
                "page_count" to JsonPrimitive(120),
            ),
        )

        val identity = parseChapterIdentity(memo)

        assertEquals(42L, identity.volumeId)
        assertEquals(120, identity.pageCount)
    }

    @Test
    fun parseChapterIdentityRejectsMissingVolumeId() {
        val memo = JsonObject(
            mapOf("page_count" to JsonPrimitive(120)),
        )

        assertThrows(IllegalStateException::class.java) {
            parseChapterIdentity(memo)
        }
    }

    @Test
    fun parseChapterIdentityRejectsStringVolumeId() {
        val memo = JsonObject(
            mapOf(
                "volume_id" to JsonPrimitive("42"),
                "page_count" to JsonPrimitive(120),
            ),
        )

        assertThrows(IllegalStateException::class.java) {
            parseChapterIdentity(memo)
        }
    }

    @Test
    fun parseChapterIdentityRejectsZeroVolumeId() {
        val memo = JsonObject(
            mapOf(
                "volume_id" to JsonPrimitive(0L),
                "page_count" to JsonPrimitive(120),
            ),
        )

        assertThrows(IllegalStateException::class.java) {
            parseChapterIdentity(memo)
        }
    }

    @Test
    fun parseChapterIdentityRejectsNegativeVolumeId() {
        val memo = JsonObject(
            mapOf(
                "volume_id" to JsonPrimitive(-1L),
                "page_count" to JsonPrimitive(120),
            ),
        )

        assertThrows(IllegalStateException::class.java) {
            parseChapterIdentity(memo)
        }
    }

    @Test
    fun parseChapterIdentityRejectsMissingPageCount() {
        val memo = JsonObject(
            mapOf("volume_id" to JsonPrimitive(42L)),
        )

        assertThrows(IllegalStateException::class.java) {
            parseChapterIdentity(memo)
        }
    }

    @Test
    fun parseChapterIdentityRejectsStringPageCount() {
        val memo = JsonObject(
            mapOf(
                "volume_id" to JsonPrimitive(42L),
                "page_count" to JsonPrimitive("120"),
            ),
        )

        assertThrows(IllegalStateException::class.java) {
            parseChapterIdentity(memo)
        }
    }

    @Test
    fun parseChapterIdentityRejectsZeroPageCount() {
        val memo = JsonObject(
            mapOf(
                "volume_id" to JsonPrimitive(42L),
                "page_count" to JsonPrimitive(0),
            ),
        )

        assertThrows(IllegalStateException::class.java) {
            parseChapterIdentity(memo)
        }
    }

    @Test
    fun parseChapterIdentityRejectsNegativePageCount() {
        val memo = JsonObject(
            mapOf(
                "volume_id" to JsonPrimitive(42L),
                "page_count" to JsonPrimitive(-1),
            ),
        )

        assertThrows(IllegalStateException::class.java) {
            parseChapterIdentity(memo)
        }
    }
}
