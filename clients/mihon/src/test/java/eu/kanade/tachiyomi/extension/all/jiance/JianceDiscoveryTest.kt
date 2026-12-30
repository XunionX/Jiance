/*
 * Copyright 2026 Arayuz
 * SPDX-License-Identifier: AGPL-3.0-only
 */

package eu.kanade.tachiyomi.extension.all.jiance

import org.junit.Assert.assertEquals
import org.junit.Assert.assertThrows
import org.junit.Test
import java.io.IOException

class JianceDiscoveryTest {

    @Test
    fun parseInstanceAnswerDecodesAddressesDataDirPidAndIgnoresUnknownFields() {
        val body = """
            {
              "addresses": ["127.0.0.1:8080", "192.168.1.10:8080"],
              "data_dir": "/home/runner/jiance",
              "pid": 4321,
              "extra": "ignored"
            }
        """.trimIndent()

        val answer = parseInstanceAnswer(body)

        assertEquals(listOf("127.0.0.1:8080", "192.168.1.10:8080"), answer.addresses)
        assertEquals("/home/runner/jiance", answer.dataDir)
        assertEquals(4321, answer.pid)
    }

    @Test
    fun parseInstanceAnswerRejectsInvalidJson() {
        assertThrows(IOException::class.java) {
            parseInstanceAnswer("{")
        }
    }

    @Test
    fun parseInstanceAnswerRejectsNonObjectJson() {
        assertThrows(IOException::class.java) {
            parseInstanceAnswer("[]")
        }
    }

    @Test
    fun parseInstanceAnswerRejectsMissingAddresses() {
        val body = """
            {
              "data_dir": "/home/runner/jiance",
              "pid": 4321
            }
        """.trimIndent()

        assertThrows(IOException::class.java) {
            parseInstanceAnswer(body)
        }
    }

    @Test
    fun parseInstanceAnswerRejectsMissingDataDir() {
        val body = """
            {
              "addresses": ["192.168.1.10:8080"],
              "pid": 4321
            }
        """.trimIndent()

        assertThrows(IOException::class.java) {
            parseInstanceAnswer(body)
        }
    }

    @Test
    fun parseInstanceAnswerRejectsMissingPid() {
        val body = """
            {
              "addresses": ["192.168.1.10:8080"],
              "data_dir": "/home/runner/jiance"
            }
        """.trimIndent()

        assertThrows(IOException::class.java) {
            parseInstanceAnswer(body)
        }
    }

    @Test
    fun parseInstanceAnswerRejectsNonArrayAddresses() {
        val body = """
            {
              "addresses": "192.168.1.10:8080",
              "data_dir": "/home/runner/jiance",
              "pid": 4321
            }
        """.trimIndent()

        assertThrows(IOException::class.java) {
            parseInstanceAnswer(body)
        }
    }

    @Test
    fun parseInstanceAnswerRejectsNonStringAddressItem() {
        val body = """
            {
              "addresses": ["192.168.1.10:8080", 42],
              "data_dir": "/home/runner/jiance",
              "pid": 4321
            }
        """.trimIndent()

        assertThrows(IOException::class.java) {
            parseInstanceAnswer(body)
        }
    }

    @Test
    fun parseInstanceAnswerRejectsNonStringDataDir() {
        val body = """
            {
              "addresses": ["192.168.1.10:8080"],
              "data_dir": 123,
              "pid": 4321
            }
        """.trimIndent()

        assertThrows(IOException::class.java) {
            parseInstanceAnswer(body)
        }
    }

    @Test
    fun parseInstanceAnswerRejectsStringPid() {
        val body = """
            {
              "addresses": ["192.168.1.10:8080"],
              "data_dir": "/home/runner/jiance",
              "pid": "4321"
            }
        """.trimIndent()

        assertThrows(IOException::class.java) {
            parseInstanceAnswer(body)
        }
    }

    @Test
    fun parseInstanceAnswerRejectsNonIntegerPid() {
        val body = """
            {
              "addresses": ["192.168.1.10:8080"],
              "data_dir": "/home/runner/jiance",
              "pid": 1.5
            }
        """.trimIndent()

        assertThrows(IOException::class.java) {
            parseInstanceAnswer(body)
        }
    }

    @Test
    fun buildDiscoveryCandidatesPicksFirstMatchingAddressOfEachAnswerInOrder() {
        val answers = listOf(
            JianceInstanceAnswer(
                addresses = listOf(
                    "127.0.0.1:8080",
                    "10.0.0.5:8080",
                    "192.168.1.20:8081",
                    "192.168.1.21:8082",
                ),
                dataDir = "/home/runner/jiance",
                pid = 4321,
            ),
        )
        val deviceNetworks = listOf(
            JianceDeviceNetwork(address = "192.168.1.10", prefixLength = 24),
        )

        val candidates = buildDiscoveryCandidates(answers, deviceNetworks)

        assertEquals(listOf("http://192.168.1.20:8081"), candidates)
    }

    @Test
    fun buildDiscoveryCandidatesOmitsAnswersWithoutMatchingSubnet() {
        val answers = listOf(
            JianceInstanceAnswer(
                addresses = listOf("10.0.0.5:8080", "192.168.2.5:8080"),
                dataDir = "/home/runner/jiance",
                pid = 4321,
            ),
        )
        val deviceNetworks = listOf(
            JianceDeviceNetwork(address = "192.168.1.10", prefixLength = 24),
        )

        val candidates = buildDiscoveryCandidates(answers, deviceNetworks)

        assertEquals(emptyList<String>(), candidates)
    }

