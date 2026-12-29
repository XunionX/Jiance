// Copyright 2026 Arayuz
// SPDX-License-Identifier: AGPL-3.0-only

//! Windows 运行时实现：tauri 壳 + 后端子进程启动（优先复用同数据目录已有实例）+
//! 自定义 URI 协议处理器 + 音量转轮 LL 钩子拦截。仅 Windows 编译（main 平台门控）；
//! 平台无关纯逻辑见 [`crate::storage`]（存储接管）、[`crate::logging`]（日志装配）与
//! [`crate::instance`]（实例发现）。
//!
//! 能力：
//! - 单 exe 交付：后端 exe 编译期内嵌，运行时解包临时目录并以 `--host 127.0.0.1
//!   --port <随机> --data-dir <壳计算默认数据目录>` 启动；系统运行时依赖仅 WebView2
//!   Runtime 与 UCRT
//! - 启动复用：启动前经实例发现查询同数据目录已有后端实例，命中则复用其回环端口、
//!   不拉起内嵌后端（见 `docs/桌面特殊功能.md`）
//! - 自定义 URI 协议（scheme [`SCHEME`]）处理器：`/api` 出站转发后端、存储快照落盘、
//!   其余路径以内嵌前端资源 + 存储接管脚本做 SPA 回退；壳零监听
//! - 进程布局：宿主 / 后端子进程 / hook-helper 辅助子进程；窗口销毁时清理壳自己拉起
//!   的后端子进程与钩子辅助子进程（复用的已有后端实例不清理）
//! - 数据目录：壳为唯一事实来源（spawn 时显式 `--data-dir`），失败显式报错退出
//! - 音量转轮 LL 钩子拦截：窗口激活时消费音量键并翻页（系统音量不变），失焦放行
//!
//! 目标：单自包含 exe 交付；窗口激活时键盘音量转轮 = 鼠标滚轮的翻页语义且系统音量
//! 不变；前端 localStorage 持久化落盘数据目录。

use std::sync::{Arc, Mutex};
use std::time::Duration;

use rust_embed::RustEmbed;
use tauri::http::{header, Method, Request, Response, StatusCode};
use tauri::webview::PageLoadEvent;
use tauri::{Manager, WebviewWindow};
use log::{error, info, warn};
use windows_sys::Win32::Foundation::{LPARAM, LRESULT, WPARAM};
use windows_sys::Win32::UI::WindowsAndMessaging::{
    CallNextHookEx, DispatchMessageW, GetForegroundWindow, GetWindowThreadProcessId,
    KBDLLHOOKSTRUCT, PeekMessageW, SetWindowsHookExW, TranslateMessage, WH_KEYBOARD_LL, WM_KEYDOWN,
    WM_SYSKEYDOWN, PM_REMOVE, MSG,
};
use std::os::windows::process::CommandExt;

/// 自定义 URI 协议 scheme（tauri Builder 注册名）。
const SCHEME: &str = "jiance";

/// 自定义协议在 WebView2 下的实际访问 origin。运行期 navigate 必须直接使用本形态
/// （窗口创建时的初始 URL 由 wry 自动转换）。
const SCHEME_ORIGIN: &str = "http://jiance.localhost";

/// 低级键盘钩子可见的音频键虚拟键码（scan=0x0 的合成键；整格滚动一次 =
/// WM_KEYDOWN + WM_KEYUP 一对，钩子回调 return 1 即可消费）。
const VK_VOLUME_UP: u32 = 0xAF;
const VK_VOLUME_DOWN: u32 = 0xAE;

const CREATE_NO_WINDOW: u32 = 0x0800_0000;

struct HookState {
    window: WebviewWindow,
}

/// 子进程句柄：后端 + 全局钩子辅助进程，窗口销毁时一并清理。
struct ChildProcesses {
    backend: Option<std::process::Child>,
    helper: Option<std::process::Child>,
}

static HOOK: Mutex<Option<HookState>> = Mutex::new(None);

/// 向前端派发音量转轮翻页事件（调用方已保证窗口激活）。`detail` 为 "next" / "prev"，
/// 经 `window.dispatchEvent(new CustomEvent('jiance-volume-wheel'))` 派发。
fn dispatch_volume(detail: &str) {
    if let Ok(guard) = HOOK.lock() {
        if let Some(state) = guard.as_ref() {
            let js = format!(
                "window.dispatchEvent(new CustomEvent('jiance-volume-wheel',{{detail:'{detail}'}}))"
            );
            let _ = state.window.eval(&js);
        }
    }
}

