// Copyright 2026 Arayuz
// SPDX-License-Identifier: AGPL-3.0-only

use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use image::codecs::jpeg::JpegEncoder;
use image::imageops::FilterType;
use image::load_from_memory;
use sha2::{Digest, Sha256};
use sqlx::SqlitePool;

use crate::config::AppConfig;
use crate::error::{not_found_or, AppError};
use crate::models::compression_cache::CacheDecision;
use crate::models::settings::SettingsModuleRegistration;
use crate::models::task::{
    CreateTaskRequest, StopSignal, TaskErrorInfo, TaskErrorKind, TaskHandle, TaskListQuery,
    TaskStatus,
};
use crate::models::volume::{
    Access, IOCacheStats, LabelItem, PageCacheStats, PageData, Volume, VolumeFailureType,
    VolumeInfo, VolumeListQuery, VolumeNeighborsQuery, VolumeNeighborsResponse,
    VolumePageIndexResponse, VolumeProbe, VolumeRecordList, VolumeReindexResponse,
};
use crate::models::volume_kind::VolumeKind;
use crate::services::compression_cache::CompressionCacheService;
use crate::services::task::TaskService;

use super::cache::{PageCache, PageCacheEntry, PageCacheHandle};
use super::io;
use super::io::read::VolumeIOReadHandle;
use super::settings::{
    module_def, VolumeSettings, VolumeSettingsHandle, VolumeSettingsUpdateHandler,
};

/// 批量缩略图生成任务类型。
const THUMBNAIL_GENERATION_TASK_TYPE: &str = "thumbnail_generation";

#[derive(Clone)]
pub struct VolumeService {
    pool: SqlitePool,
    compression_cache: CompressionCacheService,
    task_service: TaskService,
    readers: ReaderCache,
    open_locks: OpenLocks,
    sweeper_started: Arc<AtomicBool>,
    page_cache: PageCacheHandle,
    settings: VolumeSettingsHandle,
    thumbnail_task_lock: Arc<tokio::sync::Mutex<()>>,
}

/// 读取实现缓存：按卷 id 缓存已打开的读取实现与最后一次请求时刻。
///
/// 状态所有者：句柄自身持有共享缓存锁；方法只在锁内操作条目，不负责日志。
#[derive(Clone)]
struct ReaderCache {
    entries: Arc<Mutex<HashMap<i64, CachedReader>>>,
}

/// 读取实现缓存条目：已打开的读取实现与最后一次请求时刻。
struct CachedReader {
    reader: Arc<dyn VolumeIOReadHandle>,
    last_requested: Instant,
}

impl ReaderCache {
    fn new() -> Self {
        Self {
            entries: Arc::new(Mutex::new(HashMap::new())),
        }
    }

    /// 查询卷的读取实现：命中时把该卷最近请求时刻刷新为当前并返回同一读取实现，未命中返回 `None`。
    fn get_and_touch(&self, volume_id: i64) -> Option<Arc<dyn VolumeIOReadHandle>> {
        let mut entries = self.entries.lock().unwrap();
        entries.get_mut(&volume_id).map(|cached| {
            cached.last_requested = Instant::now();
            Arc::clone(&cached.reader)
        })
    }

    /// 写入卷的读取实现并把最近请求时刻置为当前；同一卷重复插入覆盖原条目。
    fn insert(&self, volume_id: i64, reader: Arc<dyn VolumeIOReadHandle>) {
        self.entries.lock().unwrap().insert(
            volume_id,
            CachedReader {
                reader,
                last_requested: Instant::now(),
            },
        );
    }

    /// 按卷 id 批量移除条目；不存在的 id 为 no-op。
    fn remove(&self, ids: &[i64]) {
        let mut entries = self.entries.lock().unwrap();
        for id in ids {
            entries.remove(id);
        }
    }

    /// 移除满足 `now - last_requested >= ttl` 的过期条目并返回被移除卷 id 列表。
    fn sweep_expired(&self, now: Instant, ttl: Duration) -> Vec<i64> {
        let mut entries = self.entries.lock().unwrap();
        let expired: Vec<i64> = entries
            .iter()
            .filter(|(_, cached)| now.duration_since(cached.last_requested) >= ttl)
            .map(|(id, _)| *id)
            .collect();
        for id in &expired {
            entries.remove(id);
        }
        expired
    }

    fn len(&self) -> usize {
        self.entries.lock().unwrap().len()
    }
}

/// 按卷打开锁：同卷并发首次打开串行化。
///
/// 状态所有者：句柄自身持有锁映射；`acquire` 返回的守卫在 `Drop` 时移除本卷条目。
#[derive(Clone)]
struct OpenLocks {
    locks: Arc<Mutex<HashMap<i64, Arc<tokio::sync::Mutex<()>>>>>,
}

impl OpenLocks {
    fn new() -> Self {
        Self {
            locks: Arc::new(Mutex::new(HashMap::new())),
        }
    }

    /// 获取卷的打开锁守卫：已有条目直接取用，否则新建。
    ///
    /// 等待互斥期间 future 被取消时不返回守卫，映射条目保留。
    async fn acquire(&self, volume_id: i64) -> OpenLockGuard {
        let lock = {
            let mut locks = self.locks.lock().unwrap();
            locks
                .entry(volume_id)
                .or_insert_with(|| Arc::new(tokio::sync::Mutex::new(())))
                .clone()
        };
        let guard = lock.lock_owned().await;
        OpenLockGuard {
            _guard: guard,
            locks: Arc::clone(&self.locks),
            id: volume_id,
        }
    }
}

/// 打开锁守卫：`Drop` 时先移除本卷在锁映射中的条目，随后释放互斥。
///
/// 打开锁只用于串行化同一卷的并发首次打开——读取实现入缓存后，后续 `open_reader` 第一步即
/// 命中缓存、不再触碰 `open_locks`。因此打开结束（成功写入缓存或错误返回）
/// 即须移除条目，否则条目随「曾被未命中打开过的卷 id」单调增长。字段在 `Drop::drop`
/// 返回后才按声明顺序释放，故条目移除先于 `_guard` 释放；等待者持有的是条目的 `Arc`
/// 克隆，移除映射条目不影响其等待与后续取用，仅使此后新来的 `open_reader` 另建条目。
struct OpenLockGuard {
    _guard: tokio::sync::OwnedMutexGuard<()>,
    locks: Arc<Mutex<HashMap<i64, Arc<tokio::sync::Mutex<()>>>>>,
    id: i64,
}

impl Drop for OpenLockGuard {
    fn drop(&mut self) {
        self.locks.lock().unwrap().remove(&self.id);
    }
}

