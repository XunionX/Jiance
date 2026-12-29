// Copyright 2026 Arayuz
// SPDX-License-Identifier: AGPL-3.0-only

//! 压缩包缓存设置应用与逐条目录迁移编排。
//!
//! 能力：
//! - 校验并原子应用缓存目录、读取阈值与磁盘容量配置
//! - 以串行循环逐卷迁移缓存，失败卷在本轮后续选择中被排除
//! - 在启动与新触发后执行迁移，在清空目录时保留在途迁移
//! - 解压前按解压后总大小准入容量，并按最近使用时间淘汰其他卷
//! - 执行单卷解压与落位
//! - 提供读取入口的缓存决策（原包 / 缓存目录 / 发起解压任务）
//! - 确保同卷至多一个未结束的解压任务，创建后启动并返回任务 id
//! - 以输入条件哈希标签与重试无效属性筛选同输入的阻断性失败，直接返回该失败错误、不新建任务
//! - 周期刷写缓存账目并提供退出刷写入口
//!
//! 契约：
//! - 设置校验与非空目录目标刷新成功后发布新配置，并在后台触发迁移
//! - 源缺失且目标存在时登记实际目录；两者缺失时结束本轮迁移
//! - 新触发使旧循环在当前单卷任务结束后退出，新循环按最新目标重新开始
//! - 清空目录只停用缓存，不打断已启动迁移；迁移继续收敛到本轮目标
//! - 解压任务标签记录所属卷 id 与输入条件哈希（内容指纹、缓存目录、容量上限计算）；
//!   任务详情记录任务信息（卷显示标题、缓存目录、容量上限）
//! - 同输入条件（哈希一致）的阻断性失败（重试无效：确定性失败与文件读取失败）阻断重复创建，
//!   输入条件变化自然失效；可重试失败不阻断
//!
//! 边界：不执行页面读取。设计见 `docs/大型压缩包图片缓存.md`。

use std::collections::hash_map::DefaultHasher;
use std::collections::HashMap;
use std::hash::{Hash, Hasher};
use std::io::ErrorKind;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{Duration, SystemTime, UNIX_EPOCH};

use async_trait::async_trait;
use sqlx::SqlitePool;
use tokio::sync::Mutex as AsyncMutex;

use crate::db::SyncDatabase;
use crate::error::AppError;
use crate::models::compression_cache::CacheDecision;
use crate::models::compression_cache::{DEFAULT_CACHE_DIR, DEFAULT_CAPACITY_BYTES, DEFAULT_THRESHOLD_BYTES, KEY_CACHE_DIR, KEY_CAPACITY, KEY_THRESHOLD, MODULE_NAME};
use crate::models::settings::SettingsUpdateHandler;
use crate::models::task::{
    CreateTaskRequest, StopSignal, TaskErrorInfo, TaskErrorKind, TaskHandle, TaskListQuery, TaskStatus, TaskView,
};
use crate::models::volume::Volume;
use crate::models::volume_event::{DeferredTask, EventContext, VolumeContentChangedEvent, VolumeEventHandler, VolumeRemovedEvent};
use crate::models::volume_kind::VolumeKind;
use crate::services::library::LibraryService;
use crate::services::task::TaskService;
use crate::util::settings::parse_bounded_integer;

use super::export;
use super::mover::move_volumes;
use super::state::{CacheStateEntry, CompressionCacheStateStore};

/// 压缩包缓存目录迁移任务类型。
const MIGRATION_TASK_TYPE: &str = "compression_cache_move";

/// 压缩包解压任务类型。
const DECOMPRESSION_TASK_TYPE: &str = "decompression";

/// 解压任务标签键：所属卷 id。
const TAG_VOLUME_ID: &str = "volume_id";

/// 解压任务标签键：解压输入条件的哈希。
const TAG_CONDITION_HASH: &str = "condition_hash";

/// 计算解压输入条件的哈希：卷内容指纹、缓存目录与容量上限（字节）三元组的 64 位哈希，
/// 格式化为 16 位小写十六进制字符串。
///
/// 同输入必同值，任一字段不同必不同值（哈希碰撞按同输入处理）。
/// 只保证同一进程内稳定（任务记录随进程消失），不保证跨版本算法稳定。
fn decompression_condition_hash(volume: &Volume, cache_dir: &str, capacity: u64) -> String {
    let mut hasher = DefaultHasher::new();
    volume.content_fingerprint.hash(&mut hasher);
    cache_dir.hash(&mut hasher);
    capacity.hash(&mut hasher);
    format!("{:016x}", hasher.finish())
}

