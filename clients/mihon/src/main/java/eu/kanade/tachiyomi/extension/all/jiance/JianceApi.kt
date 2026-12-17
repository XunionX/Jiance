/*
 * Copyright 2026 Arayuz
 * SPDX-License-Identifier: AGPL-3.0-only
 */

package eu.kanade.tachiyomi.extension.all.jiance

import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.withContext
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.put
import okhttp3.MediaType.Companion.toMediaType
import okhttp3.OkHttpClient
import okhttp3.Request
import okhttp3.RequestBody.Companion.toRequestBody
import java.io.IOException

/**
 * Jiance 卷列表与详情 HTTP 接入。
 *
 * 能力：
 * - 提交卷列表与单卷详情请求并关闭响应。
 * - 将网络、HTTP 与响应解析失败转换为可读中文异常。
 *
 * 契约：
 * - 列表请求为 `POST <baseUrl>/api/volumes`，JSON 字段包含 0 基 `page`、固定 24 条的 `per_page`、`sort` 与可选 `q`。
 * - `sort` 仅接受 `title` 或 `mtime`；响应页码与每页条数必须和请求一致。
 * - 详情请求为 `GET <baseUrl>/api/volumes/{volumeId}`，响应为 `VolumeInfo`；卷条目与 `LabelItem` 字段缺失或类型错误时显式失败。
 * - 网络请求及响应处理均在 IO 调度执行。
 *
 * 边界：
 * - 不请求章节或页内容。
 */
internal class JianceApi(private val client: OkHttpClient) {

    /**
     * 请求一页卷列表。
     *
     * `page` 是 Mihon 的 1 基页码，发送时转换为 0 基；非空 `query` 作为 `q` 发送。
     * 成功返回后端响应模型；网络失败、非 2xx、JSON 或字段错误均显式抛出异常。
     */
    suspend fun fetchVolumes(
        baseUrl: String,
        page: Int,
        sort: JianceListSort,
        query: String? = null,
    ): JianceVolumesPage = withContext(Dispatchers.IO) {
        val payload = buildJsonObject {
            put("page", page - 1)
            put("per_page", PAGE_SIZE)
            put("sort", sort.wireValue)
            query?.let { put("q", it) }
        }
        val request = try {
            Request.Builder()
                .url("${baseUrl.trimEnd('/')}/api/volumes")
                .post(payload.toString().toRequestBody(JSON_MEDIA_TYPE))
                .build()
        } catch (e: IllegalArgumentException) {
            throw IOException(INVALID_REQUEST_MESSAGE, e)
        }

        val response = try {
            client.newCall(request).execute()
        } catch (e: IOException) {
            throw IOException(NETWORK_ERROR_MESSAGE, e)
        }

        response.use {
            val body = try {
                it.body.string()
            } catch (e: IOException) {
                throw IOException(READ_RESPONSE_ERROR_MESSAGE, e)
            }
            if (!it.isSuccessful) {
                throw IOException(httpErrorMessage(it.code, body))
            }

            val result = parseVolumesPage(body)
            if (result.page != page - 1 || result.perPage != PAGE_SIZE) {
                throw IOException(PAGINATION_MISMATCH_MESSAGE)
            }
            result
        }
    }

    /**
     * 读取并严格解码单卷详情。
     *
     * 网络失败、非 2xx、JSON 或字段错误均显式抛出中文异常。
     */
    suspend fun fetchVolume(baseUrl: String, volumeId: Long): JianceVolume = withContext(Dispatchers.IO) {
        val request = try {
            Request.Builder()
                .url("${baseUrl.trimEnd('/')}/api/volumes/$volumeId")
                .get()
                .build()
        } catch (e: IllegalArgumentException) {
            throw IOException(INVALID_VOLUME_REQUEST_MESSAGE, e)
        }

        val response = try {
            client.newCall(request).execute()
        } catch (e: IOException) {
            throw IOException(NETWORK_ERROR_MESSAGE, e)
        }

        response.use {
            val body = try {
                it.body.string()
            } catch (e: IOException) {
                throw IOException(READ_RESPONSE_ERROR_MESSAGE, e)
            }
            if (!it.isSuccessful) {
                throw IOException(httpErrorMessage(it.code, body))
            }
            parseVolume(body)
        }
    }
}

internal enum class JianceListSort(val wireValue: String) {
    TITLE("title"),
    MTIME("mtime"),
}

private const val PAGE_SIZE = 24
private val JSON_MEDIA_TYPE = "application/json".toMediaType()
private const val INVALID_REQUEST_MESSAGE = "无法构建卷列表请求，请检查服务器地址"
private const val INVALID_VOLUME_REQUEST_MESSAGE = "无法构建卷详情请求，请检查服务器地址"
private const val NETWORK_ERROR_MESSAGE = "请求 Jiance 服务器失败，请检查服务器地址和网络"
private const val READ_RESPONSE_ERROR_MESSAGE = "读取 Jiance 服务器响应失败"
private const val HTTP_ERROR_MESSAGE = "Jiance 服务器请求失败"
private const val PAGINATION_MISMATCH_MESSAGE = "Jiance 服务器返回的卷列表分页信息与请求不一致"

private fun httpErrorMessage(code: Int, body: String): String {
    val detail = try {
        val error = Json.parseToJsonElement(body).jsonObject["error"] as? JsonPrimitive
        error?.takeIf { it.isString }?.content?.trim()
    } catch (_: Exception) {
        null
    }
    return if (detail.isNullOrEmpty()) {
        "$HTTP_ERROR_MESSAGE（HTTP $code）"
    } else {
        "$HTTP_ERROR_MESSAGE（HTTP $code）：$detail"
    }
}
