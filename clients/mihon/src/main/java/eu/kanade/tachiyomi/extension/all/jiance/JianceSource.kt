/*
 * Copyright 2026 Arayuz
 * SPDX-License-Identifier: AGPL-3.0-only
 */

package eu.kanade.tachiyomi.extension.all.jiance

import android.app.AlertDialog
import android.app.Application
import android.content.Context
import android.content.SharedPreferences
import android.content.res.ColorStateList
import android.graphics.Canvas
import android.graphics.Color
import android.graphics.ColorFilter
import android.graphics.Paint
import android.graphics.PixelFormat
import android.graphics.drawable.Drawable
import android.graphics.drawable.GradientDrawable
import android.graphics.drawable.RippleDrawable
import android.text.InputType
import android.view.Gravity
import android.widget.EditText
import android.widget.ImageButton
import android.widget.LinearLayout
import android.widget.Toast
import androidx.preference.Preference
import androidx.preference.PreferenceScreen
import eu.kanade.tachiyomi.source.ConfigurableSource
import eu.kanade.tachiyomi.source.model.FilterList
import eu.kanade.tachiyomi.source.model.MangasPage
import eu.kanade.tachiyomi.source.model.Page
import eu.kanade.tachiyomi.source.model.SChapter
import eu.kanade.tachiyomi.source.model.SManga
import eu.kanade.tachiyomi.source.model.SMangaUpdate
import eu.kanade.tachiyomi.source.online.HttpSource
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.delay
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext
import okhttp3.HttpUrl.Companion.toHttpUrl
import uy.kohesive.injekt.Injekt
import uy.kohesive.injekt.api.get

private const val SERVER_ADDRESS_PREFERENCE_KEY = "server_address"
private const val SERVER_ADDRESS_TITLE = "服务器地址"
private const val SERVER_ADDRESS_EMPTY_SUMMARY = "尚未配置服务器地址"
private const val INVALID_SERVER_ADDRESS_MESSAGE = "服务器地址格式无效，请输入以 http:// 或 https:// 开头的地址"
private const val SERVER_ADDRESS_REQUIRED_MESSAGE = "请先在扩展设置中填写服务器地址"
private const val DISCOVERY_DIALOG_TITLE = "选择服务器"
private const val DISCOVERY_SCAN_ICON_DESCRIPTION = "扫描"
private const val DISCOVERY_EMPTY_MESSAGE = "未发现局域网内的 Jiance 后端"
private const val DISCOVERY_FAILED_MESSAGE = "发现失败"
private const val DISCOVERY_UNKNOWN_ERROR_MESSAGE = "未知错误"

/**
 * Jiance 的 Mihon 在线漫画源。
 *
 * 能力：
 * - 提供热门/浏览、搜索与最近更新卷列表。
 * - 刷新卷详情、标签分类与单个整卷章节。
 * - 生成页列表前确保卷压缩缓存就绪，未就绪时按间隔重试探测至就绪。
 * - 按章节 memo 生成 0 基页列表与图片地址。
 * - 保存并校验服务器地址。
 * - 在服务器地址编辑对话框内扫描发现局域网后端并把候选地址回填输入框。
 *
 * 契约：
 * - 地址保存于当前 Source 私有的 `source_<id>` SharedPreferences，键为 `server_address`。
 * - 一卷映射为一个漫画条目与一个整卷章节，业务卷 ID 由结构化 memo 携带。
 * - 生成页列表前探测卷首页缓存：未就绪时按间隔重试探测至就绪，探测失败显式失败。
 * - 每页的 `url` 与 `imageUrl` 均使用 `<baseUrl>/api/volumes/<volumeId>/pages/<index>`。
 * - 空地址在内容操作时显式失败；WebView 地址只返回服务器根地址，不拼接不透明记录键。
 * - 服务发现由地址编辑对话框的扫描图标按钮手动触发，进行中忽略重复点击；候选只回填输入框，不写配置。
 *
 * 边界：
 * - 下载由 Mihon 使用同一页列表在本地完成。
 * - 阅读进度由 Mihon 本地管理。
 * - 服务发现不持久化发现状态，不验证候选地址的可达性。
 */
class JianceSource : HttpSource(), ConfigurableSource {

    override val name = "Jiance"
    override val lang = "all"
    override val versionId = 1
    override val supportsLatest = true

    private val context: Context by lazy { Injekt.get<Application>() }
    private val preferences: SharedPreferences by lazy {
        context.getSharedPreferences("source_$id", Context.MODE_PRIVATE)
    }
    private val api: JianceApi by lazy { JianceApi(client) }

