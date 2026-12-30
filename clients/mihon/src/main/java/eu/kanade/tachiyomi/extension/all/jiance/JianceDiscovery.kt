/*
 * Copyright 2026 Arayuz
 * SPDX-License-Identifier: AGPL-3.0-only
 */

package eu.kanade.tachiyomi.extension.all.jiance

import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.withContext
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.intOrNull
import kotlinx.serialization.json.jsonObject
import java.io.IOException
import java.net.DatagramPacket
import java.net.DatagramSocket
import java.net.Inet4Address
import java.net.InetAddress
import java.net.NetworkInterface
import java.net.SocketTimeoutException

/**
 * Jiance 实例的局域网服务发现。
 *
 * 能力：
 * - 向局域网广播实例发现查询并在收集窗口内收集应答。
 * - 严格解码实例应答并筛选与设备网卡同子网的访问地址。
 *
 * 契约：
 * - 查询包为固定文本 `jiance-instance-query`，发往 `255.255.255.255:40777`，收集窗口 1500ms。
 * - 解析失败或字段类型错误的应答被忽略。
 * - 候选地址为 `http://<IPv4>:<端口>`，按字符串升序排列。
 *
 * 边界：
 * - 不验证候选地址的 HTTP 可达性，不持久化状态。
 */
internal const val DISCOVERY_PORT = 40777
internal const val DISCOVERY_QUERY = "jiance-instance-query"
internal const val DISCOVERY_COLLECT_WINDOW_MS = 1500L

internal data class JianceInstanceAnswer(
    val addresses: List<String>,
    val dataDir: String,
    val pid: Int,
)

internal data class JianceDeviceNetwork(
    val address: String,
    val prefixLength: Int,
)

/**
 * 严格解码一条实例发现应答。
 *
 * JSON 无效、必需字段缺失或字段类型错误时抛出 `IOException`。
 */
internal fun parseInstanceAnswer(body: String): JianceInstanceAnswer {
    val root = try {
        Json.parseToJsonElement(body).jsonObject
    } catch (e: Exception) {
        throw IOException(INVALID_ANSWER_JSON_MESSAGE, e)
    }

    val addresses = (root["addresses"] as? JsonArray ?: throw invalidAnswerField("addresses"))
        .mapIndexed { index, element ->
            val value = element as? JsonPrimitive ?: throw invalidAnswerField("addresses[$index]")
            if (!value.isString) throw invalidAnswerField("addresses[$index]")
            value.content
        }

    val dataDirValue = root["data_dir"] as? JsonPrimitive ?: throw invalidAnswerField("data_dir")
    if (!dataDirValue.isString) throw invalidAnswerField("data_dir")

    val pidValue = root["pid"] as? JsonPrimitive ?: throw invalidAnswerField("pid")
    if (pidValue.isString) throw invalidAnswerField("pid")
    val pid = pidValue.intOrNull ?: throw invalidAnswerField("pid")

    return JianceInstanceAnswer(
        addresses = addresses,
        dataDir = dataDirValue.content,
        pid = pid,
    )
}

/**
 * 从发现应答生成与设备网卡同子网的候选地址。
 *
 * 每个应答按 `addresses` 原顺序逐项解析 `ip:port`，取首个与任一设备网卡同子网的地址生成
 * `http://<IPv4>:<端口>`；取不到匹配项的应答不产生候选。结果按字符串升序排列，不做去重。
 */
internal fun buildDiscoveryCandidates(
    answers: List<JianceInstanceAnswer>,
    deviceNetworks: List<JianceDeviceNetwork>,
): List<String> {
    val networks = deviceNetworks.mapNotNull { network ->
        val ip = parseIpv4(network.address) ?: return@mapNotNull null
        if (network.prefixLength !in 0..32) return@mapNotNull null
        ip to ipv4Mask(network.prefixLength)
    }
    return answers
        .mapNotNull { answer ->
            answer.addresses.firstNotNullOfOrNull { raw ->
                val endpoint = parseEndpoint(raw) ?: return@firstNotNullOfOrNull null
                val matched = networks.any { (networkIp, mask) ->
                    (endpoint.first and mask) == (networkIp and mask)
                }
                if (matched) "http://${formatIpv4(endpoint.first)}:${endpoint.second}" else null
            }
        }
        .sorted()
}