const MIB: u64 = 1024 * 1024;
const GIB: u64 = 1024 * MIB;
const TIB: u64 = 1024 * GIB;
const MIN_THRESHOLD_BYTES: u64 = MIB;
const MAX_THRESHOLD_BYTES: u64 = TIB;
const MIN_CAPACITY_BYTES: u64 = GIB;
const MAX_CAPACITY_BYTES: u64 = 1048576 * GIB;
const FLUSH_INTERVAL: Duration = Duration::from_secs(5);

/// 压缩包缓存配置句柄：共享配置锁与全部配置字段归本类型所有。
///
/// 配置锁由本类型自身持有，字段经访问器读写；克隆共享同一份配置。
#[derive(Clone)]
pub(super) struct CacheConfig {
    inner: Arc<Mutex<CacheConfigData>>,
}

/// 缓存配置数据：缓存目录、读取阈值与容量上限。
struct CacheConfigData {
    cache_dir: String,
    threshold: u64,
    capacity: u64,
}

impl Default for CacheConfig {
    fn default() -> Self {
        Self {
            inner: Arc::new(Mutex::new(CacheConfigData {
                cache_dir: DEFAULT_CACHE_DIR.to_owned(),
                threshold: DEFAULT_THRESHOLD_BYTES,
                capacity: DEFAULT_CAPACITY_BYTES,
            })),
        }
    }
}

impl CacheConfig {
    fn cache_dir(&self) -> String {
        self.inner.lock().unwrap().cache_dir.clone()
    }

    fn threshold(&self) -> u64 {
        self.inner.lock().unwrap().threshold
    }

    fn capacity(&self) -> u64 {
        self.inner.lock().unwrap().capacity
    }

    fn set_cache_dir(&self, cache_dir: String) {
        self.inner.lock().unwrap().cache_dir = cache_dir;
    }

    fn set_threshold(&self, threshold: u64) {
        self.inner.lock().unwrap().threshold = threshold;
    }

    fn set_capacity(&self, capacity: u64) {
        self.inner.lock().unwrap().capacity = capacity;
    }
}

/// 压缩包缓存运行时服务，自持配置、账目与迁移任务。
#[derive(Clone)]
pub struct CompressionCacheService {
    state: CompressionCacheStateStore,
    task_service: TaskService,
    library: LibraryService,
    pool: SqlitePool,
    sync_db: SyncDatabase,
    config: CacheConfig,
    migration_lock: Arc<AsyncMutex<()>>,
    migration_generation: Arc<AtomicU64>,
    decompression_guard: Arc<AsyncMutex<()>>,
    initialized: Arc<AtomicBool>,
}

impl CompressionCacheService {
    /// 接收启动装配提供的缓存账目、配置与运行时依赖，不启动后台任务。
    pub(super) fn new(
        state: CompressionCacheStateStore,
        task_service: TaskService,
        library: LibraryService,
        pool: SqlitePool,
        sync_db: SyncDatabase,
        config: CacheConfig,
    ) -> Self {
        Self {
            state,
            task_service,
            library,
            pool,
            sync_db,
            config,
            migration_lock: Arc::new(AsyncMutex::new(())),
            migration_generation: Arc::new(AtomicU64::new(0)),
            decompression_guard: Arc::new(AsyncMutex::new(())),
            initialized: Arc::new(AtomicBool::new(false)),
        }
    }

    /// 返回内容变更事件的缓存清理处理方：每次调用生成新对象，与服务工作于同一账目。
    pub fn content_changed_handler(&self) -> Arc<dyn VolumeEventHandler<VolumeContentChangedEvent>> {
        struct Cleanup {
            service: CompressionCacheService,
        }

        #[async_trait]
        impl VolumeEventHandler<VolumeContentChangedEvent> for Cleanup {
            fn name(&self) -> &'static str {
                "压缩包缓存状态清理"
            }

            async fn handle(&self, ctx: &mut EventContext<'_>, events: &[VolumeContentChangedEvent]) -> Result<(), AppError> {
                let ids: Vec<i64> = events.iter().map(|event| event.id).filter(|id| self.service.state.contains(*id)).collect();
                if ids.is_empty() {
                    return Ok(());
                }
                let service = self.service.clone();
                ctx.defer(DeferredTask::new("压缩包缓存状态清理", move || {
                    tokio::spawn(async move {
                        service.purge_cached_volumes(&ids).await;
                    });
                }));
                Ok(())
            }
        }