    @Test
    fun buildDiscoveryCandidatesSkipsInvalidAddressItems() {
        val answers = listOf(
            JianceInstanceAnswer(
                addresses = listOf(
                    "not-an-address",
                    "192.168.1.300:8080",
                    "192.168.1.20:0",
                    "192.168.1.20:65536",
                    "192.168.1.20:abc",
                    "192.168.1.20",
                    "192.168.1.20:8080:1",
                    "192.168.1.30:8080",
                    "192.168.1.31:8081",
                ),
                dataDir = "/home/runner/jiance",
                pid = 4321,
            ),
        )
        val deviceNetworks = listOf(
            JianceDeviceNetwork(address = "192.168.1.10", prefixLength = 24),
        )

        val candidates = buildDiscoveryCandidates(answers, deviceNetworks)

        assertEquals(listOf("http://192.168.1.30:8080"), candidates)
    }

    @Test
    fun buildDiscoveryCandidatesSkipsInvalidDeviceNetworks() {
        val answers = listOf(
            JianceInstanceAnswer(
                addresses = listOf("10.0.0.5:8080"),
                dataDir = "/home/runner/jiance",
                pid = 4321,
            ),
        )
        val deviceNetworks = listOf(
            JianceDeviceNetwork(address = "invalid", prefixLength = 8),
            JianceDeviceNetwork(address = "10.0.0.1", prefixLength = -1),
            JianceDeviceNetwork(address = "10.0.0.1", prefixLength = 33),
        )

        val candidates = buildDiscoveryCandidates(answers, deviceNetworks)

        assertEquals(emptyList<String>(), candidates)
    }

    @Test
    fun buildDiscoveryCandidatesMatchesExactAddressForPrefixLengthThirtyTwo() {
        val answers = listOf(
            JianceInstanceAnswer(
                addresses = listOf("192.168.1.11:8080", "192.168.1.10:8080"),
                dataDir = "/home/runner/jiance",
                pid = 1,
            ),
        )
        val deviceNetworks = listOf(
            JianceDeviceNetwork(address = "192.168.1.10", prefixLength = 32),
        )

        val candidates = buildDiscoveryCandidates(answers, deviceNetworks)

        assertEquals(listOf("http://192.168.1.10:8080"), candidates)
    }

    @Test
    fun buildDiscoveryCandidatesMatchesAnyAddressForPrefixLengthZero() {
        val answers = listOf(
            JianceInstanceAnswer(
                addresses = listOf("10.0.0.5:8080"),
                dataDir = "/home/runner/jiance",
                pid = 1,
            ),
        )
        val deviceNetworks = listOf(
            JianceDeviceNetwork(address = "192.168.1.10", prefixLength = 0),
        )

        val candidates = buildDiscoveryCandidates(answers, deviceNetworks)

        assertEquals(listOf("http://10.0.0.5:8080"), candidates)
    }

    @Test
    fun buildDiscoveryCandidatesSortsAscendingByAddressText() {
        val answers = listOf(
            JianceInstanceAnswer(
                addresses = listOf("192.168.2.5:8080"),
                dataDir = "/home/runner/jiance",
                pid = 1,
            ),
            JianceInstanceAnswer(
                addresses = listOf("192.168.10.5:8080"),
                dataDir = "/home/runner/jiance",
                pid = 2,
            ),
        )
        val deviceNetworks = listOf(
            JianceDeviceNetwork(address = "192.168.0.1", prefixLength = 16),
        )

        val candidates = buildDiscoveryCandidates(answers, deviceNetworks)

        assertEquals(
            listOf("http://192.168.10.5:8080", "http://192.168.2.5:8080"),
            candidates,
        )
    }

    @Test
    fun buildDiscoveryCandidatesKeepsDuplicateCandidatesFromDifferentAnswers() {
        val answers = listOf(
            JianceInstanceAnswer(
                addresses = listOf("192.168.1.20:8080"),
                dataDir = "/home/runner/jiance-a",
                pid = 1,
            ),
            JianceInstanceAnswer(
                addresses = listOf("192.168.1.20:8080"),
                dataDir = "/home/runner/jiance-b",
                pid = 2,
            ),
        )
        val deviceNetworks = listOf(
            JianceDeviceNetwork(address = "192.168.1.10", prefixLength = 24),
        )

        val candidates = buildDiscoveryCandidates(answers, deviceNetworks)

        assertEquals(
            listOf("http://192.168.1.20:8080", "http://192.168.1.20:8080"),
            candidates,
        )
    }

    @Test
    fun buildDiscoveryCandidatesReturnsEmptyForEmptyInputs() {
        val answer = JianceInstanceAnswer(
            addresses = listOf("192.168.1.20:8080"),
            dataDir = "/home/runner/jiance",
            pid = 1,
        )
        val network = JianceDeviceNetwork(address = "192.168.1.10", prefixLength = 24)

        assertEquals(emptyList<String>(), buildDiscoveryCandidates(emptyList(), listOf(network)))
        assertEquals(emptyList<String>(), buildDiscoveryCandidates(listOf(answer), emptyList()))
    }
}