/// 从查询参数构建 WHERE 子句和排序表达式。
///
/// 过滤为四条件交集、缺一即不限：库根限定所属库根；搜索词匹配显示标题；
/// 标签任一命中且禁用标签不参与；失败状态按 `failed` 三态过滤
/// （`Some(true)` 仅失败卷即 `failure_mask != 0`、`Some(false)` 仅非失败卷即 `failure_mask = 0`、
/// `None` 不限）。`sort` 支持 `"title"`（display_title ASC）、`"path"`（source_path ASC），
/// 默认 `"mtime"`（mtime_ns DESC）。`q` 仅做单引号转义，`root`/`label` 直接拼接——
/// **注意 SQL 注入风险**，调用方须确保参数来源可信。
fn build_volume_filter(params: &VolumeListQuery) -> (String, &'static str) {
    let sort = params.sort.as_deref().unwrap_or("mtime");
    let order_expr = match sort {
        "title" => "display_title ASC, id ASC",
        "path"  => "source_path ASC, id ASC",
        _       => "mtime_ns DESC, id ASC",
    };

    let mut where_clauses = Vec::new();
    if let Some(root_id) = params.root {
        where_clauses.push(format!("library_root_id = {}", root_id));
    }
    if let Some(ref q) = params.q {
        let escaped = q.replace('\'', "''");
        where_clauses.push(format!("display_title LIKE '%{}%'", escaped));
    }
    if let Some(ref ids) = params.label {
        if !ids.is_empty() {
            let id_list = ids
                .iter()
                .map(|id| id.to_string())
                .collect::<Vec<_>>()
                .join(",");
            where_clauses.push(format!(
                "id IN (SELECT vlm.volume_id FROM volume_label_mapping vlm JOIN label l ON vlm.label_id = l.id WHERE l.disabled = 0 AND l.id IN ({}))",
                id_list
            ));
        }
    }
    match params.failed {
        Some(true) => where_clauses.push("failure_mask != 0".to_string()),
        Some(false) => where_clauses.push("failure_mask = 0".to_string()),
        None => {}
    }

    let where_sql = if where_clauses.is_empty() {
        String::new()
    } else {
        format!("WHERE {}", where_clauses.join(" AND "))
    };

    (where_sql, order_expr)
}

/// 按路径探测卷：构造元数据实现后取页数与清单算指纹。
///
/// 清单口径与字节流格式见模块注释。用后即弃：不进读取实现缓存、不落失败标记。打开失败或
/// 清单不可得（文件不存在、压缩包打不开、目录不可读）返回失败原因文本，调用方按「待重试」
/// 处理——指纹保持空值、索引状态不写入；阻塞 IO，调用方须在阻塞线程
/// （如 `tokio::task::spawn_blocking`）中执行。
pub(crate) fn probe_volume(kind: VolumeKind, path: &Path) -> Result<VolumeProbe, String> {
    let meta = io::meta::open(kind, path)?;
    let listing = meta.listing()?;
    let mut normalized: Vec<(String, u64)> = listing
        .iter()
        .map(|(name, size)| (name.replace('\\', "/"), *size))
        .collect();
    normalized.sort_by(|a, b| a.0.as_bytes().cmp(b.0.as_bytes()));

    let mut hasher = Sha256::new();
    for (name, size) in &normalized {
        hasher.update((name.len() as u64).to_le_bytes());
        hasher.update(name.as_bytes());
        hasher.update(size.to_le_bytes());
    }
    let hex: String = hasher
        .finalize()
        .iter()
        .map(|byte| format!("{:02x}", byte))
        .collect();
    Ok(VolumeProbe {
        fingerprint: format!("{}:{}", kind.as_str(), hex),
        page_count: meta.page_count(),
    })
}

impl VolumeService {
    pub(super) fn new(
        pool: SqlitePool,
        compression_cache: CompressionCacheService,
        settings: VolumeSettings,
        page_cache: PageCache,
        task_service: TaskService,
    ) -> Self {
        Self {
            pool,
            compression_cache,
            task_service,
            readers: ReaderCache::new(),
            open_locks: OpenLocks::new(),
            sweeper_started: Arc::new(AtomicBool::new(false)),
            page_cache: PageCacheHandle::new(page_cache),
            settings: VolumeSettingsHandle::new(settings),
            thumbnail_task_lock: Arc::new(tokio::sync::Mutex::new(())),
        }
    }

    /// 校验当前卷设置并启动读取实现清扫循环；重复调用不会重复启动。
    pub fn initialize(&self) -> Result<(), String> {
        self.settings.validate()?;
        if self.sweeper_started.swap(true, Ordering::SeqCst) {
            return Ok(());
        }

        let this = self.clone();
        tokio::spawn(async move {
            // 每轮循环读取当前清扫间隔与句柄 TTL，运行中的循环随配置更新改变节奏与过期口径
            loop {
                let settings = this.settings.snapshot();
                settings.validate().expect("卷 IO 设置校验失败");
                let (interval, ttl) = (settings.io_sweep_interval, settings.io_handle_ttl);
                tokio::time::sleep(interval).await;

                let removed = this.readers.sweep_expired(Instant::now(), ttl);
                if !removed.is_empty() {
                    log::debug!(
                        "[io] swept {} expired handles: {:?}",
                        removed.len(),
                        removed
                    );
                }
            }
        });

        Ok(())
    }

    // --------------------------- 设置注册 ---------------------------

    /// 声明卷设置模块，并创建只共享设置与页缓存的全量原始设置更新器。
    pub fn settings_registration(&self) -> SettingsModuleRegistration {
        SettingsModuleRegistration {
            definition: module_def(),
            update: Arc::new(VolumeSettingsUpdateHandler::new(
                self.settings.clone(),
                self.page_cache.clone(),
            )),
        }
    }

    // --------------------------- 元数据 ---------------------------

    pub async fn get_volume(&self, id: i64) -> Result<Volume, AppError> {
        let row = sqlx::query_as::<_, Volume>("SELECT * FROM volume WHERE id = ?")
            .bind(id)
            .fetch_optional(&self.pool)
            .await?;
        not_found_or(row, "Volume", id)
    }

    /// 将 Volume 实例的 indexed/page_count/failure_mask 按 id 写回 DB。
    pub async fn update_volume(&self, vol: &Volume) -> Result<(), AppError> {
        sqlx::query(
            "UPDATE volume SET page_count = ?, indexed = ?, failure_mask = ? WHERE id = ?",
        )
        .bind(vol.page_count)
        .bind(vol.indexed)
        .bind(vol.failure_mask)
        .bind(vol.id)
        .execute(&self.pool)
        .await?;
        Ok(())
    }

    /// 失败落位：写回失败标记、失效该卷句柄缓存并清空该卷页缓存——失败卷不保留句柄与页缓存。
    ///
    /// 取卷 / 写库失败不中断、不触发缓存清理。
    async fn persist_failure(&self, id: i64, kind: VolumeFailureType) {
        if let Ok(mut v) = self.get_volume(id).await {
            v.set_failed(kind);
            if self.update_volume(&v).await.is_ok() {
                self.purge_page_cache(&[id]);
                self.invalidate_io_handles(&[id]);
            }
        }
    }

    // --------------------------- 打开层（统一契约） ---------------------------

    /// 打开即就绪：查卷行，未就绪时按卷行类型与路径探测并补齐「打开后才能确定的状态」。
    ///
    /// 卷行不存在原样透传；失败位非 0 直接返回统一错误。已索引、页数已知且指纹非空时直接
    /// 返回。否则按卷行类型与路径探测（阻塞线程），成功写页数 / 索引 / 指纹；探测失败
    /// （含阻塞任务异常）落 `Open` 位、失效该卷句柄缓存并清该卷页缓存后返回统一错误，
    /// 不展示失败原因。写库失败记日志、不中断。
    pub(crate) async fn ensure_open_state(&self, id: i64) -> Result<Volume, AppError> {
        let mut vol = self.get_volume(id).await?;
        if vol.is_failed() {
            return Err(AppError::volume_unavailable(id));
        }
        if vol.indexed != 0
            && vol.page_count > 0
            && vol
                .content_fingerprint
                .as_deref()
                .is_some_and(|fp| !fp.is_empty())
        {
            return Ok(vol);
        }

        let stored = vol
            .content_fingerprint
            .clone()
            .filter(|fp| !fp.is_empty());
        let kind = vol.source_kind;
        let path = PathBuf::from(&vol.source_path);
        let probe = tokio::task::spawn_blocking(move || probe_volume(kind, &path)).await;
        let probe = match probe {
            Ok(Ok(probe)) => probe,
            Ok(Err(_)) | Err(_) => {
                self.persist_failure(id, VolumeFailureType::Open).await;
                return Err(AppError::volume_unavailable(id));
            }
        };

        vol.page_count = probe.page_count;
        vol.indexed = 1;
        vol.failure_mask = 0;
        vol.content_fingerprint = Some(stored.unwrap_or(probe.fingerprint));
        if let Err(e) = sqlx::query(
            "UPDATE volume SET page_count = ?, indexed = 1, failure_mask = 0, content_fingerprint = ? \
             WHERE id = ?",
        )
        .bind(vol.page_count)
        .bind(vol.content_fingerprint.as_deref())
        .bind(id)
        .execute(&self.pool)
        .await
        {
            log::warn!(
                "[io] open completeness persist failed: volume={}, err={}",
                id,
                e
            );
        }
        Ok(vol)
    }