/// LL 钩子回调：在系统层捕获音量键。窗口激活时消费（返回 1，系统不调音量）并翻页；
/// 未激活则放行，保持系统正常音量行为。
unsafe extern "system" fn ll_keyboard_proc(ncode: i32, wparam: WPARAM, lparam: LPARAM) -> LRESULT {
    if ncode >= 0 {
        let kbd = &*(lparam as *const KBDLLHOOKSTRUCT);
        let down = (wparam as u32 == WM_KEYDOWN) || (wparam as u32 == WM_SYSKEYDOWN);
        let detail = match kbd.vkCode {
            VK_VOLUME_UP => Some("next"),
            VK_VOLUME_DOWN => Some("prev"),
            _ => None,
        };
        if let Some(detail) = detail {
            // 按进程 PID 判断前台窗口是否属于本进程（WebView2 顶层 HWND 与本记录不等，但同进程）
            let fg = GetForegroundWindow();
            let mut fg_pid: u32 = 0;
            GetWindowThreadProcessId(fg, &mut fg_pid);
            let active = !fg.is_null() && fg_pid == std::process::id();
            if active {
                // 只在按下翻页；抬起也消费，避免系统在 keyup 时再次处理
                if down {
                    dispatch_volume(detail);
                }
                return 1;
            }
        }
    }
    CallNextHookEx(std::ptr::null_mut(), ncode, wparam, lparam)
}

/// 辅助进程的 LL 钩子回调：只转发（解锁用），不消费、不记录。
unsafe extern "system" fn ll_forward_proc(ncode: i32, wparam: WPARAM, lparam: LPARAM) -> LRESULT {
    CallNextHookEx(std::ptr::null_mut(), ncode, wparam, lparam)
}

/// 全局钩子辅助进程（`--hook-helper` 子进程模式）：从独立进程提供 LL 钩子，
/// 解锁音量键 VK 事件进入低级键盘链；只转发、不消费。拦截翻页由宿主钩子完成。
fn hook_helper_main() {
    unsafe {
        let hook = SetWindowsHookExW(
            WH_KEYBOARD_LL,
            Some(ll_forward_proc),
            std::ptr::null_mut(),
            0,
        );
        if hook.is_null() {
            return;
        }
        let mut msg: MSG = std::mem::zeroed();
        loop {
            while PeekMessageW(&mut msg, std::ptr::null_mut(), 0, 0, PM_REMOVE) > 0 {
                TranslateMessage(&msg);
                DispatchMessageW(&msg);
            }
            std::thread::sleep(Duration::from_millis(10));
        }
    }
}

/// 安装 LL 钩子的专用线程：须有独立消息循环泵钩子消息，用 PeekMessageW 轮询
/// （GetMessageW 阻塞循环泵不到 LL 钩子消息）。
fn ll_hook_thread() {
    unsafe {
        let hook = SetWindowsHookExW(
            WH_KEYBOARD_LL,
            Some(ll_keyboard_proc),
            std::ptr::null_mut(),
            0,
        );
        if hook.is_null() {
            return;
        }
        let mut msg: MSG = std::mem::zeroed();
        loop {
            while PeekMessageW(&mut msg, std::ptr::null_mut(), 0, 0, PM_REMOVE) > 0 {
                TranslateMessage(&msg);
                DispatchMessageW(&msg);
            }
            std::thread::sleep(Duration::from_millis(10));
        }
    }
}

/// 探测 127.0.0.1 上的空闲端口（后端子进程专用；壳自身零监听，无其他 bind）。
fn free_port() -> u16 {
    if let Ok(listener) = std::net::TcpListener::bind("127.0.0.1:0") {
        if let Ok(addr) = listener.local_addr() {
            return addr.port();
        }
    }
    0
}

/// 实例发现查询的应答收集窗口。
const DISCOVERY_TIMEOUT: Duration = Duration::from_millis(300);