    private var discoveryInProgress: Boolean = false

    override val baseUrl: String
        get() = preferences.getString(SERVER_ADDRESS_PREFERENCE_KEY, null)
            .orEmpty()
            .trim()
            .trimEnd('/')

    /**
     * 添加服务器地址设置项，点击只弹出地址编辑对话框。
     *
     * 对话框内可手动输入地址，或点击扫描图标按钮发现局域网后端并把候选地址回填输入框；「确定」时校验并保存，
     * 空值清空地址，非空值仅接受可解析为 HTTP 或 HTTPS 的地址，非法值通过 Toast 提示并拒绝保存。
     */
    override fun setupPreferenceScreen(screen: PreferenceScreen) {
        // TachiyomiX 的 compileOnly API 桩缺少带 Context 参数的 Preference 构造器，经反射创建宿主运行时的 androidx.preference.Preference。
        val addressPreference = Preference::class.java
            .getConstructor(Context::class.java)
            .newInstance(screen.context) as Preference
        addressPreference.apply {
            key = SERVER_ADDRESS_PREFERENCE_KEY
            title = SERVER_ADDRESS_TITLE
            setDefaultValue("")
            summary = baseUrl.ifEmpty {
                SERVER_ADDRESS_EMPTY_SUMMARY
            }
            setOnPreferenceClickListener { preference ->
                showServerAddressDialog(screen.context, preference)
                true
            }
        }
        screen.addPreference(addressPreference)
    }

    /**
     * 弹出服务器地址编辑对话框。
     *
     * 输入框预填当前地址，右侧扫描图标按钮触发服务发现并把选中候选回填输入框；
     * 「确定」经校验后保存并关闭对话框，非法输入不关闭；「取消」直接关闭，不保存。
     */
    private fun showServerAddressDialog(context: Context, addressPreference: Preference) {
        val input = EditText(context).apply {
            inputType = InputType.TYPE_CLASS_TEXT or InputType.TYPE_TEXT_VARIATION_URI
            setText(baseUrl)
            layoutParams = LinearLayout.LayoutParams(
                0,
                LinearLayout.LayoutParams.WRAP_CONTENT,
                1f,
            )
        }
        val density = context.resources.displayMetrics.density
        val scanButtonSize = (44f * density).toInt()
        val scanButton = ImageButton(context).apply {
            layoutParams = LinearLayout.LayoutParams(scanButtonSize, scanButtonSize).apply {
                gravity = Gravity.CENTER_VERTICAL
            }
            minimumWidth = scanButtonSize
            minimumHeight = scanButtonSize
            setImageDrawable(buildScanFrameDrawable(context))
            background = buildScanButtonBackground(context)
            contentDescription = DISCOVERY_SCAN_ICON_DESCRIPTION
            setOnClickListener {
                startDiscovery(context, input)
            }
        }
        val contentPaddingHorizontal = (24f * density).toInt()
        val contentPaddingVertical = (20f * density).toInt()
        val content = LinearLayout(context).apply {
            orientation = LinearLayout.HORIZONTAL
            setPadding(
                contentPaddingHorizontal,
                contentPaddingVertical,
                contentPaddingHorizontal,
                contentPaddingVertical,
            )
            addView(input)
            addView(scanButton)
        }
        val dialog = AlertDialog.Builder(context)
            .setTitle(SERVER_ADDRESS_TITLE)
            .setView(content)
            .setPositiveButton("确定", null)
            .setNegativeButton("取消", null)
            .create()
        dialog.setOnShowListener {
            dialog.getButton(AlertDialog.BUTTON_POSITIVE).setOnClickListener {
                confirmServerAddress(input.text.toString(), addressPreference, dialog)
            }
        }
        dialog.show()
    }

    /**
     * 按标题获取热门/浏览卷列表。
     *
     * `page` 为 1 基页码；请求、解析或网络失败时向宿主抛出可读异常。
     */
    override suspend fun getPopularManga(page: Int): MangasPage {
        val address = requireServerAddress()
        return JianceMapper.toMangasPage(
            api.fetchVolumes(address, page, JianceListSort.TITLE),
            address,
        )
    }

    /**
     * 按后端卷修改时间获取最近更新卷列表。
     *
     * 该列表不表达精确时间、章节发布或自动更新检测；`page` 为 1 基页码。
     */
    override suspend fun getLatestUpdates(page: Int): MangasPage {
        val address = requireServerAddress()
        return JianceMapper.toMangasPage(
            api.fetchVolumes(address, page, JianceListSort.MTIME),
            address,
        )
    }