    /// 单卷同步重新索引：按卷类型与路径重新探测一次，页数大于零时再验证第一张图片可读；
    /// 成功写回卷记录，失败按失败类型落对应失败位。
    ///
    /// 卷不存在返回 `NotFound`；数据库错误与阻塞任务异常返回 `Err`。探测失败与第一张图片读取
    /// 失败属业务结果而非系统故障——返回携带本次失败原因文本的失败响应（原因不落库、不持久化），
    /// 并走失败落位（保留原有失败位、其余字段不变、失效句柄缓存、清页缓存）：探测失败置打开位，
    /// 第一张图片读取失败置缩略图位。探测成功且页数为零时没有第一张图片可读，跳过首图验证。
    /// 成功写回页数、索引就绪、失败位归零、内容指纹覆盖为本次探测所得，返回携带更新后卷条目的
    /// 成功响应，不附加缓存清理动作。探测入口用后即弃、不进句柄缓存。
    pub async fn reindex_volume(&self, id: i64) -> Result<VolumeReindexResponse, AppError> {
        let mut vol = self.get_volume(id).await?;
        let kind = vol.source_kind;
        let path = PathBuf::from(&vol.source_path);
        let probe = tokio::task::spawn_blocking(move || probe_volume(kind, &path))
            .await
            .map_err(|e| AppError::Internal(e.to_string()))?;

        let probe = match probe {
            Ok(probe) => probe,
            Err(reason) => {
                self.persist_failure(id, VolumeFailureType::Open).await;
                return Ok(VolumeReindexResponse::Failure { error: reason });
            }
        };

        if probe.page_count > 0 {
            if let Err(reason) = self.verify_first_page_readable(&vol).await {
                self.persist_failure(id, VolumeFailureType::Thumb).await;
                return Ok(VolumeReindexResponse::Failure { error: reason });
            }
        }

        sqlx::query(
            "UPDATE volume SET page_count = ?, indexed = 1, failure_mask = 0, content_fingerprint = ? WHERE id = ?",
        )
        .bind(probe.page_count)
        .bind(&probe.fingerprint)
        .bind(id)
        .execute(&self.pool)
        .await?;
        vol.page_count = probe.page_count;
        vol.indexed = 1;
        vol.failure_mask = 0;
        vol.content_fingerprint = Some(probe.fingerprint);
        Ok(VolumeReindexResponse::Success {
            volume: VolumeInfo::from(&vol),
        })
    }

    /// 验证卷的第一张图片可读：用后即弃构造读取实现并读取、解码第 0 页。
    ///
    /// 只读取，不生成缩略图、不编码、不落盘、不改动缩略图文件；不校验失败位、不进句柄缓存、
    /// 不写库、不落失败位。打开读取实现与读取第 0 页在阻塞线程池执行。成功返回 `Ok(())`；失败
    /// 返回可读原因文本（读取实现打开失败或读页 / 解码失败，保留底层错误文本），落位与响应由调用方决定。
    async fn verify_first_page_readable(&self, volume: &Volume) -> Result<(), String> {
        let kind = volume.source_kind;
        let path = PathBuf::from(&volume.source_path);
        let result = tokio::task::spawn_blocking(move || {
            let reader = io::read::open(kind, &path)
                .map_err(|e| format!("打开读取实现失败：{}", e))?;
            reader
                .read_page(0)
                .map_err(|e| format!("读取第一页失败：{}", e))?;
            Ok(())
        })
        .await;
        match result {
            Ok(outcome) => outcome,
            Err(join_err) => Err(format!("首图验证任务执行失败：{}", join_err)),
        }
    }

    /// 按卷记录取读取实现：缓存命中直接复用，未命中串行打开后入缓存。
    ///
    /// 映射以卷 id 为键，缓存实现持有构造时的路径：卷的绑定路径被改写或内容被原地改写后须经
    /// `invalidate_io_handles` 按卷 id 失效，下次打开按当前路径重新构造。
    ///
    /// 每次调用（命中或新构造）都把该卷的最后请求时刻置为当前——本入口即「句柄被请求」事件的
    /// 发生点，TTL 过期判定以该时刻为准。未命中的首次打开经 `open_locks` 中该卷的打开锁串行化
    /// （锁内双检，避免同一卷被并发打开时重复构造）；打开锁条目由 [`OpenLockGuard`] 在打开结束
    /// （成功入缓存或错误返回）后移除。
    async fn open_reader(
        &self,
        volume: &Volume,
    ) -> Result<Arc<dyn VolumeIOReadHandle>, AppError> {
        if let Some(reader) = self.readers.get_and_touch(volume.id) {
            return Ok(reader);
        }

        // 打开结束即移除本卷的打开锁条目（守卫 Drop 时清理）：成功与失败（含下方错误返回）
        // 两条路径都会清理；守卫持有至函数返回，缓存写入 / 错误返回先于条目移除与互斥释放。
        // 已持有条目 `Arc` 克隆的等待者不受移除影响。
        let _open_lock_guard = self.open_locks.acquire(volume.id).await;

        if let Some(reader) = self.readers.get_and_touch(volume.id) {
            return Ok(reader);
        }

        let kind = volume.source_kind;
        let path = PathBuf::from(volume.source_path.as_str());
        let reader = match tokio::task::spawn_blocking(move || io::read::open(kind, &path)).await {
            Ok(Ok(reader)) => reader,
            Ok(Err(err)) => {
                log::warn!("[io] open failure: volume={}, err={}", volume.id, err);
                self.persist_failure(volume.id, VolumeFailureType::Open).await;
                return Err(AppError::volume_unavailable(volume.id));
            }
            Err(join_err) => {
                log::warn!(
                    "[io] open task failed: volume={}, err={}",
                    volume.id,
                    join_err
                );
                self.persist_failure(volume.id, VolumeFailureType::Open).await;
                return Err(AppError::volume_unavailable(volume.id));
            }
        };

        log::debug!(
            "[io] open volume={}: type={:?} reader allocated",
            volume.id,
            volume.source_kind
        );

        self.readers.insert(volume.id, Arc::clone(&reader));
        Ok(reader)
    }

    /// 读 / 解码失败的统一落位：置 `Thumb` 位、清该卷页缓存，返回统一错误。
    ///
    /// 落位为卷级（整卷标记不可用、清整卷页缓存）；`page` 只进入日志与错误信息，
    /// 标明是哪一页触发的失败，不改变落位粒度。
    async fn record_read_failure(&self, id: i64, page: usize) -> AppError {
        log::warn!(
            "[io] read failure: volume={}, page={}, marked unavailable",
            id,
            page
        );
        self.persist_failure(id, VolumeFailureType::Thumb).await;
        AppError::volume_unavailable_at(id, page)
    }