        Arc::new(Cleanup { service: self.clone() })
    }

    /// 返回删卷事件的缓存清理处理方：每次调用生成新对象，与服务工作于同一账目。
    pub fn removed_handler(&self) -> Arc<dyn VolumeEventHandler<VolumeRemovedEvent>> {
        struct Cleanup {
            service: CompressionCacheService,
        }

        #[async_trait]
        impl VolumeEventHandler<VolumeRemovedEvent> for Cleanup {
            fn name(&self) -> &'static str {
                "压缩包缓存状态清理"
            }

            async fn handle(&self, ctx: &mut EventContext<'_>, events: &[VolumeRemovedEvent]) -> Result<(), AppError> {
                let ids: Vec<i64> = events.iter().map(|event| event.id).filter(|id| self.service.state.contains(*id)).collect();
                if ids.is_empty() {
                    return Ok(());
                }
                let service = self.service.clone();
                ctx.defer(DeferredTask::new("压缩包缓存状态清理", move || {
                    tokio::spawn(async move {
                        service.purge_cached_volumes(&ids).await;
                    });
                }));
                Ok(())
            }
        }

        Arc::new(Cleanup { service: self.clone() })
    }

    /// 幂等启动账目周期刷写，并在首次调用时触发一次缓存迁移循环。
    pub async fn initialize(&self) {
        if self.initialized.swap(true, Ordering::SeqCst) {
            return;
        }

        let state = self.state.clone();
        tokio::spawn(async move {
            loop {
                tokio::time::sleep(FLUSH_INTERVAL).await;
                if let Err(err) = state.flush().await {
                    log::error!("压缩包缓存账目周期刷写失败：{}", err);
                }
            }
        });

        self.migration_generation.fetch_add(1, Ordering::SeqCst);
        let service = self.clone();
        tokio::spawn(async move { service.run_migration_loop().await });
    }

    /// 立即刷写全部脏缓存账目。
    pub async fn flush(&self) -> Result<(), sqlx::Error> {
        self.state.flush().await
    }

    /// 判定该卷读取的缓存决策。
    ///
    /// 判定顺序（命中即停）：folder 卷不进入缓存；缓存目录为空（功能停用）或卷源文件大小小于读取阈值时
    /// 直接读原包；以上判定都不查账目。否则查一次账目：实际目录已写入且目录存在时使用缓存并更新最近使用时间，
    /// 已索引时发起解压任务，其余读原包。
    /// 只读缓存配置与账目，不查询卷表，也不打开压缩包。
    pub fn decide(&self, volume: &Volume) -> CacheDecision {
        if volume.source_kind == VolumeKind::Folder {
            return CacheDecision::ReadOriginal;
        }
        if self.config.cache_dir().is_empty() {
            return CacheDecision::ReadOriginal;
        }
        let threshold = self.config.threshold();
        let size_bytes = std::fs::metadata(&volume.source_path).map(|m| m.len()).unwrap_or(0);
        if size_bytes < threshold {
            return CacheDecision::ReadOriginal;
        }
        if let Some(current_dir) = self.state.current_dir(volume.id) {
            if !current_dir.is_empty() && Path::new(&current_dir).is_dir() {
                self.state.touch(volume.id);
                return CacheDecision::UseCache(PathBuf::from(current_dir));
            }
        }
        if volume.indexed != 0 {
            CacheDecision::StartTask
        } else {
            CacheDecision::ReadOriginal
        }
    }

    /// 发起该卷的解压任务，返回任务 id。
    ///
    /// 同卷至多一个未结束任务：按任务类型、未结束状态与 `volume_id` 标签查询任务列表，
    /// 命中时直接返回最新一条的任务 id，不看输入条件；
    /// 否则按任务类型、`Failed` 状态、`volume_id` 与 `condition_hash` 标签及重试无效属性为真
    /// 查询同输入的阻断性失败，命中时取最新一条的错误直接返回、不新建任务；
    /// 可重试失败、输入条件不同（哈希不同）的失败不命中，继续创建任务。
    /// 创建任务时标签写入 `volume_id` 与当前输入条件哈希，`details` 写入任务信息
    /// （卷显示标题、缓存目录、容量上限）；启动成功后返回该任务 id，启动失败时返回错误。
    /// 全程持有异步创建锁，避免并发请求创建两个任务；缓存目录为空（功能停用）时返回错误。
    /// 启动后不查询、不等待任务执行结束。
    pub async fn start_decompression(&self, volume: &Volume) -> Result<String, TaskErrorInfo> {
        let cache_dir = self.config.cache_dir();
        let capacity = self.config.capacity();
        if cache_dir.is_empty() {
            return Err(TaskErrorInfo::internal("压缩包缓存未启用"));
        }

        let _guard = self.decompression_guard.lock().await;

        let condition_hash = decompression_condition_hash(volume, &cache_dir, capacity);
        let volume_tag = volume.id.to_string();

        let unfinished_query = TaskListQuery {
            task_type: Some(DECOMPRESSION_TASK_TYPE.to_owned()),
            statuses: vec![TaskStatus::Created, TaskStatus::Pending, TaskStatus::Running],
            tags: HashMap::from([(TAG_VOLUME_ID.to_owned(), volume_tag.clone())]),
            retry_ineffective: None,
        };
        if let Some(view) = self.task_service.list_tasks(&unfinished_query).last() {
            return Ok(view.task_id());
        }

        let failed_query = TaskListQuery {
            task_type: Some(DECOMPRESSION_TASK_TYPE.to_owned()),
            statuses: vec![TaskStatus::Failed],
            tags: HashMap::from([
                (TAG_VOLUME_ID.to_owned(), volume_tag.clone()),
                (TAG_CONDITION_HASH.to_owned(), condition_hash.clone()),
            ]),
            retry_ineffective: Some(true),
        };
        if let Some(error) = self.task_service.list_tasks(&failed_query).last().and_then(TaskView::error) {
            return Err(error);
        }

        let tags = HashMap::from([
            (TAG_VOLUME_ID.to_owned(), volume_tag),
            (TAG_CONDITION_HASH.to_owned(), condition_hash),
        ]);
        let details = serde_json::json!({
            "volume_title": &volume.display_title,
            "cache_dir": &cache_dir,
            "capacity": capacity,
        });

        let service = self.clone();
        let volume_owned = volume.clone();
        let view = self
            .task_service
            .create_task(
                CreateTaskRequest {
                    task_type: DECOMPRESSION_TASK_TYPE.to_owned(),
                    display_name: Some("解压".to_owned()),
                    tags,
                    details: Some(details),
                },
                async move |task, signal| {
                    let result = service.decompress(&volume_owned, &task, signal).await;
                    if result.is_ok() {
                        task.report_progress(1.0);
                    }
                    result
                },
            )
            .map_err(|err| TaskErrorInfo::internal(format!("创建卷 {} 的解压任务失败：{}", volume.id, err)))?;

        if let Err(err) = self.task_service.start(&view.task_id()) {
            return Err(TaskErrorInfo::internal(format!("启动卷 {} 的解压任务 {} 失败：{}", volume.id, view.task_id(), err)));
        }

        Ok(view.task_id())
    }

    /// 执行该卷的解压与落位流程，成功返回时正式目录已发布且缓存账目已写入。
    ///
    /// 按解压后总大小完成容量准入后，一次导出到临时目录，再重命名发布正式目录并写缓存账目；
    /// 失败时返回错误类型与错误内容，不发布正式目录、不写缓存账目，并清理临时目录。
    /// 卷文件读取类失败返回 `FileRead`，其余失败返回 `Internal`。
    /// 确定性失败（容量准入拒绝、本地缓存目录的检查 / 清理 / 创建 / 发布）与文件读取类失败
    /// （打开导出句柄、读取解压后总大小、导出图片）在返回失败前经任务句柄设置任务属性
    /// `retry_ineffective`（重试无效）；导出句柄准备或导出过程的阻塞任务失败、统计缓存大小、
    /// 写缓存账目、缓存未启用与停止不置位。
    /// 设计见 `docs/大型压缩包图片缓存.md`。
    pub(crate) async fn decompress(&self, volume: &Volume, task: &TaskHandle, signal: StopSignal) -> Result<(), TaskErrorInfo> {
        let cache_root = self.config.cache_dir();
        if cache_root.is_empty() {
            return Err(TaskErrorInfo::internal("压缩包缓存未启用"));
        }
        let cache_root = PathBuf::from(cache_root);
        let source = PathBuf::from(&volume.source_path);
        let temp = cache_root.join(format!(".archive-tmp-{}", volume.id));
        let final_dir = cache_root.join(volume.id.to_string());

        if signal.is_stopped() {
            let stale = temp.clone();
            let _ = tokio::task::spawn_blocking(move || std::fs::remove_dir_all(&stale)).await;
            return Err(TaskErrorInfo::stopped());
        }

        let result = async {
            let kind = volume.source_kind;
            let volume_id = volume.id;
            let open_path = source.clone();
            let task_for_open = task.clone();
            let (handle, size) = tokio::task::spawn_blocking(move || {
                let handle = export::open(kind, open_path).map_err(|err| {
                    task_for_open.report_retry_ineffective();
                    TaskErrorInfo::new(TaskErrorKind::FileRead, format!("打开卷 {volume_id} 的导出句柄失败：{err}"))
                })?;
                let size = handle.decompressed_size().map_err(|err| {
                    task_for_open.report_retry_ineffective();
                    TaskErrorInfo::new(TaskErrorKind::FileRead, format!("读取卷 {volume_id} 的解压后总大小失败：{err}"))
                })?;
                Ok::<_, TaskErrorInfo>((handle, size))
            })
            .await
            .map_err(|err| TaskErrorInfo::internal(format!("准备卷 {volume_id} 的导出句柄的阻塞任务失败：{err}")))??;

            self.ensure_capacity(volume.id, size).await.map_err(|message| {
                task.report_retry_ineffective();
                TaskErrorInfo::internal(message)
            })?;

            for (dir, what) in [(&temp, "解压临时目录"), (&final_dir, "残留缓存目录")] {
                match std::fs::metadata(dir) {
                    Ok(_) => {
                        let stale = dir.clone();
                        tokio::task::spawn_blocking(move || std::fs::remove_dir_all(&stale))
                            .await
                            .map_err(|err| {
                                task.report_retry_ineffective();
                                TaskErrorInfo::internal(format!("清理卷 {} 的{what}的阻塞任务失败：{err}", volume.id))
                            })?
                            .map_err(|err| {
                                task.report_retry_ineffective();
                                TaskErrorInfo::internal(format!("清理卷 {} 的{what}失败：{err}", volume.id))
                            })?;
                    }
                    Err(err) if err.kind() == ErrorKind::NotFound => {}
                    Err(err) => {
                        task.report_retry_ineffective();
                        return Err(TaskErrorInfo::internal(format!("检查卷 {} 的{what}失败：{err}", volume.id)));
                    }
                }
            }
            std::fs::create_dir_all(&temp).map_err(|err| {
                task.report_retry_ineffective();
                TaskErrorInfo::internal(format!("创建卷 {} 的解压临时目录失败：{err}", volume.id))
            })?;

            let target = temp.clone();
            tokio::task::spawn_blocking(move || handle.export_images(&target))
                .await
                .map_err(|err| TaskErrorInfo::internal(format!("导出卷 {} 图片的阻塞任务失败：{err}", volume.id)))?
                .map_err(|err| {
                    task.report_retry_ineffective();
                    TaskErrorInfo::new(TaskErrorKind::FileRead, format!("导出卷 {} 图片失败：{err}", volume.id))
                })?;

            let size_dir = temp.clone();
            let cached_bytes = tokio::task::spawn_blocking(move || crate::util::fs::directory_size(&size_dir, None))
                .await
                .map_err(|err| TaskErrorInfo::internal(format!("统计卷 {} 的缓存图片大小的阻塞任务失败：{err}", volume.id)))?
                .map_err(|err| TaskErrorInfo::internal(format!("统计卷 {} 的缓存图片大小失败：{err}", volume.id)))?;

            if signal.is_stopped() {
                let stale = temp.clone();
                let _ = tokio::task::spawn_blocking(move || std::fs::remove_dir_all(&stale)).await;
                return Err(TaskErrorInfo::stopped());
            }

            std::fs::rename(&temp, &final_dir).map_err(|err| {
                task.report_retry_ineffective();
                TaskErrorInfo::internal(format!("发布卷 {} 缓存目录失败：{err}", volume.id))
            })?;

            self.state
                .upsert(volume.id, cached_bytes as i64, final_dir.to_string_lossy().into_owned())
                .await
                .map_err(|err| TaskErrorInfo::internal(format!("写入卷 {} 的缓存账目失败：{err}", volume.id)))?;

            Ok(())
        }
        .await;

        if result.is_err() {
            let _ = tokio::task::spawn_blocking(move || std::fs::remove_dir_all(&temp)).await;
        }
        result
    }

    /// 解压前按解压后总大小做容量准入，必要时按 LRU 淘汰其他卷。
    ///
    /// 解压后总大小超过容量上限时直接返回错误，不淘汰任何卷；否则反复淘汰最近使用时间最小的
    /// 其他卷，直到账目总大小加上 `size_bytes` 不超过容量上限。每个被淘汰卷的正式目录、
    /// 账目行与内存账目一并清除；单卷清理失败只记日志，不中断淘汰。当前卷不作为淘汰候选。
    async fn ensure_capacity(&self, volume_id: i64, size_bytes: u64) -> Result<(), String> {
        let capacity = self.config.capacity();
        if size_bytes > capacity {
            return Err(format!("压缩包解压后总大小 {size_bytes} 字节超过缓存容量上限 {capacity} 字节"));
        }

        loop {
            let total_bytes = u64::try_from(self.state.total_bytes()).unwrap_or(u64::MAX);
            if total_bytes.saturating_add(size_bytes) <= capacity {
                return Ok(());
            }

            let Some(victim) = self.state.least_recently_used(volume_id) else {
                return Err(format!("缓存容量不足：当前总占用 {total_bytes} 字节，本卷所需 {size_bytes} 字节，容量上限 {capacity} 字节，且没有其他可淘汰的缓存卷"));
            };

            self.purge_cached_volumes(&[victim]).await;
        }
    }

    /// 清理这些卷的缓存：删除正式目录与临时目录、删除账目行并清除内存账目。
    ///
    /// 逐卷处理，任一步失败只记日志并继续；账目查询、目录删除与账目删除等同步数据库 / 文件系统
    /// 操作在阻塞线程池执行，内存账目在清理后移除。
    async fn purge_cached_volumes(&self, ids: &[i64]) {
        for &id in ids {
            let state = self.state.clone();
            let sync_db = self.sync_db.clone();
            let cache_dir = self.config.cache_dir();
            let result = tokio::task::spawn_blocking(move || {
                let mut directories = Vec::new();
                if let Some(current_dir) = state.current_dir(id) {
                    if !current_dir.is_empty() {
                        directories.push(PathBuf::from(current_dir));
                    }
                }
                if !cache_dir.is_empty() {
                    directories.push(PathBuf::from(&cache_dir).join(format!(".archive-tmp-{id}")));
                }
                for path in directories {
                    if !path.exists() {
                        continue;
                    }
                    let directory = path.display().to_string();
                    if let Err(err) = std::fs::remove_dir_all(&path) {
                        log::error!("删除卷 {id} 的缓存目录 {directory} 失败：{err}");
                    }
                }
                if let Err(err) = sync_db.execute_sync(
                    "DELETE FROM compression_cache_state WHERE volume_id = ?",
                    &[&id],
                ) {
                    log::error!("删除卷 {id} 的缓存账目失败：{err}");
                }
            })
            .await;
            if let Err(err) = result {
                log::error!("执行卷 {id} 的缓存清理阻塞任务失败：{err}");
            }
            self.state.forget(&[id]);
        }
    }

    fn validate_cache_dir(&self, raw_cache_dir: &str) -> Result<String, String> {
        let cache_dir = raw_cache_dir.trim().to_owned();
        if cache_dir.is_empty() {
            return Ok(cache_dir);
        }

        let raw = cache_dir.trim();
        let candidate_path = std::fs::canonicalize(raw).map_err(|err| format!("缓存目录无法访问「{raw}」：{err}"))?;
        let metadata = std::fs::metadata(&candidate_path).map_err(|err| format!("无法读取缓存目录元数据「{}」：{}", candidate_path.display(), err))?;
        if !metadata.is_dir() {
            return Err(format!("缓存目录不是目录：{raw}"));
        }

        let library_roots = self.library.list_library_roots().map_err(|err| match err {
            AppError::Internal(message) => message,
            error => error.to_string(),
        })?;
        for library_root in library_roots {
            if library_root.path.trim().is_empty() {
                continue;
            }
            let root = match std::fs::canonicalize(&library_root.path) {
                Ok(path) => path,
                Err(err) if err.kind() == ErrorKind::NotFound => continue,
                Err(err) => {
                    return Err(format!("无法解析库根路径「{}」：{}", library_root.path, err));
                }
            };
            if candidate_path.starts_with(&root) {
                return Err(format!("缓存目录「{}」不能位于库根「{}」内", candidate_path.display(), root.display()));
            }
        }

        let timestamp = SystemTime::now().duration_since(UNIX_EPOCH).map_err(|err| format!("无法生成缓存目录探测文件名：{}", err))?;
        let probe = candidate_path.join(format!(".jiance-compression-cache-write-test-{}-{}", std::process::id(), timestamp.as_nanos()));
        let file = std::fs::OpenOptions::new()
            .write(true)
            .create_new(true)
            .open(&probe)
            .map_err(|err| format!("缓存目录不可写「{}」：{}", candidate_path.display(), err))?;
        drop(file);
        std::fs::remove_file(&probe).map_err(|err| format!("无法删除缓存目录探测文件「{}」：{}", probe.display(), err))?;
        Ok(candidate_path.to_string_lossy().into_owned())
    }

    fn validate_threshold(&self, raw: &str) -> Result<u64, String> {
        parse_bounded_integer(raw, MIN_THRESHOLD_BYTES, MAX_THRESHOLD_BYTES).map_err(|err| format!("设置 {MODULE_NAME}.{KEY_THRESHOLD} 的{err}"))
    }

    fn validate_capacity(&self, raw: &str) -> Result<u64, String> {
        parse_bounded_integer(raw, MIN_CAPACITY_BYTES, MAX_CAPACITY_BYTES).map_err(|err| format!("设置 {MODULE_NAME}.{KEY_CAPACITY} 的{err}"))
    }

    fn update_cache_dir(&self, cache_dir: String) -> Result<(), String> {
        let current = self.config.cache_dir();
        let should_migrate = current != cache_dir && !cache_dir.is_empty();
        if should_migrate {
            // 同步数据库写不在配置锁内执行：数据库失败时不更新内存配置
            let separator = std::path::MAIN_SEPARATOR.to_string();
            self.sync_db
                .execute_sync("UPDATE compression_cache_state SET target_dir = rtrim(?, ?) || ? || volume_id", &[&cache_dir, &separator.as_str(), &separator.as_str()])
                .map_err(|err| format!("刷新压缩包缓存目标目录失败：{err}"))?;
        }
        self.config.set_cache_dir(cache_dir);

        if should_migrate {
            self.migration_generation.fetch_add(1, Ordering::SeqCst);
            let service = self.clone();
            tokio::spawn(async move { service.run_migration_loop().await });
        }
        Ok(())
    }

    fn update_threshold(&self, threshold: u64) {
        self.config.set_threshold(threshold);
    }

    fn update_capacity(&self, capacity: u64) {
        self.config.set_capacity(capacity);
    }

    async fn run_migration_loop(&self) {
        let _migration_guard = self.migration_lock.lock().await;
        let generation = self.migration_generation.load(Ordering::SeqCst);
        let mut failed_ids = Vec::new();
        loop {
            if generation != self.migration_generation.load(Ordering::SeqCst) {
                return;
            }

            let mut sql = "SELECT volume_id, size_bytes, last_used_at, current_dir, target_dir \
                 FROM compression_cache_state \
                 WHERE current_dir != target_dir"
                .to_owned();
            if !failed_ids.is_empty() {
                let placeholders = std::iter::repeat_n("?", failed_ids.len()).collect::<Vec<_>>().join(",");
                sql.push_str(&format!(" AND volume_id NOT IN ({placeholders})"));
            }
            sql.push_str(" ORDER BY volume_id ASC LIMIT 1");

            let mut query = sqlx::query_as::<_, CacheStateEntry>(&sql);
            for volume_id in &failed_ids {
                query = query.bind(volume_id);
            }
            let entry = match query.fetch_optional(&self.pool).await {
                Ok(Some(entry)) => entry,
                Ok(None) => return,
                Err(err) => {
                    log::error!("读取压缩包缓存迁移条目失败：{}", err);
                    return;
                }
            };
            if generation != self.migration_generation.load(Ordering::SeqCst) {
                return;
            }

            let move_entry = entry.clone();
            let view = match self.task_service.create_task(
                CreateTaskRequest {
                    task_type: MIGRATION_TASK_TYPE.to_owned(),
                    display_name: Some("迁移压缩缓存".to_owned()),
                    tags: HashMap::new(),
                    details: None,
                },
                async move |task, _| {
                    let result = tokio::task::spawn_blocking(move || {
                        let entries = [move_entry];
                        move_volumes(&entries)
                    })
                    .await;
                    match result {
                        Ok(Ok(())) => {
                            task.report_progress(1.0);
                            Ok(())
                        }
                        Ok(Err(reason)) => Err(TaskErrorInfo::internal(reason)),
                        Err(err) => Err(TaskErrorInfo::internal(format!("压缩包缓存迁移阻塞任务执行失败：{}", err))),
                    }
                },
            ) {
                Ok(view) => view,
                Err(err) => {
                    log::error!("执行压缩包缓存迁移条目 {} 失败：创建压缩包缓存迁移任务失败：{}", entry.volume_id, err);
                    return;
                }
            };

            let task_id = view.task_id();
            if let Err(err) = self.task_service.start(&task_id) {
                log::error!("执行压缩包缓存迁移条目 {} 失败：启动压缩包缓存迁移任务 {} 失败：{}", entry.volume_id, task_id, err);
                return;
            }

            let view = match self.task_service.watch(&task_id).await {
                Ok(view) => view,
                Err(err) => {
                    log::error!("执行压缩包缓存迁移条目 {} 失败：等待压缩包缓存迁移任务 {} 结束失败：{}", entry.volume_id, task_id, err);
                    return;
                }
            };
            let status = view.status();
            if status != TaskStatus::Succeeded {
                log::error!("压缩包缓存迁移条目 {} 未成功，状态：{:?}", entry.volume_id, status);
                failed_ids.push(entry.volume_id);
                continue;
            }

            if let Err(err) = self.state.update_current_dir(entry.volume_id, entry.target_dir.clone()).await {
                log::error!("更新卷 {} 的缓存实际目录失败：{}", entry.volume_id, err);
                failed_ids.push(entry.volume_id);
            }
        }
    }
}

