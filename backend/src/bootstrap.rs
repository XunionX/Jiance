// Copyright 2026 Arayuz
// SPDX-License-Identifier: AGPL-3.0-only

//! 进程启动装配（thin bin）。
//!
//! 能力：
//! - CLI 解析
//! - 数据目录就绪
//! - 日志初始化
//! - 依赖组装与 HTTP 服务启动
//! - 压缩包缓存状态周期刷写与优雅退出
//!
//! 注意：整体置于 lib 侧，使启动期日志的模块路径天然落在 `jiance_backend::*` 命名空间下。

use std::net::SocketAddr;
use std::path::PathBuf;
use std::sync::Arc;

use axum::response::{IntoResponse, Response};
use clap::Parser;
use sqlx::sqlite::SqlitePoolOptions;
use tower_http::cors::CorsLayer;

use crate::config::AppConfig;
use crate::db;
use crate::handlers;
use crate::models::compression_cache as compression_cache_models;
use crate::models::dict::DictEntry;
use crate::models::label::{LabelVolumeEventHandler, SourceMetadata};
use crate::models::settings::SettingsModuleRegistration;
use crate::models::volume_event::EventHandlers;
use crate::models::volume_kind::VolumeKind;
use crate::services::compression_cache;
use crate::services::label;
use crate::services::library;
use crate::services::model_manager;
use crate::services::recognition;
use crate::services::settings;
use crate::services::task;
use crate::services::translation;
use crate::services::volume;
use crate::services::volume::{
    AddedWriteHandler, CachePurgeHandler, ContentProbeWriteHandler, HandleInvalidateHandler,
    MovedWriteHandler, RemovedWriteHandler, RenamedWriteHandler, ResetWriteHandler,
};
use crate::AppState;

/// CLI 参数：端口、绑定地址、数据目录，均可用同名环境变量覆写（clap env）。
// command name 为 CLI 程序名（与 binary 名一致，clap derive 仅接受字面量），
// 与数据目录项目名（config::APP_NAME，构建参数 JIANCE_APP_NAME 注入）解耦。
#[derive(Parser)]
#[command(name = "jiance", about = "简册 - Comic reader backend")]
struct Cli {
    #[arg(long, env = "JIANCE_PORT", default_value = "8080")]
    port: u16,

    #[arg(long, env = "JIANCE_HOST", default_value = "0.0.0.0")]
    host: String,

    #[arg(long, env = "JIANCE_DATA_DIR")]
    data_dir: Option<PathBuf>,
}

/// 未匹配任何路由的请求：返回统一 404 JSON（错误格式与 `AppError` 响应一致）。
async fn fallback_404() -> Response {
    (
        axum::http::StatusCode::NOT_FOUND,
        axum::Json(serde_json::json!({ "error": "Not found" })),
    )
        .into_response()
}

/// 标签来源清单的单行日志文本，如 `path（路径目录） / bracket（括号识别）`。
fn format_sources(sources: &[SourceMetadata]) -> String {
    sources
        .iter()
        .map(|m| format!("{}（{}）", m.source_type, m.display_name))
        .collect::<Vec<_>>()
        .join(" / ")
}

/// 卷事件处理方清单的单行日志文本：逐事件列出处理方名，如 `VolumeMoved → a、b；...`。
fn format_events(handlers: &[EventHandlers]) -> String {
    handlers
        .iter()
        .map(|entry| format!("{} → {}", entry.event_type.as_str(), entry.handlers.join("、")))
        .collect::<Vec<_>>()
        .join("；")
}

/// 等待 Ctrl+C；Unix 同时等待 SIGTERM。
async fn wait_for_shutdown_signal() {
    let ctrl_c = async {
        tokio::signal::ctrl_c()
            .await
            .expect("failed to install Ctrl+C handler");
    };

    #[cfg(unix)]
    {
        use tokio::signal::unix::{signal, SignalKind};

        let mut sigterm = signal(SignalKind::terminate()).expect("failed to install SIGTERM handler");
        tokio::select! {
            _ = ctrl_c => {}
            _ = sigterm.recv() => {}
        }
    }

    #[cfg(not(unix))]
    {
        ctrl_c.await;
    }
}