    /// 查询卷列表：按过滤与排序返回卷记录与命中总数。
    ///
    /// `per_page` 未设置（`None`）时不分页、返回全部命中卷记录（忽略 `page`），不设上限；
    /// `per_page` 为 `Some(n)` 时按 `page`（缺省 0）分页返回 `LIMIT n OFFSET page*n`。
    /// 本方法按传入参数执行，不设缺省条数与上限。
    pub async fn list_volumes(
        &self,
        params: VolumeListQuery,
    ) -> Result<VolumeRecordList, AppError> {
        let (where_sql, order_expr) = build_volume_filter(&params);

        let count_sql = format!("SELECT COUNT(*) FROM volume {}", where_sql);
        let total: (i64,) = sqlx::query_as(&count_sql).fetch_one(&self.pool).await?;

        let sql = match params.per_page {
            Some(per_page) => {
                let offset = params.page.unwrap_or(0) * per_page;
                format!(
                    "SELECT * FROM volume {} ORDER BY {} LIMIT {} OFFSET {}",
                    where_sql, order_expr, per_page, offset
                )
            }
            None => format!("SELECT * FROM volume {} ORDER BY {}", where_sql, order_expr),
        };

        let records: Vec<Volume> = sqlx::query_as::<_, Volume>(&sql)
            .fetch_all(&self.pool)
            .await?;

        Ok(VolumeRecordList {
            records,
            total: total.0,
        })
    }

    pub async fn get_neighbor(
        &self,
        id: i64,
        direction: &str,
        params: VolumeListQuery,
    ) -> Result<Option<i64>, AppError> {
        let (where_sql, order_expr) = build_volume_filter(&params);

        // 单邻居查询为纯 DB 操作，不打开文件：按全集排序取当前卷前后最近未标记失败的卷。
        // 当前卷即使自身已标记失败，其行号仍可定位；被过滤排除或无可用邻居时结果为 None。
        // 未标记卷直接作为邻居返回——真实损坏（如 zip 可打开但内容损坏）在请求卷信息时才被发现并落位。
        let (cmp, dir) = match direction {
            "prev" => ("a.rn < cur.rn", "DESC"),
            _ => ("a.rn > cur.rn", "ASC"),
        };
        let sql = format!(
            "WITH all_ranked AS (SELECT id, failure_mask, ROW_NUMBER() OVER (ORDER BY {}) AS rn FROM volume {}) \
             SELECT (SELECT a.id FROM all_ranked a WHERE {} AND a.failure_mask = 0 ORDER BY a.rn {} LIMIT 1) \
             FROM all_ranked cur WHERE cur.id = ?",
            order_expr, where_sql, cmp, dir,
        );

        let id: Option<i64> = sqlx::query_scalar::<_, Option<i64>>(&sql)
            .bind(id)
            .fetch_optional(&self.pool)
            .await?
            .flatten();

        Ok(id)
    }

    pub async fn get_neighbors(
        &self,
        id: i64,
        params: VolumeNeighborsQuery,
    ) -> Result<VolumeNeighborsResponse, AppError> {
        let (where_sql, order_expr) = build_volume_filter(&VolumeListQuery {
            root: params.root,
            q: params.q,
            sort: params.sort,
            page: None,
            per_page: None,
            label: params.label,
            failed: None,
        });

        // 计算全集各行的 ROW_NUMBER（含当前卷定位）。
        // 列清单须覆盖 Volume FromRow 所需的全部列（含 content_fingerprint）。
        let ordered_cte = format!(
            "SELECT id, source_path, library_root_id, path_under_library_root, source_kind, display_title, page_count, disk_usage, indexed, failure_mask, mtime_ns, volume_stat_sig, content_fingerprint, created_at, updated_at, ROW_NUMBER() OVER (ORDER BY {}) AS rn FROM volume {}",
            order_expr, where_sql,
        );

        // 定位当前卷行号
        let current_rn: Option<i64> =
            sqlx::query_scalar(&format!("SELECT rn FROM ({}) WHERE id = ?", ordered_cte))
                .bind(id)
                .fetch_optional(&self.pool)
                .await
                .ok()
                .flatten();

        let (rn, total) = match current_rn {
            Some(rn) => {
                let total: i64 = sqlx::query_scalar(
                    &format!("SELECT COUNT(*) FROM ({})", ordered_cte)
                )
                    .fetch_one(&self.pool)
                    .await
                    .unwrap_or(0);
                (rn, total)
            }
            None => {
                return Ok(VolumeNeighborsResponse {
                    items: vec![],
                    has_prev: false,
                    has_next: false,
                });
            }
        };

        let count = params.count.max(1);

        // 按 direction 计算行号范围（精确取 count 行且包含当前卷；边界判断用 rn/total 直接计算）
        let (rn_start, rn_end) = match params.direction.as_str() {
            "prev" => {
                let start = (rn - count + 1).max(1);
                (start, rn)
            }
            "next" => {
                let end = (rn + count - 1).min(total);
                (rn, end)
            }
            _ => {
                let left = (count - 1) / 2;
                let right = count - 1 - left;
                let start = (rn - left).max(1);
                let end = (rn + right).min(total);
                (start, end)
            }
        };

        // 从 CTE 取数据：`query_as` 自动映射 Volume（rn 列被 FromRow 忽略），再统一转换 VolumeInfo
        let volumes: Vec<Volume> = sqlx::query_as::<_, Volume>(
            &format!(
                "SELECT * FROM ({}) WHERE rn BETWEEN ? AND ? ORDER BY rn",
                ordered_cte
            )
        )
            .bind(rn_start)
            .bind(rn_end)
            .fetch_all(&self.pool)
            .await
            .map_err(|e| AppError::Internal(format!("邻居查询失败: {}", e)))?;

        let items: Vec<VolumeInfo> = volumes.iter().map(VolumeInfo::from).collect();

        // 边界：当前卷非首卷即有 prev，非末卷即有 next
        let has_prev = rn > 1;
        let has_next = rn < total;

        Ok(VolumeNeighborsResponse { items, has_prev, has_next })
    }

    pub async fn get_page_index(
        &self,
        id: i64,
        params: VolumeListQuery,
    ) -> Result<VolumePageIndexResponse, AppError> {
        let exists: bool = sqlx::query_scalar::<_, i64>("SELECT COUNT(*) FROM volume WHERE id = ?")
            .bind(id)
            .fetch_one(&self.pool)
            .await
            .map(|c| c > 0)
            .unwrap_or(false);

        if !exists {
            return Err(AppError::NotFound(format!("Volume {} not found", id)));
        }

        let per_page = params.per_page.unwrap_or(24).max(1);
        let (where_sql, order_expr) = build_volume_filter(&params);

        let ordered_cte = format!(
            "SELECT id, ROW_NUMBER() OVER (ORDER BY {}) AS rn FROM volume {}",
            order_expr, where_sql,
        );

        let rn: Option<i64> =
            sqlx::query_scalar(&format!("SELECT rn FROM ({}) WHERE id = ?", ordered_cte))
                .bind(id)
                .fetch_optional(&self.pool)
                .await
                .ok()
                .flatten();

        let page = match rn {
            Some(rn) => ((rn - 1) as u32) / per_page,
            None => 0,
        };

        Ok(VolumePageIndexResponse { page })
    }