/// 向回环广播地址发送实例发现查询包，返回收集窗口内解析成功的应答列表。
///
/// 绑定 / 开广播 / 发送任一失败返回空列表（按无已有实例处理，不 panic）；
/// 单条应答解析失败跳过。
fn query_instance_answers() -> Vec<crate::instance::InstanceAnswer> {
    let Ok(socket) = std::net::UdpSocket::bind("0.0.0.0:0") else {
        return Vec::new();
    };
    if socket.set_broadcast(true).is_err() {
        return Vec::new();
    }
    let target = (
        std::net::Ipv4Addr::new(127, 255, 255, 255),
        crate::instance::DISCOVERY_PORT,
    );
    if socket
        .send_to(crate::instance::DISCOVERY_QUERY.as_bytes(), target)
        .is_err()
    {
        return Vec::new();
    }
    let deadline = std::time::Instant::now() + DISCOVERY_TIMEOUT;
    let mut answers = Vec::new();
    let mut buffer = [0u8; 2048];
    while let Some(remaining) = deadline.checked_duration_since(std::time::Instant::now()) {
        if remaining.is_zero() {
            break;
        }
        if socket.set_read_timeout(Some(remaining)).is_err() {
            break;
        }
        match socket.recv_from(&mut buffer) {
            Ok((len, _)) => {
                if let Some(answer) = std::str::from_utf8(&buffer[..len])
                    .ok()
                    .and_then(crate::instance::parse_answer)
                {
                    answers.push(answer);
                }
            }
            Err(_) => break,
        }
    }
    answers
}

/// 把编译期内嵌的后端 exe（纯 API）解包到临时目录并启动，返回（随机端口, 子进程）。
/// 后端只监听本机随机端口；WebView 到后端的所有流量经协议处理器出站转发。
///
/// 数据目录由壳显式以 `--data-dir` 指定（壳为唯一事实来源，解析逻辑见 storage 模块）。
fn spawn_backend(data_dir: &std::path::Path) -> (u16, std::process::Child) {
    let exe_bytes: &[u8] =
        include_bytes!("../../../target/x86_64-pc-windows-msvc/release/jiance.exe");
    let exe_path = std::env::temp_dir().join("jiance-backend.exe");
    std::fs::write(&exe_path, exe_bytes).expect("failed to write backend exe to temp dir");
    let port = free_port();
    // 朴素启动子进程：stdio 自然继承，无重定向、无环境注入。
    let child = std::process::Command::new(&exe_path)
        .args([
            "--host",
            "127.0.0.1",
            "--port",
            &port.to_string(),
            "--data-dir",
            &data_dir.display().to_string(),
        ])
        .creation_flags(CREATE_NO_WINDOW)
        .spawn()
        .expect("failed to spawn backend process");
    info!("后端子进程已启动 port={port} pid={}", child.id());
    (port, child)
}

/// 编译期内嵌的桌面前端产物 `launcher/tauri/dist-desktop`。缩略图 URL 为 root 相对
/// `/api/...`（桌面构建以空串 `VITE_THUMBNAIL_BASE_URL` 产出），任意 history 路由下
/// 解析结果恒落 `/api` 前缀，由协议处理器出站转发后端；桌面壳的全部浏览器流量
/// （api / 资源 / 快照上报）都经本协议承接，不经过任何 socket。
#[derive(RustEmbed)]
#[folder = "dist-desktop"]
struct Frontend;

/// 按扩展名返回 Content-Type。
fn content_type_for(ext: &str) -> &'static str {
    match ext {
        "js" => "application/javascript",
        "css" => "text/css",
        // html 由协议处理器动态注入后返回；带 charset 使浏览器不做编码嗅探，
        // 保证注入脚本中的非 ASCII 快照数据不受 <meta charset> 位置影响
        "html" => "text/html; charset=utf-8",
        "svg" => "image/svg+xml",
        "png" => "image/png",
        "jpg" | "jpeg" => "image/jpeg",
        "ico" => "image/x-icon",
        "json" => "application/json",
        "wasm" => "application/wasm",
        _ => "application/octet-stream",
    }
}

/// 协议处理器共享状态（经 Builder 闭包 move 进处理器；全程无监听 socket）。
struct ShellState {
    /// 后端子进程端口（/api 出站转发目标）。
    backend_port: u16,
    /// localStorage 快照文件路径 `<数据目录>/frontend-storage/local-storage.json`。
    snapshot_path: std::path::PathBuf,
    /// 共享出站客户端（连接池复用；仅出站连接后端，无任何监听）。
    http: reqwest::Client,
    /// 驱动异步 reqwest 的运行时。协议回调在 GUI 主线程触发，实际转发在独立线程
    /// block_on 执行，绝不阻塞消息循环。
    rt: tokio::runtime::Runtime,
}