/// 进程入口：须且仅须由 bin 的 `main` 调用一次。
pub async fn run() {
    let cli = Cli::parse();

    let config = AppConfig::load(cli.data_dir);
    AppConfig::ensure_dirs()
        .expect("Failed to create data directories (check --data-dir is writable)");

    // 单实例判定：查询本机在跑实例，命中同数据目录则打印其地址并以非 0 退出
    let own_data_dir = config
        .data_dir()
        .canonicalize()
        .ok()
        .and_then(|path| path.into_os_string().into_string().ok());
    if let Some(existing) = crate::util::instance::query()
        .into_iter()
        .find(|answer| Some(answer.data_dir.as_str()) == own_data_dir.as_deref())
    {
        let address = existing
            .addresses
            .iter()
            .find(|address| address.starts_with("127.0.0.1:"))
            .or_else(|| existing.addresses.first());
        match address {
            Some(address) => eprintln!("该数据目录已有后端实例在运行：http://{address}"),
            None => eprintln!("该数据目录已有后端实例在运行"),
        }
        std::process::exit(1);
    }

    // 日志初始化需数据目录就绪：配置文件与日志文件路径均派生自数据目录
    crate::logging::init(config.data_dir());
    log::info!("Data directory: {}", config.data_dir().display());

    let db_url = AppConfig::database_url();
    log::info!("Connecting to database: {}", db_url);

    let pool = SqlitePoolOptions::new()
        .max_connections(5)
        .connect(&db_url)
        .await
        .expect("Failed to connect to database");

    if let Err(err) = db::run_migrations(&pool).await {
        log::error!("数据库迁移失败，进程退出：{}", err);
        std::process::exit(1);
    }

    let sync_db = match db::SyncDatabase::new(pool.connect_options().get_filename()) {
        Ok(sync_db) => sync_db,
        Err(err) => {
            log::error!("同步数据库对象初始化失败，进程退出：{}", err);
            std::process::exit(1);
        }
    };

    let settings_service = settings::init(pool.clone());

    let task_service = task::init();

    let library = library::init(pool.clone(), sync_db.clone());

    let cache_service = match compression_cache::init(
        pool.clone(),
        sync_db.clone(),
        task_service.clone(),
        library.clone(),
    )
    .await
    {
        Ok(cache_service) => cache_service,
        Err(err) => {
            log::error!("压缩包缓存状态加载失败，进程退出：{}", err);
            std::process::exit(1);
        }
    };
    if let Err(err) = settings_service
        .register_module(SettingsModuleRegistration {
            definition: compression_cache_models::module_def(),
            update: Arc::new(cache_service.clone()),
        })
        .await
    {
        log::error!("压缩包缓存设置模块注册失败，进程退出：{}", err);
        std::process::exit(1);
    }
    cache_service.initialize().await;

    let volumes = volume::init(pool.clone(), cache_service.clone(), task_service.clone());
    if let Err(err) = settings_service
        .register_module(volumes.settings_registration())
        .await
    {
        log::error!("设置模块注册失败，进程退出：{}", err);
        std::process::exit(1);
    }
    if let Err(err) = volumes.initialize() {
        log::error!("卷服务初始化失败，进程退出：{}", err);
        std::process::exit(1);
    }

    log::info!("设置模块注册完成");

    // 标签服务：由 label::init 构造并逐来源实现注册
    let labels = label::init(pool.clone(), volumes.clone());
    let sources: Vec<SourceMetadata> = labels
        .label_generators()
        .iter()
        .map(|generator| generator.metadata())
        .collect();
    log::info!("标签来源注册表：{}", format_sources(&sources));

    // 类型字典同步：各域清单的单一来源是各所有者模块的 Rust 常量声明；bootstrap 逐域一行把当前
    // 实现的清单写入 `dict` 表（幂等、只增不删），不抄写清单。任一步失败即退出。
    if let Err(err) = db::sync_dict(
        &pool,
        crate::models::volume_kind::DICT_DOMAIN,
        VolumeKind::dict_entries(),
    )
    .await
    {
        log::error!("类型字典同步失败，进程退出：{}", err);
        std::process::exit(1);
    }
    let label_dict_entries: Vec<DictEntry> = labels
        .label_types()
        .into_iter()
        .map(|label_type| DictEntry {
            name: label_type.name,
            label: label_type.display_name,
            order: label_type.order,
        })
        .collect();
    if let Err(err) = db::sync_dict(
        &pool,
        crate::models::label::DICT_DOMAIN,
        &label_dict_entries,
    )
    .await
    {
        log::error!("类型字典同步失败，进程退出：{}", err);
        std::process::exit(1);
    }
    if let Err(err) = db::sync_dict(
        &pool,
        crate::models::scan::DICT_DOMAIN,
        crate::models::scan::dict_entries(),
    )
    .await
    {
        log::error!("类型字典同步失败，进程退出：{}", err);
        std::process::exit(1);
    }
    log::info!(
        "类型字典：{} [{}] / {} [{}] / {} [{}]",
        crate::models::volume_kind::DICT_DOMAIN,
        VolumeKind::dict_entries()
            .iter()
            .map(|e| e.name)
            .collect::<Vec<_>>()
            .join(", "),
        crate::models::label::DICT_DOMAIN,
        labels
            .label_types()
            .iter()
            .map(|t| t.name)
            .collect::<Vec<_>>()
            .join(", "),
        crate::models::scan::DICT_DOMAIN,
        crate::models::scan::dict_entries()
            .iter()
            .map(|e| e.name)
            .collect::<Vec<_>>()
            .join(", ")
    );

    // 卷事件管理器：各领域模块导出处理方，注册调用集中写在此处。
    // 顺序契约：卷记录写入方（唯一写 volume 行、回填新增 id 的一方）必须在每个事件类型的
    // 处理方池中第一个注册；依赖其回填结果的处理方（标签来源）注册在其后。
    // 全库重置（管理命令，各域清空本域数据）：各来源清空本来源生成的标签与关联，manual 不是任何
    // 来源生成的，不在重置范围内。
    // 卷域写入方：唯一写 volume 行、回填新增 id，每个事件类型第一个注册；重置时清卷索引与缩略图目录
    library.on_volume_added(Arc::new(AddedWriteHandler));
    library.on_volume_removed(Arc::new(RemovedWriteHandler));
    library.on_volume_moved(Arc::new(MovedWriteHandler));
    library.on_volume_renamed(Arc::new(RenamedWriteHandler));
    library.on_volume_content_changed(Arc::new(ContentProbeWriteHandler));
    library.on_volume_reset(Arc::new(ResetWriteHandler::new(volumes.clone())));
    // 标签来源：各标签生成实现返回本来源要注册的卷事件处理方，逐个登记到卷事件管理器。
    for generator in labels.label_generators() {
        for handler in generator.volume_event_handlers() {
            match handler {
                LabelVolumeEventHandler::Added(h) => library.on_volume_added(h),
                LabelVolumeEventHandler::Moved(h) => library.on_volume_moved(h),
                LabelVolumeEventHandler::Renamed(h) => library.on_volume_renamed(h),
                LabelVolumeEventHandler::Removed(h) => library.on_volume_removed(h),
                LabelVolumeEventHandler::Reset(h) => library.on_volume_reset(h),
            }
        }
    }
    // 页缓存清理：内容变化 / 删卷后清该卷页缓存（提交后任务）
    library.on_volume_content_changed(Arc::new(CachePurgeHandler::new(volumes.clone())));
    library.on_volume_removed(Arc::new(CachePurgeHandler::new(volumes.clone())));
    // 句柄失效：移动 / 改名 / 内容变化后失效该卷文件句柄（提交后任务）
    library.on_volume_moved(Arc::new(HandleInvalidateHandler::new(volumes.clone())));
    library.on_volume_renamed(Arc::new(HandleInvalidateHandler::new(volumes.clone())));
    library.on_volume_content_changed(Arc::new(HandleInvalidateHandler::new(volumes.clone())));
    // 压缩包缓存状态清理：内容变化 / 删卷后清理该批卷的缓存账目（提交后任务）
    library.on_volume_content_changed(cache_service.content_changed_handler());
    library.on_volume_removed(cache_service.removed_handler());
    log::info!("卷事件管理器：{}", format_events(&library.describe_events()));

    // 自动翻译功能点：模型管理加载清单并管理固定模型目录；识别 / 翻译服务各自装配推理运行时与引擎，
    // 经模型服务按模型名取模型目录。装配层只编排三者构造顺序。
    let models = model_manager::init(AppConfig::models_dir(), task_service.clone()).expect("内置模型清单应可解析");
    let recognition = recognition::init(&models);
    let translation = translation::init(&models);

    let state = AppState {
        pool,
        sync_db: sync_db.clone(),
        library,
        settings: settings_service,
        volumes,
        compression_cache: cache_service.clone(),
        labels,
        recognition,
        translation,
        models,
        task_service,
    };

    let app = axum::Router::new()
        .nest("/api", handlers::router(state.clone()))
        .fallback(fallback_404)
        .layer(CorsLayer::permissive())
        .with_state(state);

    let host: std::net::IpAddr = cli
        .host
        .parse()
        .expect("invalid --host value (expected IP address like 127.0.0.1)");
    let addr = SocketAddr::from((host, cli.port));
    log::info!("Listening on http://{}", addr);

    let listener = tokio::net::TcpListener::bind(addr).await.unwrap();
    let bound_addr = listener
        .local_addr()
        .expect("bound TCP listener must have a local address");
    if let Err(err) =
        crate::services::instance::init(config.data_dir().to_path_buf()).register(bound_addr.port())
    {
        eprintln!("实例发现服务启动失败：{err}");
        std::process::exit(1);
    }
    let server = axum::serve(listener, app).with_graceful_shutdown(wait_for_shutdown_signal());
    let server_result = server.await;
    if let Err(err) = cache_service.flush().await {
        log::error!("压缩包缓存状态退出刷写失败：{}", err);
    }
    if let Err(err) = server_result {
        log::error!("HTTP 服务运行失败：{}", err);
        std::process::exit(1);
    }
}