    pub async fn get_labels(&self, volume_id: i64) -> Vec<LabelItem> {
        sqlx::query_as::<_, (i64, String, String, bool)>(
            "SELECT l.id, l.type, l.name, l.disabled FROM label l JOIN volume_label_mapping vlm ON l.id = vlm.label_id WHERE vlm.volume_id = ? AND l.disabled = 0 ORDER BY vlm.segment_order",
        )
        .bind(volume_id)
        .fetch_all(&self.pool)
        .await
        .unwrap_or_default()
        .into_iter()
        .map(|(id, label_type, name, disabled)| LabelItem { id, label_type, name, disabled })
        .collect()
    }

    // --------------------------- 卷内容 ---------------------------

    /// 单页读取统一路径：页缓存命中直接返回；未命中校验失败位后按缓存决策分流读取。
    ///
    /// 不适用缓存时读取原包；缓存就绪时读缓存目录；需要解压时发起解压任务并返回任务 id，
    /// 调用方在任务成功后重试原请求。读页阻塞操作（打开读取实现、读取与解码）在阻塞线程池
    /// 执行，不占用异步执行线程；同卷多页可并行读取。
    /// 错误分层：卷行不存在 `NotFound` 原样透传；已标记失败位返回统一错误；
    /// 页越界由读取实现判定并返回 `BadRequest`、原样透传不落位；读 / 解码失败经读失败落位后
    /// 返回统一错误；解压任务的文件读取失败落 `Open` 位并返回统一错误，同输入的确定性失败
    /// 或文件读取失败直接返回该失败错误、不新建任务，其余任务失败为内部错误。
    pub async fn get_page(&self, id: i64, page: usize) -> Result<Access<PageData>, AppError> {
        // 失败位校验在未命中页缓存后进行；
        // 标记后页缓存已清空，页缓存命中只可能是未标记卷的正常缓存页。
        let key = (id, page);
        if let Some(entry) = self.page_cache.cached_page(key) {
            return Ok(Access::Ready(PageData {
                page_index: page,
                bytes: entry.bytes,
                mime: entry.mime,
                width: entry.width,
                height: entry.height,
            }));
        }

        let volume = self.get_volume(id).await?;
        if volume.is_failed() {
            return Err(AppError::volume_unavailable(id));
        }

        // 缓存适用性统一由缓存决策判定（同步 FS / 同步 DB，在阻塞线程池执行）；不适用缓存时回落到原包读取。
        let cache = self.compression_cache.clone();
        let decision_volume = volume.clone();
        let decision = tokio::task::spawn_blocking(move || cache.decide(&decision_volume))
            .await
            .map_err(|e| AppError::Internal(e.to_string()))?;
        let mut cache_reader = None;
        match decision {
            CacheDecision::UseCache(dir) => {
                cache_reader = Some(
                    tokio::task::spawn_blocking(move || io::read::open(VolumeKind::Folder, &dir))
                        .await
                        .map_err(|e| AppError::Internal(e.to_string()))??,
                );
            }
            CacheDecision::StartTask => match self.compression_cache.start_decompression(&volume).await {
                Ok(task_id) => return Ok(Access::Accepted { task_id }),
                Err(error) if error.kind == TaskErrorKind::FileRead => {
                    self.persist_failure(id, VolumeFailureType::Open).await;
                    return Err(AppError::volume_unavailable(id));
                }
                Err(error) => return Err(AppError::Internal(error.message)),
            },
            CacheDecision::ReadOriginal => {}
        }

        let reader = match cache_reader {
            Some(reader) => reader,
            None => self.open_reader(&volume).await?,
        };
        let handle = Arc::clone(&reader);
        let data = match tokio::task::spawn_blocking(move || handle.read_page(page)).await {
            Ok(Ok(data)) => data,
            Ok(Err(e @ AppError::BadRequest(_))) => return Err(e),
            Ok(Err(_)) | Err(_) => return Err(self.record_read_failure(id, page).await),
        };
        let bytes = data.bytes.clone();
        self.page_cache.put_page(
            key,
            PageCacheEntry {
                bytes: data.bytes,
                mime: data.mime,
                width: data.width,
                height: data.height,
            },
        );
        Ok(Access::Ready(PageData {
            page_index: page,
            bytes,
            mime: data.mime,
            width: data.width,
            height: data.height,
        }))
    }

    /// 批量读取统一路径：整段命中页缓存直接返回；未命中校验失败位后按缓存决策分流读取，
    /// 成功后以返回页整段替换该范围的缓存条目。
    ///
    /// 不适用缓存时读取原包；缓存就绪时读缓存目录；需要解压时发起解压任务并返回任务 id，
    /// 调用方在任务成功后重试原请求。读页阻塞操作（打开读取实现、读取与解码）在阻塞线程池
    /// 执行，不占用异步执行线程；同卷多页可并行读取。
    /// 错误分层：卷行不存在 `NotFound` 原样透传；已标记失败位返回统一错误；其余读 / 解码
    /// 失败经读失败落位后返回统一错误；解压任务的文件读取失败落 `Open` 位并返回统一错误，
    /// 同输入的确定性失败或文件读取失败直接返回该失败错误、不新建任务，其余任务失败为内部错误。
    /// 返回数据按页号升序，可能少于请求页数（到达卷末）。
    pub async fn get_pages(
        &self,
        id: i64,
        start: usize,
        end: usize,
    ) -> Result<Access<Vec<PageData>>, AppError> {
        // 整段命中才走缓存：任一页缺失即整段读取，不把缓存页与读取页拼成部分结果
        if let Some(entries) = self.page_cache.cached_range(id, start, end) {
            let pages = entries
                .into_iter()
                .map(|(page, entry)| PageData {
                    page_index: page,
                    bytes: entry.bytes,
                    mime: entry.mime,
                    width: entry.width,
                    height: entry.height,
                })
                .collect();
            return Ok(Access::Ready(pages));
        }

        let volume = self.get_volume(id).await?;
        if volume.is_failed() {
            return Err(AppError::volume_unavailable(id));
        }

        // 缓存适用性统一由缓存决策判定（同步 FS / 同步 DB，在阻塞线程池执行）；不适用缓存时回落到原包读取。
        let cache = self.compression_cache.clone();
        let decision_volume = volume.clone();
        let decision = tokio::task::spawn_blocking(move || cache.decide(&decision_volume))
            .await
            .map_err(|e| AppError::Internal(e.to_string()))?;
        let mut cache_reader = None;
        match decision {
            CacheDecision::UseCache(dir) => {
                cache_reader = Some(
                    tokio::task::spawn_blocking(move || io::read::open(VolumeKind::Folder, &dir))
                        .await
                        .map_err(|e| AppError::Internal(e.to_string()))??,
                );
            }
            CacheDecision::StartTask => match self.compression_cache.start_decompression(&volume).await {
                Ok(task_id) => return Ok(Access::Accepted { task_id }),
                Err(error) if error.kind == TaskErrorKind::FileRead => {
                    self.persist_failure(id, VolumeFailureType::Open).await;
                    return Err(AppError::volume_unavailable(id));
                }
                Err(error) => return Err(AppError::Internal(error.message)),
            },
            CacheDecision::ReadOriginal => {}
        }

        let reader = match cache_reader {
            Some(reader) => reader,
            None => self.open_reader(&volume).await?,
        };
        let handle = Arc::clone(&reader);
        let pages = match tokio::task::spawn_blocking(move || handle.read_pages(start, end)).await {
            Ok(Ok(pages)) => pages,
            Ok(Err(e @ AppError::BadRequest(_))) => return Err(e),
            Ok(Err(_)) | Err(_) => return Err(self.record_read_failure(id, start).await),
        };
        let entries: Vec<(usize, PageCacheEntry)> = pages
            .iter()
            .map(|data| {
                (
                    data.page_index,
                    PageCacheEntry {
                        bytes: data.bytes.clone(),
                        mime: data.mime,
                        width: data.width,
                        height: data.height,
                    },
                )
            })
            .collect();
        self.page_cache.put_pages(id, entries);
        Ok(Access::Ready(pages))
    }