impl ShellState {
    fn new(backend_port: u16, snapshot_path: std::path::PathBuf) -> Self {
        Self {
            backend_port,
            snapshot_path,
            http: reqwest::Client::new(),
            rt: tokio::runtime::Builder::new_multi_thread()
                .enable_all()
                .build()
                .expect("failed to start tokio runtime for protocol handler"),
        }
    }
}

/// 内嵌资源命中应答：纯内存读取，可在协议回调线程直接返回。
/// 未命中（含 index.html 与空路径）返回 None，交由动态路由走注入式 SPA 回退。
fn embedded_response(path: &str) -> Option<Response<Vec<u8>>> {
    let path = path.trim_start_matches('/');
    if path.is_empty() || path == "index.html" {
        return None;
    }
    let data = Frontend::get(path)?;
    let ext = path.rsplit('.').next().unwrap_or("");
    Response::builder()
        .header(header::CONTENT_TYPE, content_type_for(ext))
        .body(data.data.into_owned())
        .ok()
}

/// 协议处理器入口（注册于 [`SCHEME`]）。回调在 GUI 主线程触发：
///
/// - 内嵌资源命中 → 纯内存读取，立即应答（图片等大流量请求零线程开销）
/// - 其余（出站转发 / 快照落盘 / SPA 回退含磁盘读取）→ 移到独立线程执行，
///   完成后经 responder 回填响应——绝不阻塞消息循环
fn handle_protocol(
    state: &Arc<ShellState>,
    request: Request<Vec<u8>>,
    responder: tauri::UriSchemeResponder,
) {
    let is_api = {
        let path = request.uri().path();
        path == "/api" || path.starts_with("/api/")
    };
    let is_storage_post =
        request.method() == Method::POST && request.uri().path() == "/__internal/storage";
    if !is_api && !is_storage_post {
        if let Some(response) = embedded_response(request.uri().path()) {
            responder.respond(response);
            return;
        }
    }
    let state = Arc::clone(state);
    std::thread::spawn(move || {
        let response = state.rt.block_on(route_dynamic(&state, request));
        responder.respond(response);
    });
}

/// 动态路由：/api 转发后端、存储快照落盘、其余一律注入式 SPA 回退
/// （每次响应都重读磁盘快照并注入接管脚本，刷新页面即拿到最新快照）。
async fn route_dynamic(state: &ShellState, request: Request<Vec<u8>>) -> Response<Vec<u8>> {
    let is_api = {
        let path = request.uri().path();
        path == "/api" || path.starts_with("/api/")
    };
    if is_api {
        return proxy_api(state, request).await;
    }
    if request.method() == Method::POST && request.uri().path() == "/__internal/storage" {
        return handle_storage_post(state, request);
    }
    serve_index_with_snapshot(&state.snapshot_path)
}

/// `/api` 与 `/api/*` 出站转发到后端端口：path+query 原样拼接，请求体全量缓冲后
/// 转发（业务请求均为小 JSON），响应状态码与头透传（剔除 content-length，避免与
/// 重算值冲突）、请求头剔除 host/content-length（由转发方按 body 重设）。
/// 连接失败 / 响应体读取失败一律 502。
async fn proxy_api(state: &ShellState, request: Request<Vec<u8>>) -> Response<Vec<u8>> {
    let (parts, body) = request.into_parts();
    let pq = parts
        .uri
        .path_and_query()
        .map(|pq| pq.as_str().to_owned())
        .unwrap_or_else(|| parts.uri.path().to_owned());
    let url = format!("http://127.0.0.1:{}{}", state.backend_port, pq);
    let mut rb = state.http.request(parts.method, &url);
    for (k, v) in parts.headers.iter() {
        let name = k.as_str();
        if name.eq_ignore_ascii_case("host") || name.eq_ignore_ascii_case("content-length") {
            continue;
        }
        rb = rb.header(name, v.clone());
    }
    let resp = match rb.body(body).send().await {
        Ok(resp) => resp,
        Err(e) => return text_response(StatusCode::BAD_GATEWAY, &e.to_string()),
    };
    let mut builder = Response::builder().status(resp.status().as_u16());
    for (k, v) in resp.headers() {
        if k.as_str().eq_ignore_ascii_case("content-length") {
            continue;
        }
        builder = builder.header(k, v);
    }
    match resp.bytes().await {
        Ok(bytes) => builder.body(bytes.to_vec()).unwrap_or_else(|e| {
            text_response(StatusCode::BAD_GATEWAY, &format!("response build failed: {e}"))
        }),
        Err(e) => text_response(StatusCode::BAD_GATEWAY, &e.to_string()),
    }
}