impl SettingsUpdateHandler for CompressionCacheService {
    fn apply(&self, settings: &HashMap<String, String>) -> Result<(), String> {
        let raw_cache_dir = settings.get(KEY_CACHE_DIR);
        let raw_threshold = settings.get(KEY_THRESHOLD);
        let raw_capacity = settings.get(KEY_CAPACITY);

        let cache_dir = raw_cache_dir.map(|raw| self.validate_cache_dir(raw)).transpose()?;
        let threshold = raw_threshold.map(|raw| self.validate_threshold(raw)).transpose()?;
        let capacity = raw_capacity.map(|raw| self.validate_capacity(raw)).transpose()?;

        if let Some(cache_dir) = cache_dir {
            self.update_cache_dir(cache_dir)?;
        }
        if let Some(threshold) = threshold {
            self.update_threshold(threshold);
        }
        if let Some(capacity) = capacity {
            self.update_capacity(capacity);
        }
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    /// 构造仅用于输入条件哈希计算的卷记录：可指定内容指纹。
    fn volume(content_fingerprint: Option<&str>) -> Volume {
        Volume {
            id: 1,
            source_path: "/archive/demo.zip".to_owned(),
            library_root_id: None,
            path_under_library_root: String::new(),
            source_kind: VolumeKind::Zip,
            display_title: "demo".to_owned(),
            page_count: 1,
            disk_usage: 0,
            indexed: 1,
            failure_mask: 0,
            mtime_ns: None,
            volume_stat_sig: None,
            content_fingerprint: content_fingerprint.map(ToOwned::to_owned),
            created_at: String::new(),
            updated_at: String::new(),
        }
    }

    mod decompression_condition_hash {
        use super::*;

        #[test]
        fn same_input_yields_same_lowercase_hex_string() {
            let record = volume(Some("zip:abc"));

            let first = decompression_condition_hash(&record, "/cache", 1024);
            let second = decompression_condition_hash(&volume(Some("zip:abc")), "/cache", 1024);

            assert_eq!(first, second);
            assert_eq!(first.len(), 16);
            assert!(first.chars().all(|ch| ch.is_ascii_digit() || ('a'..='f').contains(&ch)));
        }

        #[test]
        fn different_fingerprint_yields_different_hash() {
            let base = decompression_condition_hash(&volume(Some("zip:abc")), "/cache", 1024);
            let other = decompression_condition_hash(&volume(Some("zip:def")), "/cache", 1024);

            assert_ne!(base, other);
        }

        #[test]
        fn different_cache_dir_yields_different_hash() {
            let record = volume(Some("zip:abc"));

            let base = decompression_condition_hash(&record, "/cache", 1024);
            let other = decompression_condition_hash(&record, "/other", 1024);

            assert_ne!(base, other);
        }

        #[test]
        fn different_capacity_yields_different_hash() {
            let record = volume(Some("zip:abc"));

            let base = decompression_condition_hash(&record, "/cache", 1024);
            let other = decompression_condition_hash(&record, "/cache", 2048);

            assert_ne!(base, other);
        }

        #[test]
        fn missing_fingerprint_yields_different_hash_from_string_fingerprint() {
            let missing = decompression_condition_hash(&volume(None), "/cache", 1024);
            let empty = decompression_condition_hash(&volume(Some("")), "/cache", 1024);
            let nonempty = decompression_condition_hash(&volume(Some("zip:abc")), "/cache", 1024);

            assert_ne!(missing, empty);
            assert_ne!(missing, nonempty);
        }
    }
}