    /// 取当前缩略图参数快照（最大边长与 JPEG 质量）。
    ///
    /// 单张按需路径每次生成都取当前值；批量任务在任务开始时调用一次、整批复用，使同批产物
    /// 参数一致且可追溯——批内不随热更新变化，新值在下一批生效。
    fn thumbnail_snapshot(&self) -> (u32, u8) {
        let settings = self.settings.snapshot();
        (settings.thumbnail_max_edge, settings.thumbnail_jpeg_quality)
    }

    /// 生成（或返回已缓存的）单页缩略图，采用显式传入的参数。
    ///
    /// 磁盘已有该页缩略图时直接返回、不重新生成（参数变更不会使既有缩略图失效）；未命中则按
    /// `params` 生成并回写。参数由调用方决定：单张按需路径传当前配置值，批量任务传任务开始时
    /// 的快照。读页、解码、缩放、编码与写盘在阻塞线程池执行，不占用异步执行线程。
    async fn thumbnail_with_params(
        &self,
        id: i64,
        page: usize,
        params: (u32, u8),
    ) -> Result<Vec<u8>, AppError> {
        let (max_edge, jpeg_quality) = params;
        let thumb_path = AppConfig::thumb_path(id, page);

        if let Ok(bytes) = tokio::fs::read(&thumb_path).await {
            return Ok(bytes);
        }

        // 磁盘未命中才打开卷：只校验失败位，不触发卷信息补齐
        let volume = self.get_volume(id).await?;
        if volume.is_failed() {
            return Err(AppError::volume_unavailable(id));
        }
        // 打开读取实现（阻塞线程池）后，读取 + 解码 + 缩放 + 编码 + 写盘整段在阻塞线程池执行。
        // read_page 失败（open 已成功）：参数错误原样透传；
        // 其余读取/解码/编码失败（decode 发生在 io 层 decode_page 内，无法细分）→ Thumb 落位并返回统一错误。
        let reader = self.open_reader(&volume).await?;
        let thumb_dir = AppConfig::thumb_dir_for(id);
        let result = tokio::task::spawn_blocking(move || -> Result<Vec<u8>, AppError> {
            let data = reader.read_page(page)?;

            let img = load_from_memory(&data.bytes)
                .map_err(|e| AppError::Internal(format!("缩略图解码失败：{e}")))?;

            let (w, h) = (data.width, data.height);
            let (nw, nh) = if w > h {
                (max_edge, (h * max_edge / w).max(1))
            } else {
                ((w * max_edge / h).max(1), max_edge)
            };

            let resized = img.resize(nw, nh, FilterType::Triangle);
            let rgb = resized.to_rgb8();
            let (aw, ah) = rgb.dimensions();
            let mut output = Vec::new();
            let mut encoder = JpegEncoder::new_with_quality(&mut output, jpeg_quality);
            encoder
                .encode(rgb.as_raw(), aw, ah, image::ExtendedColorType::Rgb8)
                .map_err(|e| AppError::Internal(format!("缩略图编码失败：{e}")))?;

            let _ = std::fs::create_dir_all(&thumb_dir);
            let _ = std::fs::write(&thumb_path, &output);
            Ok(output)
        })
        .await;

        match result {
            Ok(Ok(bytes)) => Ok(bytes),
            Ok(Err(e @ AppError::BadRequest(_))) => Err(e),
            Ok(Err(_)) | Err(_) => Err(self.record_read_failure(id, page).await),
        }
    }

    /// 单张按需缩略图：每次以当前配置参数生成。
    pub async fn get_thumbnail(&self, id: i64, page: usize) -> Result<Vec<u8>, AppError> {
        let params = self.thumbnail_snapshot();
        self.thumbnail_with_params(id, page, params).await
    }

    // --------------------------- 批量缩略图生成 ---------------------------

    /// 触发一次批量缩略图生成：按任务类型创建并启动后台任务。
    ///
    /// 串行化「查未结束任务 → 创建 → 启动」；同类型存在未结束任务
    /// （`created` / `pending` / `running`）时返回 `Conflict`。任务开始时取一次缩略图参数
    /// 快照，整批复用，并写入任务的 `details`（`max_edge` / `jpeg_quality`）；启动请求被接受
    /// 即返回，不等待任务执行完成。
    pub async fn generate_all_thumbnails(self) -> Result<(), AppError> {
        let _guard = self.thumbnail_task_lock.lock().await;

        let unfinished_query = TaskListQuery {
            task_type: Some(THUMBNAIL_GENERATION_TASK_TYPE.to_owned()),
            statuses: vec![TaskStatus::Created, TaskStatus::Pending, TaskStatus::Running],
            tags: HashMap::new(),
            retry_ineffective: None,
        };
        if !self.task_service.list_tasks(&unfinished_query).is_empty() {
            return Err(AppError::Conflict("缩略图生成任务已在执行中".into()));
        }

        let params = self.thumbnail_snapshot();
        let service = self.clone();
        let view = self.task_service.create_task(
            CreateTaskRequest {
                task_type: THUMBNAIL_GENERATION_TASK_TYPE.to_owned(),
                display_name: Some("生成缩略图".to_owned()),
                tags: HashMap::new(),
                details: Some(
                    serde_json::json!({ "max_edge": params.0, "jpeg_quality": params.1 }),
                ),
            },
            move |task, signal| async move {
                service.run_thumbnail_batch(params, task, signal).await
            },
        )?;
        self.task_service.start(&view.task_id())?;
        Ok(())
    }

