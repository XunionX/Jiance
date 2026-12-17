/*
 * Copyright 2026 Arayuz
 * SPDX-License-Identifier: AGPL-3.0-only
 */

package eu.kanade.tachiyomi.extension.all.jiance

import org.junit.Assert.assertEquals
import org.junit.Assert.assertThrows
import org.junit.Test
import java.io.IOException

class JianceDtoTest {

    @Test
    fun parseVolumesPageDecodesItemsPaginationAndLongTotal() {
        val body = """
            {
              "items": [
                {
                  "id": 42,
                  "source_path": "/library/卷一",
                  "source_kind": "folder",
                  "display_title": "卷一",
                  "page_count": 120,
                  "indexed": true,
                  "failed": false,
                  "labels": [
                    {
                      "id": 7,
                      "type": "artist",
                      "name": "作者",
                      "disabled": false
                    }
                  ]
                }
              ],
              "total": 4294967296,
              "page": 2,
              "per_page": 24
            }
        """.trimIndent()

        val page = parseVolumesPage(body)

        assertEquals(4294967296L, page.total)
        assertEquals(2, page.page)
        assertEquals(24, page.perPage)
        assertEquals(1, page.items.size)

        val volume = page.items.single()
        assertEquals(42L, volume.id)
        assertEquals("/library/卷一", volume.sourcePath)
        assertEquals("folder", volume.sourceKind)
        assertEquals("卷一", volume.displayTitle)
        assertEquals(120, volume.pageCount)
        assertEquals(true, volume.indexed)
        assertEquals(false, volume.failed)

        val label = volume.labels.single()
        assertEquals(7L, label.id)
        assertEquals("artist", label.type)
        assertEquals("作者", label.name)
        assertEquals(false, label.disabled)
    }

    @Test
    fun parseVolumeDecodesVolumeAndLabels() {
        val body = """
            {
              "id": 84,
              "source_path": "/library/卷二.zip",
              "source_kind": "zip",
              "display_title": "卷二",
              "page_count": 96,
              "indexed": true,
              "failed": true,
              "labels": [
                {
                  "id": 8,
                  "type": "tag",
                  "name": "连载",
                  "disabled": false
                },
                {
                  "id": 9,
                  "type": "copyright",
                  "name": "已下架",
                  "disabled": true
                }
              ]
            }
        """.trimIndent()

        val volume = parseVolume(body)

        assertEquals(84L, volume.id)
        assertEquals("/library/卷二.zip", volume.sourcePath)
        assertEquals("zip", volume.sourceKind)
        assertEquals("卷二", volume.displayTitle)
        assertEquals(96, volume.pageCount)
        assertEquals(true, volume.indexed)
        assertEquals(true, volume.failed)
        assertEquals(2, volume.labels.size)

        val tag = volume.labels[0]
        assertEquals(8L, tag.id)
        assertEquals("tag", tag.type)
        assertEquals("连载", tag.name)
        assertEquals(false, tag.disabled)

        val copyright = volume.labels[1]
        assertEquals(9L, copyright.id)
        assertEquals("copyright", copyright.type)
        assertEquals("已下架", copyright.name)
        assertEquals(true, copyright.disabled)
    }

    @Test
    fun parseVolumesPageRejectsInvalidJson() {
        assertThrows(IOException::class.java) {
            parseVolumesPage("{")
        }
    }

    @Test
    fun parseVolumeRejectsInvalidJson() {
        assertThrows(IOException::class.java) {
            parseVolume("[")
        }
    }

    @Test
    fun parseVolumesPageRejectsMissingRequiredField() {
        val body = """
            {
              "items": [],
              "page": 0,
              "per_page": 24
            }
        """.trimIndent()

        assertThrows(IOException::class.java) {
            parseVolumesPage(body)
        }
    }

    @Test
    fun parseVolumeRejectsMissingRequiredLabelField() {
        val body = """
            {
              "id": 42,
              "source_path": "/library/卷一",
              "source_kind": "folder",
              "display_title": "卷一",
              "page_count": 120,
              "indexed": true,
              "failed": false,
              "labels": [
                {
                  "id": 7,
                  "type": "tag",
                  "name": "标签"
                }
              ]
            }
        """.trimIndent()

        assertThrows(IOException::class.java) {
            parseVolume(body)
        }
    }

    @Test
    fun parseVolumesPageRejectsWrongFieldType() {
        val body = """
            {
              "items": [],
              "total": "4294967296",
              "page": 0,
              "per_page": 24
            }
        """.trimIndent()

        assertThrows(IOException::class.java) {
            parseVolumesPage(body)
        }
    }

    @Test
    fun parseVolumeRejectsWrongLabelFieldType() {
        val body = """
            {
              "id": 42,
              "source_path": "/library/卷一",
              "source_kind": "folder",
              "display_title": "卷一",
              "page_count": 120,
              "indexed": true,
              "failed": false,
              "labels": [
                {
                  "id": 7,
                  "type": "tag",
                  "name": "标签",
                  "disabled": "false"
                }
              ]
            }
        """.trimIndent()

        assertThrows(IOException::class.java) {
            parseVolume(body)
        }
    }
}