    /**
     * 搜索卷标题。
     *
     * 空白查询复用热门/浏览列表；非空查询去除首尾空白后作为 `q` 发送，`page` 为 1 基页码。
     */
    override suspend fun getSearchManga(page: Int, query: String, filters: FilterList): MangasPage {
        val searchQuery = query.trim()
        if (searchQuery.isEmpty()) {
            return getPopularManga(page)
        }

        val address = requireServerAddress()
        return JianceMapper.toMangasPage(
            api.fetchVolumes(address, page, JianceListSort.TITLE, searchQuery),
            address,
        )
    }

    /**
     * 按需刷新漫画详情与整卷章节。
     *
     * 两个刷新标记均为 `false` 时原样返回；否则只请求一次卷详情，并按标记更新漫画与章节。
     */
    override suspend fun getMangaUpdate(
        manga: SManga,
        chapters: List<SChapter>,
        fetchDetails: Boolean,
        fetchChapters: Boolean,
    ): SMangaUpdate {
        if (!fetchDetails && !fetchChapters) {
            return SMangaUpdate(manga, chapters)
        }

        val address = requireServerAddress()
        val volumeId = JianceMapper.volumeIdFromMemo(manga)
        val volume = api.fetchVolume(address, volumeId)
        val updatedChapters = if (fetchChapters) {
            listOf(JianceMapper.toVolumeChapter(volume))
        } else {
            chapters
        }
        val updatedManga = if (fetchDetails) {
            JianceMapper.toMangaDetails(manga, volume, address)
        } else {
            manga
        }
        return SMangaUpdate(updatedManga, updatedChapters)
    }

    /**
     * 按章节 memo 生成整卷页列表。
     *
     * 空地址先提示配置服务器；生成前探测该卷首页缓存，未就绪时按间隔重试探测至就绪，探测失败显式失败。
     * 页序为 0 基，每页的 `url` 与 `imageUrl` 使用同一图片地址。
     */
    override suspend fun getPageList(chapter: SChapter): List<Page> {
        val address = requireServerAddress()
        val identity = parseChapterIdentity(chapter.memo)
        ensurePageCacheReady(
            probe = { api.probePage(address, identity.volumeId) },
            delayMs = { delay(it) },
        )
        return (0 until identity.pageCount).map { index ->
            val imageUrl = "$address/api/volumes/${identity.volumeId}/pages/$index"
            Page(index, url = imageUrl, imageUrl = imageUrl)
        }
    }

    override fun getMangaUrl(manga: SManga): String = baseUrl

    override fun getChapterUrl(chapter: SChapter): String = baseUrl

    override fun getFilterList(): FilterList = FilterList()

    private fun requireServerAddress(): String {
        return baseUrl.ifEmpty {
            throw IllegalStateException(SERVER_ADDRESS_REQUIRED_MESSAGE)
        }
    }

    /**
     * 异步发起局域网服务发现并把结果呈现到主线程。
     *
     * 发现进行中忽略本次调用；无候选或失败时 Toast 显式提示，有候选时弹出候选选择对话框，
     * 选中候选只把地址回填到输入框，不写配置、不改摘要、不关闭地址编辑对话框。
     */
    private fun startDiscovery(context: Context, input: EditText) {
        if (discoveryInProgress) return
        discoveryInProgress = true
        CoroutineScope(Dispatchers.IO).launch {
            val candidates = try {
                discoverJianceServers()
            } catch (e: Exception) {
                withContext(Dispatchers.Main) {
                    discoveryInProgress = false
                    val reason = e.message?.trim().orEmpty()
                    val detail = reason.ifEmpty { DISCOVERY_UNKNOWN_ERROR_MESSAGE }
                    Toast.makeText(
                        context,
                        "$DISCOVERY_FAILED_MESSAGE：$detail",
                        Toast.LENGTH_LONG,
                    ).show()
                }
                return@launch
            }
            withContext(Dispatchers.Main) {
                discoveryInProgress = false
                if (candidates.isEmpty()) {
                    Toast.makeText(
                        context,
                        DISCOVERY_EMPTY_MESSAGE,
                        Toast.LENGTH_LONG,
                    ).show()
                } else {
                    AlertDialog.Builder(context)
                        .setTitle(DISCOVERY_DIALOG_TITLE)
                        .setItems(candidates.toTypedArray()) { _, index ->
                            input.setText(candidates[index])
                        }
                        .show()
                }
            }
        }
    }