    /// 执行一批缩略图生成：解析待处理集合，逐卷生成首页缩略图并更新任务进度。
    ///
    /// 整批的每次生成都用传入的 `params`（任务开始时的快照），不在循环内逐张读缓存——
    /// 一次任务即一个事务，同批产物参数一致、日志留痕可追溯。
    ///
    /// 每完成一卷（无论成败）把任务进度更新为已完成卷数 / 待处理总数，待处理总数为 0 时
    /// 结束时置 1.0；逐卷失败只记日志、整批仍成功收尾。每卷开始处理前检查停止信号，置位即
    /// 不再派发新卷，等待已派发卷结束后返回停止错误。
    async fn run_thumbnail_batch(
        &self,
        params: (u32, u8),
        task: TaskHandle,
        signal: StopSignal,
    ) -> Result<(), TaskErrorInfo> {
        let mut on_disk: Vec<String> = Vec::new();
        if let Ok(mut entries) = tokio::fs::read_dir(AppConfig::thumb_dir()).await {
            while let Ok(Some(entry)) = entries.next_entry().await {
                on_disk.push(entry.file_name().to_string_lossy().to_string());
            }
        }

        // 待处理集合 = 无缩略图目录的卷 ∪ 无指纹的卷：缺指纹的存量卷（已有封面）
        // 也要被处理——缩略图磁盘命中不会打开卷，指纹只经打开卷的过程补算
        let to_process: Vec<(i64,)> = if on_disk.is_empty() {
            sqlx::query_as("SELECT id FROM volume")
                .fetch_all(&self.pool)
                .await
                .unwrap_or_default()
        } else {
            let sql = format!(
                "SELECT id FROM volume WHERE content_fingerprint IS NULL OR id NOT IN ({})",
                on_disk.join(",")
            );
            sqlx::query_as(&sql)
                .fetch_all(&self.pool)
                .await
                .unwrap_or_default()
        };

        let total = to_process.len();
        log::info!(
            "批量缩略图任务开始：max_edge={}, jpeg_quality={}，待处理 {} 卷",
            params.0,
            params.1,
            total
        );

        let completed = Arc::new(AtomicUsize::new(0));
        let sem = Arc::new(tokio::sync::Semaphore::new(4));
        let mut handles = Vec::with_capacity(total);
        let mut stopped = false;
        for (id,) in to_process {
            if signal.is_stopped() {
                stopped = true;
                break;
            }
            let permit = sem.clone().acquire_owned().await.unwrap();
            if signal.is_stopped() {
                stopped = true;
                break;
            }
            let svc = self.clone();
            let task = task.clone();
            let completed = Arc::clone(&completed);
            handles.push(tokio::spawn(async move {
                let _permit = permit;
                // 打开层统一补齐（页数 / 索引 + 指纹）；随后缺封面卷生成缩略图时
                // 复用缓存读取实现，整卷只构造一次读取实现
                if let Err(e) = svc.ensure_open_state(id).await {
                    log::debug!("[io] 批量处理打开失败: volume={}, err={}", id, e);
                } else {
                    match svc.thumbnail_with_params(id, 0, params).await {
                        Ok(_) => log::debug!("缩略图已生成: volume={}", id),
                        Err(e) => log::warn!("缩略图生成失败: volume={}, err={}", id, e),
                    }
                }
                let done = completed.fetch_add(1, Ordering::SeqCst) + 1;
                if total > 0 {
                    task.report_progress(done as f64 / total as f64);
                }
            }));
        }
        for h in handles {
            let _ = h.await;
        }

        if stopped {
            return Err(TaskErrorInfo::stopped());
        }
        if total == 0 {
            task.report_progress(1.0);
        }

        log::info!("批量缩略图生成结束");
        Ok(())
    }

    // --------------------------- 清理 ---------------------------

    /// 按卷 ID 批量失效 io 读取实现缓存（不动页缓存与缩略图）。
    ///
    /// 卷的绑定路径被改写（移动 / 改名更新卷记录）或内容被原地改写（内容变更）后调用：前者
    /// 缓存实现持有旧路径已失效、后者实现可能仍指向旧内容，移除后下次访问按当前路径重新构造。
    /// 移动 / 改名内容未变，故页缓存与缩略图保持有效（内容变更的页缓存与缩略图另行清理）。
    /// 不存在的 id 为 no-op；`open_locks` 中的打开锁条目随各自打开结束自行清理，此处无需处理。
    pub fn invalidate_io_handles(&self, ids: &[i64]) {
        self.readers.remove(ids);
    }

    /// 按卷 ID 批量删除页缓存条目。
    pub fn purge_page_cache(&self, ids: &[i64]) {
        if ids.is_empty() {
            return;
        }
        self.page_cache.remove_volumes(ids);
    }

    /// 按卷 ID 删除磁盘缩略图子目录（`<thumb_dir>/<id>/`）。
    ///
    /// 同步文件系统操作，调用方须在阻塞执行上下文（如 `tokio::task::block_in_place`）中调用，
    /// 不占用异步执行线程；删除失败只记日志、不中断。
    pub fn purge_thumbnails(&self, ids: &[i64]) {
        if ids.is_empty() {
            return;
        }
        for id in ids {
            let dir = AppConfig::thumb_dir_for(*id);
            if dir.exists() {
                if let Err(e) = std::fs::remove_dir_all(&dir) {
                    log::error!("purge_thumbnails: rm {:?} failed: {}", dir, e);
                }
            }
        }
    }

    /// 按卷 ID 批量清理该卷的全部缓存（页缓存 + 磁盘缩略图）。
    ///
    /// 内容变更 / 删卷后调用：卷内容已变或已删除，页缓存与缩略图均失效。空批为 no-op。
    /// 页缓存清理为内存锁操作、留在调用线程；缩略图清理为同步文件系统操作，调用方须在阻塞执行
    /// 上下文（如 `tokio::task::block_in_place`）中调用，不占用异步执行线程。
    pub fn purge_caches(&self, ids: &[i64]) {
        self.purge_page_cache(ids);
        self.purge_thumbnails(ids);
    }

    /// 清空整个缩略图目录树。
    ///
    /// 同步文件系统操作，调用方须在阻塞执行上下文（如 `tokio::task::block_in_place`）中调用，
    /// 不占用异步执行线程；删除 / 重建失败只记日志、不中断。
    pub fn purge_thumbnails_all(&self) {
        let dir = AppConfig::thumb_dir();
        if dir.exists() {
            let _ = std::fs::remove_dir_all(&dir);
            let _ = std::fs::create_dir_all(&dir);
        }
    }

    // --------------------------- 监控 ---------------------------

    pub fn page_cache_stats(&self) -> PageCacheStats {
        self.page_cache.stats()
    }

    pub fn io_cache_stats(&self) -> IOCacheStats {
        let settings = self.settings.snapshot();
        IOCacheStats {
            open_handles: self.readers.len(),
            handle_ttl_secs: settings.io_handle_ttl.as_secs(),
            sweep_interval_secs: settings.io_sweep_interval.as_secs(),
        }
    }
}

#[cfg(test)]
mod tests {
    use super::super::io::read::MockVolumeIOReadHandle;
    use super::*;
    use crate::models::volume_kind::VolumeKind;

    // ------------------- 失败卷标记（failure_mask）单测 -------------------

    fn dummy_volume(failure_mask: i32) -> Volume {
        Volume {
            id: 1,
            source_path: "/nonexistent/dummy.zip".into(),
            library_root_id: None,
            path_under_library_root: String::new(),
            source_kind: VolumeKind::Zip,
            display_title: "dummy".into(),
            page_count: 0,
            disk_usage: 0,
            indexed: 0,
            failure_mask,
            mtime_ns: None,
            volume_stat_sig: None,
            content_fingerprint: None,
            created_at: String::new(),
            updated_at: String::new(),
        }
    }

    /// 位匹配断言用（生产侧 `failed_by` 已移除）：mask 是否含指定失败类型位。
    fn has_failure_bit(v: &Volume, kind: VolumeFailureType) -> bool {
        (v.failure_mask as u32) & kind.value() != 0
    }

    /// 构造仅含失败状态过滤参数的卷清单查询。
    fn failed_query(failed: Option<bool>) -> VolumeListQuery {
        VolumeListQuery {
            root: None,
            q: None,
            sort: None,
            page: None,
            per_page: None,
            label: None,
            failed,
        }
    }

    /// 按被测函数归组：测试路径为 `services::volume::service::tests::build_volume_filter::<用例>`。
    mod build_volume_filter {
        use super::*;

        #[test]
        fn failed_true_filters_only_failed_volumes() {
            let (where_sql, _) = build_volume_filter(&failed_query(Some(true)));
            assert_eq!(where_sql, "WHERE failure_mask != 0");
        }

        #[test]
        fn failed_false_filters_only_non_failed_volumes() {
            let (where_sql, _) = build_volume_filter(&failed_query(Some(false)));
            assert_eq!(where_sql, "WHERE failure_mask = 0");
        }