/// `POST /__internal/storage`：接收 shim 上报的全量快照并原子落盘。
/// 超限 413、非法 JSON 400、落盘失败 500——写入失败对调用方不可静默
/// （响应非 2xx，shim 仅 console.warn 不阻塞 UI）；异常事件写 desktop.log。
fn handle_storage_post(state: &ShellState, request: Request<Vec<u8>>) -> Response<Vec<u8>> {
    let (_, bytes) = request.into_parts();
    if bytes.len() > crate::storage::STORAGE_BODY_LIMIT {
        warn!("存储快照上报被拒：请求体超过 16MB 上限（413）");
        return text_response(
            StatusCode::PAYLOAD_TOO_LARGE,
            "storage snapshot body too large",
        );
    }
    let parsed: serde_json::Map<String, serde_json::Value> = match serde_json::from_slice(&bytes)
    {
        Ok(p) => p,
        Err(e) => {
            warn!("存储快照上报被拒：非法 JSON（400）：{e}");
            return text_response(StatusCode::BAD_REQUEST, &format!("invalid json: {e}"));
        }
    };
    let mut snapshot = std::collections::BTreeMap::new();
    for (k, v) in parsed {
        snapshot.insert(k, crate::storage::snapshot_value_to_string(&v));
    }
    if let Err(e) = crate::storage::write_snapshot(&state.snapshot_path, &snapshot) {
        error!(
            "存储快照落盘失败（500）：{}：{e}",
            state.snapshot_path.display()
        );
        return text_response(
            StatusCode::INTERNAL_SERVER_ERROR,
            &format!("persist failed: {e}"),
        );
    }
    text_response(StatusCode::OK, "ok")
}

/// SPA 回退 / index.html 应答：重读磁盘快照并注入接管脚本后返回。
fn serve_index_with_snapshot(snapshot_path: &std::path::Path) -> Response<Vec<u8>> {
    let index = Frontend::get("index.html")
        .map(|d| d.data.into_owned())
        .unwrap_or_default();
    let snapshot = crate::storage::read_snapshot(snapshot_path);
    let html = crate::storage::inject_storage_script(&String::from_utf8_lossy(&index), &snapshot);
    Response::builder()
        .header(header::CONTENT_TYPE, content_type_for("html"))
        .body(html.into_bytes())
        .unwrap()
}

/// 纯文本应答辅助（错误状态 / 存储端点结果）。
fn text_response(status: StatusCode, body: &str) -> Response<Vec<u8>> {
    Response::builder()
        .status(status)
        .header(header::CONTENT_TYPE, "text/plain; charset=utf-8")
        .body(body.as_bytes().to_vec())
        .unwrap()
}