/**
 * 向局域网广播发现查询并在收集窗口内收集应答，返回候选地址。
 *
 * 成功返回候选列表（可能为空）；socket 创建与收发、网络接口枚举失败均向上抛出异常。
 */
internal suspend fun discoverJianceServers(): List<String> = withContext(Dispatchers.IO) {
    val deviceNetworks = collectDeviceNetworks()
    val query = DISCOVERY_QUERY.toByteArray(Charsets.UTF_8)
    val answers = mutableListOf<JianceInstanceAnswer>()

    DatagramSocket().use { socket ->
        socket.broadcast = true
        socket.send(
            DatagramPacket(
                query,
                query.size,
                InetAddress.getByName("255.255.255.255"),
                DISCOVERY_PORT,
            ),
        )

        val deadlineNanos = System.nanoTime() + DISCOVERY_COLLECT_WINDOW_MS * 1_000_000L
        val buffer = ByteArray(4096)
        while (true) {
            val remainingNanos = deadlineNanos - System.nanoTime()
            if (remainingNanos <= 0) break
            socket.soTimeout = (remainingNanos / 1_000_000L).coerceAtLeast(1L).toInt()
            val packet = DatagramPacket(buffer, buffer.size)
            try {
                socket.receive(packet)
            } catch (_: SocketTimeoutException) {
                break
            }
            val body = String(packet.data, packet.offset, packet.length, Charsets.UTF_8)
            val answer = try {
                parseInstanceAnswer(body)
            } catch (_: IOException) {
                continue
            }
            answers += answer
        }
    }

    buildDiscoveryCandidates(answers, deviceNetworks)
}

/**
 * 枚举设备非回环 IPv4 网卡地址与前缀长度。
 *
 * 排除回环接口、非 IPv4 地址、回环地址与 link-local 地址。
 */
private fun collectDeviceNetworks(): List<JianceDeviceNetwork> {
    val interfaces = NetworkInterface.getNetworkInterfaces() ?: return emptyList()
    val networks = mutableListOf<JianceDeviceNetwork>()
    while (interfaces.hasMoreElements()) {
        val networkInterface = interfaces.nextElement()
        if (networkInterface.isLoopback) continue
        for (interfaceAddress in networkInterface.interfaceAddresses.orEmpty()) {
            val address = interfaceAddress.address
            if (address !is Inet4Address) continue
            if (address.isLoopbackAddress || address.isLinkLocalAddress) continue
            val hostAddress = address.hostAddress ?: continue
            networks += JianceDeviceNetwork(
                address = hostAddress,
                prefixLength = interfaceAddress.networkPrefixLength.toInt(),
            )
        }
    }
    return networks
}

private fun parseEndpoint(raw: String): Pair<Int, Int>? {
    val parts = raw.split(':')
    if (parts.size != 2) return null
    val ip = parseIpv4(parts[0]) ?: return null
    val port = parsePort(parts[1]) ?: return null
    return ip to port
}

private fun parseIpv4(text: String): Int? {
    val parts = text.split('.')
    if (parts.size != 4) return null
    var value = 0
    for (part in parts) {
        if (part.isEmpty() || !part.all { it in '0'..'9' }) return null
        val octet = part.toIntOrNull() ?: return null
        if (octet !in 0..255) return null
        value = (value shl 8) or octet
    }
    return value
}

private fun parsePort(text: String): Int? {
    if (text.isEmpty() || !text.all { it in '0'..'9' }) return null
    val port = text.toIntOrNull() ?: return null
    return port.takeIf { it in 1..65535 }
}

private fun ipv4Mask(prefixLength: Int): Int {
    return if (prefixLength == 0) 0 else -1 shl (32 - prefixLength)
}

private fun formatIpv4(ip: Int): String {
    return listOf(
        (ip ushr 24) and 0xFF,
        (ip ushr 16) and 0xFF,
        (ip ushr 8) and 0xFF,
        ip and 0xFF,
    ).joinToString(".")
}

private const val INVALID_ANSWER_JSON_MESSAGE = "Jiance 发现应答 JSON 无效"
private const val INVALID_ANSWER_FIELD_MESSAGE = "Jiance 发现应答字段无效"

private fun invalidAnswerField(key: String): IOException {
    return IOException("$INVALID_ANSWER_FIELD_MESSAGE：$key")
}