        #[test]
        fn failed_none_does_not_restrict_failure_state() {
            let (where_sql, _) = build_volume_filter(&failed_query(None));
            assert!(
                where_sql.is_empty(),
                "未设置失败状态时不应生成过滤子句：{where_sql}"
            );
            assert!(!where_sql.contains("failure_mask"));
        }
    }

    /// 按被测函数归组：测试路径为 `services::volume::service::tests::probe_volume::<用例>`。
    mod probe_volume {
        use super::*;

        #[test]
        fn missing_zip_path_returns_reason_text() {
            let err = probe_volume(
                VolumeKind::Zip,
                Path::new("/nonexistent/jiance-probe-missing.zip"),
            )
            .expect_err("不存在的 zip 路径应返回失败原因");
            assert!(!err.is_empty(), "失败原因文本不应为空");
            assert!(err.contains("zip"), "失败原因应可读且指明卷格式：{err}");
        }

        #[test]
        fn missing_folder_path_returns_reason_text() {
            let err = probe_volume(
                VolumeKind::Folder,
                Path::new("/nonexistent/jiance-probe-missing-dir"),
            )
            .expect_err("不存在的目录应返回失败原因");
            assert!(!err.is_empty(), "失败原因文本不应为空");
        }
    }

    /// 按被测函数归组：测试路径为 `services::volume::tests::is_failed::<用例>`。
    mod is_failed {
        use super::*;

        #[test]
        fn failure_predicate_behavior() {
            // mask=0：任意失败位与按类型判定均为 false
            let ok = dummy_volume(0);
            assert!(!ok.is_failed());
            assert!(!has_failure_bit(&ok, VolumeFailureType::Open));
            assert!(!has_failure_bit(&ok, VolumeFailureType::Thumb));

            // 仅 OPEN 位
            let open_vol = dummy_volume(VolumeFailureType::Open.value() as i32);
            assert!(open_vol.is_failed());
            assert!(has_failure_bit(&open_vol, VolumeFailureType::Open));
            assert!(!has_failure_bit(&open_vol, VolumeFailureType::Thumb));
            // 多类型 OR 匹配等价于逐类型 OR
            assert!(has_failure_bit(&open_vol, VolumeFailureType::Open)
                || has_failure_bit(&open_vol, VolumeFailureType::Thumb));

            // OPEN | THUMB 组合
            let both = dummy_volume(
                (VolumeFailureType::Open.value() | VolumeFailureType::Thumb.value()) as i32,
            );
            assert!(both.is_failed());
            assert!(has_failure_bit(&both, VolumeFailureType::Open));
            assert!(has_failure_bit(&both, VolumeFailureType::Thumb));

            // set_failed 累积位
            let mut v = dummy_volume(0);
            v.set_failed(VolumeFailureType::Open);
            assert!(has_failure_bit(&v, VolumeFailureType::Open));
            v.set_failed(VolumeFailureType::Thumb);
            assert!(has_failure_bit(&v, VolumeFailureType::Thumb));
            assert_eq!(
                v.failure_mask,
                (VolumeFailureType::Open.value() | VolumeFailureType::Thumb.value()) as i32
            );
        }
    }

    /// 测试用读取实现替身：未声明任何调用期望，读取调用不会被触发。
    fn reader_stub() -> Arc<dyn VolumeIOReadHandle> {
        Arc::new(MockVolumeIOReadHandle::new())
    }

    /// 按被测函数归组：测试路径为 `services::volume::service::tests::get_and_touch::<用例>`。
    mod get_and_touch {
        use super::*;

        #[test]
        fn hit_refreshes_last_requested_and_returns_same_reader() {
            let cache = ReaderCache::new();
            let previous = Instant::now() - Duration::from_secs(30);
            let reader = reader_stub();
            cache.entries.lock().unwrap().insert(
                1,
                CachedReader {
                    reader: Arc::clone(&reader),
                    last_requested: previous,
                },
            );

            let got = cache.get_and_touch(1).expect("命中应返回读取实现");

            assert!(Arc::ptr_eq(&got, &reader), "命中应返回同一读取实现");
            let touched = cache.entries.lock().unwrap();
            assert!(
                touched.get(&1).unwrap().last_requested > previous,
                "命中应刷新最近请求时刻"
            );
        }

        #[test]
        fn miss_returns_none() {
            let cache = ReaderCache::new();
            assert!(cache.get_and_touch(1).is_none());
        }
    }

    /// 按被测函数归组：测试路径为 `services::volume::service::tests::sweep_expired::<用例>`。
    mod sweep_expired {
        use super::*;

        #[test]
        fn removes_expired_entries_and_returns_their_ids() {
            let cache = ReaderCache::new();
            let now = Instant::now();
            let ttl = Duration::from_secs(10);
            {
                let mut entries = cache.entries.lock().unwrap();
                entries.insert(
                    1,
                    CachedReader {
                        reader: reader_stub(),
                        last_requested: now - ttl,
                    },
                );
                entries.insert(
                    2,
                    CachedReader {
                        reader: reader_stub(),
                        last_requested: now,
                    },
                );
            }

            let removed = cache.sweep_expired(now, ttl);

            assert_eq!(removed, vec![1], "仅在到期时刻（差值等于 TTL）的条目被移除");
            assert_eq!(cache.len(), 1, "未过期条目保留");
            assert!(cache.entries.lock().unwrap().contains_key(&2));
        }

        #[test]
        fn keeps_unexpired_entries_and_empty_cache_returns_empty() {
            let cache = ReaderCache::new();
            let now = Instant::now();
            let ttl = Duration::from_secs(10);
            cache.entries.lock().unwrap().insert(
                1,
                CachedReader {
                    reader: reader_stub(),
                    last_requested: now - ttl + Duration::from_millis(1),
                },
            );

            assert!(
                cache.sweep_expired(now, ttl).is_empty(),
                "未过期条目不满足移除条件"
            );
            assert_eq!(cache.len(), 1);
            assert!(cache.entries.lock().unwrap().contains_key(&1));
            assert!(
                ReaderCache::new().sweep_expired(now, ttl).is_empty(),
                "空缓存返回空"
            );
        }
    }

    /// 按被测函数归组：测试路径为 `services::volume::service::tests::acquire::<用例>`。
    mod acquire {
        use super::*;

        #[tokio::test]
        async fn second_acquire_for_same_volume_waits_until_first_guard_dropped() {
            let open_locks = OpenLocks::new();
            let first = open_locks.acquire(1).await;
            let waiter = {
                let open_locks = open_locks.clone();
                tokio::spawn(async move { open_locks.acquire(1).await })
            };
            tokio::task::yield_now().await;

            assert!(
                !waiter.is_finished(),
                "同卷第二次获取应被阻塞至首守卫释放"
            );

            drop(first);
            let second = waiter.await.expect("等待任务不应 panic");
            drop(second);
            assert!(
                !open_locks.locks.lock().unwrap().contains_key(&1),
                "守卫 drop 后映射条目应被移除"
            );
        }

        #[tokio::test]
        async fn guard_drop_removes_lock_entry() {
            let open_locks = OpenLocks::new();
            let guard = open_locks.acquire(7).await;
            assert!(open_locks.locks.lock().unwrap().contains_key(&7));

            drop(guard);
            assert!(
                !open_locks.locks.lock().unwrap().contains_key(&7),
                "守卫 drop 后映射条目应被移除"
            );
        }
    }
}