pub fn run() {
    // --hook-helper 子进程模式：全局钩子辅助进程（外部 LL 钩子解锁媒体键 VK 事件）
    if std::env::args().any(|a| a == "--hook-helper") {
        hook_helper_main();
        return;
    }

    // —— 启动准备（无需 app 上下文）：数据目录 / 日志 / 存储目录 / 后端 spawn /
    //    协议处理器共享状态。任一准备环节失败的行为见各自函数。——
    let data_dir = crate::storage::default_data_dir();

    // 日志最先初始化（共享配置文件 <数据目录>/config/logging.toml → desktop.log；
    // log4rs 同步写入，无退出 guard）
    crate::logging::init(&data_dir);

    // 存储目录创建失败 → 显式报错退出，不静默。
    if let Err(e) = crate::storage::ensure_storage_dir(&data_dir) {
        error!(
            "无法创建前端存储目录 {}：{e}",
            crate::storage::storage_dir(&data_dir).display()
        );
        std::process::exit(1);
    }
    info!(
        "frontend-storage 目录已就绪 {}",
        crate::storage::storage_dir(&data_dir).display()
    );

    // 启动前经实例发现查询同数据目录已有后端实例：命中则复用其回环端口、不拉起
    // 内嵌后端；未命中 / 无应答 / 解析失败走既有拉起流程。
    let own_data_dir = std::fs::canonicalize(&data_dir)
        .ok()
        .and_then(|path| path.into_os_string().into_string().ok());
    let reused_port = own_data_dir.as_deref().and_then(|own| {
        query_instance_answers().into_iter().find_map(|answer| {
            if answer.data_dir != own {
                return None;
            }
            crate::instance::loopback_port(&answer.addresses)
        })
    });
    let (backend_port, backend_child) = match reused_port {
        Some(port) => {
            info!("复用已有后端实例 127.0.0.1:{port}");
            (port, None)
        }
        None => {
            let (port, child) = spawn_backend(&data_dir);
            (port, Some(child))
        }
    };

    // 协议处理器状态：闭包 move 持有，全程无监听 socket
    let shell_state = Arc::new(ShellState::new(
        backend_port,
        crate::storage::snapshot_path(&data_dir),
    ));
    info!("自定义协议 scheme={SCHEME} origin={SCHEME_ORIGIN}/（进程内回调，壳零监听；/api 出站转发 127.0.0.1:{backend_port}）");

    tauri::Builder::default()
        .register_asynchronous_uri_scheme_protocol(SCHEME, move |_ctx, request, responder| {
            handle_protocol(&shell_state, request, responder);
        })
        .on_page_load(|_webview, payload| {
            let event = match payload.event() {
                PageLoadEvent::Started => "Started",
                PageLoadEvent::Finished => "Finished",
            };
            info!("页面加载 {event} {}", payload.url());
        })
        .setup(move |app| {
            // 启动全局钩子辅助进程：同 exe 带 --hook-helper 参数，无窗口常驻
            let helper = std::process::Command::new(std::env::current_exe().expect("current exe"))
                .arg("--hook-helper")
                .creation_flags(CREATE_NO_WINDOW)
                .spawn()
                .ok();
            app.manage(Mutex::new(Some(ChildProcesses {
                backend: backend_child,
                helper,
            })));

            let window = app.get_webview_window("main").expect("main window");

            // 保存窗口句柄供 LL 钩子线程 dispatch 用
            *HOOK.lock().unwrap() = Some(HookState { window: window.clone() });

            // LL 钩子须装在独立消息循环线程（tauri 主线程不泵钩子消息）
            std::thread::spawn(ll_hook_thread);

            // 就绪门控：窗口隐藏创建，出站 TCP 探测后端端口连通（≤10s）后
            // 导航到协议 origin 并显示窗口——避免首屏 API 全 502
            std::thread::spawn(move || {
                for _ in 0..100 {
                    if std::net::TcpStream::connect((
                        std::net::Ipv4Addr::new(127, 0, 0, 1),
                        backend_port,
                    ))
                    .is_ok()
                    {
                        info!("后端连通探测成功 127.0.0.1:{backend_port}");
                        let url: tauri::Url = format!("{SCHEME_ORIGIN}/").parse().unwrap();
                        match window.navigate(url) {
                            Ok(()) => {}
                            Err(e) => error!("导航调用失败（{SCHEME_ORIGIN}）：{e}"),
                        }
                        if let Err(e) = window.show() {
                            error!("窗口显示调用失败：{e}");
                        }
                        info!("导航完成 {SCHEME_ORIGIN}/，窗口已显示");
                        return;
                    }
                    std::thread::sleep(Duration::from_millis(100));
                }
                error!(
                    "导航失败：后端端口 {backend_port} 连通探测约 10 秒仍未就绪，放弃导航（窗口保持隐藏）"
                );
            });

            Ok(())
        })
        .on_window_event(|window, event| {
            // 窗口销毁时杀掉后端与全局钩子辅助子进程
            if let tauri::WindowEvent::Destroyed = event {
                if let Some(state) = window.try_state::<Mutex<Option<ChildProcesses>>>() {
                    if let Some(mut procs) = state.lock().unwrap().take() {
                        if let Some(mut b) = procs.backend.take() {
                            let _ = b.kill();
                        }
                        if let Some(mut h) = procs.helper.take() {
                            let _ = h.kill();
                        }
                    }
                }
                info!("窗口销毁：后端与钩子辅助子进程已清理，desktop 退出");
            }
        })
        .run(tauri::generate_context!())
        .expect("error while running tauri application");
}