    /**
     * 校验地址编辑对话框输入并保存：空值写入空串，非空值须可解析为 HTTP 或 HTTPS 地址。
     *
     * 合法时写入 `server_address`、更新设置项摘要并关闭对话框；非法时 Toast 提示，不保存、不更新摘要、不关闭对话框。
     */
    private fun confirmServerAddress(
        rawAddress: String,
        addressPreference: Preference,
        dialog: AlertDialog,
    ) {
        val address = rawAddress.trim().trimEnd('/')
        val isValid = address.isEmpty() || runCatching { address.toHttpUrl() }.isSuccess
        if (!isValid) {
            Toast.makeText(
                dialog.context,
                INVALID_SERVER_ADDRESS_MESSAGE,
                Toast.LENGTH_LONG,
            ).show()
            return
        }
        preferences.edit().putString(SERVER_ADDRESS_PREFERENCE_KEY, address).apply()
        addressPreference.summary = address.ifEmpty {
            SERVER_ADDRESS_EMPTY_SUMMARY
        }
        dialog.dismiss()
    }
}

/**
 * 扫描框图标：取景框四角与中间水平扫描线，颜色由调用方按主题解析传入。
 */
private class ScanFrameDrawable(private val color: Int, private val intrinsicSizePx: Int) : Drawable() {
    private val paint = Paint(Paint.ANTI_ALIAS_FLAG).apply {
        this.color = color
        style = Paint.Style.FILL
    }

    override fun getIntrinsicWidth(): Int = intrinsicSizePx

    override fun getIntrinsicHeight(): Int = intrinsicSizePx

    override fun draw(canvas: Canvas) {
        val bounds = bounds
        val side = minOf(bounds.width(), bounds.height()).toFloat() / 2f
        if (side <= 0f) return
        val originX = bounds.left + (bounds.width() - side) / 2f
        val originY = bounds.top + (bounds.height() - side) / 2f
        val unit = side / 24f
        fun bar(left: Float, top: Float, right: Float, bottom: Float) {
            canvas.drawRect(
                originX + left * unit,
                originY + top * unit,
                originX + right * unit,
                originY + bottom * unit,
                paint,
            )
        }
        // 左上角
        bar(3f, 3f, 8f, 5f)
        bar(3f, 5f, 5f, 8f)
        // 右上角
        bar(16f, 3f, 21f, 5f)
        bar(19f, 5f, 21f, 8f)
        // 左下角
        bar(3f, 16f, 5f, 21f)
        bar(5f, 19f, 8f, 21f)
        // 右下角
        bar(19f, 16f, 21f, 21f)
        bar(16f, 19f, 19f, 21f)
        // 中间扫描线
        bar(4f, 11f, 20f, 13f)
    }

    override fun setAlpha(alpha: Int) {
        paint.alpha = alpha
    }

    override fun setColorFilter(colorFilter: ColorFilter?) {
        paint.colorFilter = colorFilter
    }

    @Deprecated("Deprecated in Java")
    override fun getOpacity(): Int = PixelFormat.TRANSLUCENT
}

/**
 * 按当前主题解析图标颜色，构建扫描框图标。
 */
private fun buildScanFrameDrawable(context: Context): Drawable {
    val density = context.resources.displayMetrics.density
    val styledAttributes = context.obtainStyledAttributes(
        intArrayOf(android.R.attr.colorControlNormal),
    )
    val color = try {
        styledAttributes.getColor(0, Color.GRAY)
    } finally {
        styledAttributes.recycle()
    }
    return ScanFrameDrawable(color, (24f * density).toInt())
}

/**
 * 按当前主题解析颜色，构建带按下反馈的轻微圆角按钮背景。
 */
private fun buildScanButtonBackground(context: Context): Drawable {
    val density = context.resources.displayMetrics.density
    val styledAttributes = context.obtainStyledAttributes(
        intArrayOf(
            android.R.attr.colorButtonNormal,
            android.R.attr.colorControlHighlight,
        ),
    )
    val backgroundColor = styledAttributes.getColor(0, Color.GRAY)
    val rippleColor = styledAttributes.getColor(1, Color.GRAY)
    styledAttributes.recycle()
    val radius = 8f * density
    val backgroundDrawable = GradientDrawable().apply {
        shape = GradientDrawable.RECTANGLE
        setColor(backgroundColor)
        setCornerRadius(radius)
    }
    val maskDrawable = GradientDrawable().apply {
        shape = GradientDrawable.RECTANGLE
        setColor(Color.WHITE)
        setCornerRadius(radius)
    }
    return RippleDrawable(ColorStateList.valueOf(rippleColor), backgroundDrawable, maskDrawable)
}
