// Copyright 2026 Arayuz
// SPDX-License-Identifier: AGPL-3.0-only

//! 卷域的卷事件处理方。
//!
//! 能力：
//! - `VolumeAdded` → 按批 `INSERT ... RETURNING` 落库新卷并回填实际 id（未入库为 `None`）
//! - `VolumeRemoved` → 按批删除卷行
//! - `VolumeContentChanged` → 按批写回探测结果（内容指纹 / 页数、索引状态、失败标记）
//!   与路径派生字段
//! - `VolumeMoved` / `VolumeRenamed` → 按批改绑卷记录（路径派生字段 / 标题 / 签名）
//! - `VolumeReset` → 全库重置（卷域「清空」）：`clear_index` 清零全库卷的索引状态、
//!   `clear_thumbnails` 清空缩略图目录（提交后执行）
//! - `VolumeMoved` / `VolumeRenamed` / `VolumeContentChanged` → 提交后失效该卷的 io 句柄缓存
//!   （移动 / 改名：绑定路径已改写；内容变更：句柄可能仍指向旧内容）
//! - `VolumeContentChanged` / `VolumeRemoved` → 提交后清理该批卷的缓存（页缓存 + 缩略图）
//!
//! 契约：
//! - 卷记录的唯一写入方在本模块：其它处理方不写 `volume` 行，依赖新增卷落库结果的处理方
//!   （如标签来源）经 [`EventContext::added_ids`] 读取本模块回填的实际 id
//! - 本模块的新增 / 删除 / 改绑 / 内容变更 / 重置处理方必须在各自事件类型的
//!   处理方池中第一个注册（契约见 `services::library::event` 模块注释）
//! - `VolumeReset` 的处理方是「全库清空」语义（不按卷批、不依附卷变更清理那套）：卷域清空
//!   索引状态与缩略图目录，各标签来源清空本来源生成的标签与关联（manual 不是来源生成的，
//!   不在重置范围内）
//!
//! 注意：本模块只导出本领域的卷事件处理方，注册调用集中在启动装配处（`bootstrap`）。

use async_trait::async_trait;
use sqlx::SqliteConnection;

use crate::error::AppError;
use crate::models::volume_event::{
    DeferredTask, EventContext, VolumeAddedEvent, VolumeContentChangedEvent, VolumeEventHandler,
    VolumeMovedEvent, VolumeRemovedEvent, VolumeRenamedEvent, VolumeResetEvent, VolumeSnapshot,
};
use crate::services::volume::VolumeService;
use crate::util::sql::{esc, opt_int, opt_str};

/// `VolumeAdded` 联动：按批 `INSERT ... RETURNING` 落库新卷，回填实际 id。
///
/// 顺带写索引：探测成功的卷入库即就绪（`indexed = 1` / `page_count` / 指纹），首次访问即可
/// 早退；探测失败保持未索引与空指纹待重试。路径冲突（`ON CONFLICT` 未插入）的条目回填
/// `None`（不产事件、不计入摘要）。
pub struct AddedWriteHandler;

#[async_trait]
impl VolumeEventHandler<VolumeAddedEvent> for AddedWriteHandler {
    fn name(&self) -> &'static str {
        "卷记录写入"
    }

    async fn handle(
        &self,
        ctx: &mut EventContext<'_>,
        events: &[VolumeAddedEvent],
    ) -> Result<(), AppError> {
        if events.is_empty() {
            ctx.set_added_ids(Vec::new());
            return Ok(());
        }
        let values: Vec<String> = events
            .iter()
            .map(|e| {
                let (indexed, page_count) = match &e.probe {
                    Some(p) => (1, p.page_count),
                    None => (0, 0),
                };
                format!(
                    "({},{},{},{},{},{},{},{},{},{},{})",
                    esc(&e.snapshot.source_path),
                    e.snapshot.library_root_id,
                    e.snapshot.disk_usage,
                    esc(&e.snapshot.path_under_library_root),
                    esc(e.snapshot.source_kind.as_str()),
                    esc(&e.snapshot.display_title),
                    opt_int(e.snapshot.mtime_ns),
                    opt_str(e.snapshot.volume_stat_sig.as_deref()),
                    opt_str(e.probe.as_ref().map(|p| p.fingerprint.as_str())),
                    indexed,
                    page_count,
                )
            })
            .collect();
        let sql = format!(
            "INSERT INTO volume (source_path,library_root_id,disk_usage,path_under_library_root,source_kind,display_title,mtime_ns,volume_stat_sig,content_fingerprint,indexed,page_count) VALUES {} ON CONFLICT(source_path) DO NOTHING RETURNING id, source_path",
            values.join(",")
        );
        let rows: Vec<(i64, String)> = sqlx::query_as(&sql).fetch_all(ctx.tx()).await?;
        let by_path: std::collections::HashMap<String, i64> =
            rows.into_iter().map(|(id, path)| (path, id)).collect();
        let ids: Vec<Option<i64>> = events
            .iter()
            .map(|e| by_path.get(&e.snapshot.source_path).copied())
            .collect();
        ctx.set_added_ids(ids);
        Ok(())
    }
}

/// `VolumeRemoved` 联动：按批删除卷行。
pub struct RemovedWriteHandler;

#[async_trait]
impl VolumeEventHandler<VolumeRemovedEvent> for RemovedWriteHandler {
    fn name(&self) -> &'static str {
        "卷记录删除"
    }

    async fn handle(
        &self,
        ctx: &mut EventContext<'_>,
        events: &[VolumeRemovedEvent],
    ) -> Result<(), AppError> {
        if events.is_empty() {
            return Ok(());
        }
        let ids: Vec<String> = events.iter().map(|e| e.id.to_string()).collect();
        sqlx::query(&format!(
            "DELETE FROM volume WHERE id IN ({})",
            ids.join(",")
        ))
        .execute(ctx.tx())
        .await?;
        Ok(())
    }
}

/// `VolumeContentChanged` 联动：按批写回探测结果（内容指纹与页数）与路径派生字段，归零 `failure_mask`。
///
/// 探测成功（指纹与页数同源、都由同一次打开得到）时索引状态即就绪——新内容已可早退，
/// 首次访问不再重复开包；探测失败时保持未索引与空指纹，待下次扫描重试。
pub struct ContentProbeWriteHandler;

#[async_trait]
impl VolumeEventHandler<VolumeContentChangedEvent> for ContentProbeWriteHandler {
    fn name(&self) -> &'static str {
        "探测结果写入"
    }

    async fn handle(
        &self,
        ctx: &mut EventContext<'_>,
        events: &[VolumeContentChangedEvent],
    ) -> Result<(), AppError> {
        if events.is_empty() {
            return Ok(());
        }
        // 一条 `UPDATE ... FROM (VALUES ...)` 写完整批：每条目标卷 id 不同、各列值各异，
        // 批内一次 SQL 完成（探测成功即索引就绪、失败保持未索引与空指纹）
        let values: Vec<String> = events
            .iter()
            .map(|event| {
                let (indexed, page_count, fingerprint) = match &event.probe {
                    Some(p) => (1, p.page_count, Some(p.fingerprint.as_str())),
                    None => (0, 0, None),
                };
                format!(
                    "({},{},{},{},{},{},{},{},{},{},{})",
                    event.id,
                    esc(event.snapshot.source_kind.as_str()),
                    esc(&event.snapshot.display_title),
                    event.snapshot.disk_usage,
                    opt_int(event.snapshot.mtime_ns),
                    opt_str(event.snapshot.volume_stat_sig.as_deref()),
                    event.snapshot.library_root_id,
                    esc(&event.snapshot.path_under_library_root),
                    indexed,
                    page_count,
                    opt_str(fingerprint),
                )
            })
            .collect();
        let sql = format!(
            "UPDATE volume SET source_kind=v.column2,display_title=v.column3,disk_usage=v.column4,mtime_ns=v.column5,volume_stat_sig=v.column6,library_root_id=v.column7,path_under_library_root=v.column8,indexed=v.column9,page_count=v.column10,failure_mask=0,content_fingerprint=v.column11 \
             FROM (VALUES {}) AS v WHERE volume.id=v.column1",
            values.join(",")
        );
        sqlx::query(&sql).execute(ctx.tx()).await?;
        Ok(())
    }
}

/// `VolumeMoved` 联动：按批改绑卷记录到新路径（id 不变）。
///
/// 原地更新路径派生字段与签名；内容未变，不重置 `indexed` / `page_count` / `failure_mask`、
/// 不改 `content_fingerprint`，缓存继续有效。
pub struct MovedWriteHandler;

#[async_trait]
impl VolumeEventHandler<VolumeMovedEvent> for MovedWriteHandler {
    fn name(&self) -> &'static str {
        "卷记录改绑"
    }

    async fn handle(
        &self,
        ctx: &mut EventContext<'_>,
        events: &[VolumeMovedEvent],
    ) -> Result<(), AppError> {
        let rows: Vec<(i64, &VolumeSnapshot)> =
            events.iter().map(|e| (e.id, &e.snapshot)).collect();
        update_snapshot_batch(ctx.tx(), &rows).await
    }
}

/// `VolumeRenamed` 联动：按批改绑卷记录到新标题（id 不变）。
///
/// 与 [`MovedWriteHandler`] 共用同一组列（改名的卷也可能同时移动）；重复回写幂等。
pub struct RenamedWriteHandler;

#[async_trait]
impl VolumeEventHandler<VolumeRenamedEvent> for RenamedWriteHandler {
    fn name(&self) -> &'static str {
        "卷记录改绑"
    }

    async fn handle(
        &self,
        ctx: &mut EventContext<'_>,
        events: &[VolumeRenamedEvent],
    ) -> Result<(), AppError> {
        let rows: Vec<(i64, &VolumeSnapshot)> =
            events.iter().map(|e| (e.id, &e.snapshot)).collect();
        update_snapshot_batch(ctx.tx(), &rows).await
    }
}

/// `VolumeReset` 联动（卷域第一个处理方）：全库「清空」本域数据。
///
/// 语义是管理命令式的一次全库重置，不是「对一批卷做变更式清理」——因此不按卷批、不带卷 id：
/// - `clear_index`：一条语句清零**全库**卷的 `indexed` / `page_count` / `failure_mask`
///   （连同失败标记），让所有卷回到可重新尝试状态；
/// - `clear_thumbnails`：清空整个缩略图目录树，无事务语义、经 [`EventContext::defer`] 在事务
///   提交后执行。
///
/// 其余开关（清标签）由各自归属的处理方承担，本处理方不触碰。
pub struct ResetWriteHandler {
    volumes: VolumeService,
}

impl ResetWriteHandler {
    pub fn new(volumes: VolumeService) -> Self {
        Self { volumes }
    }
}

#[async_trait]
impl VolumeEventHandler<VolumeResetEvent> for ResetWriteHandler {
    fn name(&self) -> &'static str {
        "卷域重置"
    }

    async fn handle(
        &self,
        ctx: &mut EventContext<'_>,
        events: &[VolumeResetEvent],
    ) -> Result<(), AppError> {
        if events.iter().any(|e| e.clear_index) {
            sqlx::query("UPDATE volume SET indexed = 0, page_count = 0, failure_mask = 0")
                .execute(ctx.tx())
                .await?;
        }
        if events.iter().any(|e| e.clear_thumbnails) {
            let volumes = self.volumes.clone();
            ctx.defer(DeferredTask::new("缩略图目录清空", move || {
                tokio::task::block_in_place(|| volumes.purge_thumbnails_all());
            }));
        }
        Ok(())
    }
}

/// 按批回写卷的路径派生字段与签名（移动 / 改名共用同一组列）；
/// 索引状态与指纹不在此列（前者由内容变更联动动作重置，后者非内容变更时本就未变）。
///
/// 一条 `UPDATE ... FROM (VALUES ...)` 写完整批：每条目标卷 id 不同、各列值各异，
/// 批内一次 SQL 完成。
async fn update_snapshot_batch(
    tx: &mut SqliteConnection,
    rows: &[(i64, &VolumeSnapshot)],
) -> Result<(), AppError> {
    if rows.is_empty() {
        return Ok(());
    }
    let values: Vec<String> = rows
        .iter()
        .map(|(id, snapshot)| {
            format!(
                "({},{},{},{},{},{},{},{},{})",
                id,
                esc(&snapshot.source_path),
                snapshot.library_root_id,
                esc(&snapshot.path_under_library_root),
                esc(snapshot.source_kind.as_str()),
                esc(&snapshot.display_title),
                snapshot.disk_usage,
                opt_int(snapshot.mtime_ns),
                opt_str(snapshot.volume_stat_sig.as_deref()),
            )
        })
        .collect();
    let sql = format!(
        "UPDATE volume SET source_path=v.column2,library_root_id=v.column3,path_under_library_root=v.column4,source_kind=v.column5,display_title=v.column6,disk_usage=v.column7,mtime_ns=v.column8,volume_stat_sig=v.column9 \
         FROM (VALUES {}) AS v WHERE volume.id=v.column1",
        values.join(",")
    );
    sqlx::query(&sql).execute(tx).await?;
    Ok(())
}

/// `VolumeMoved` / `VolumeRenamed` / `VolumeContentChanged` 联动：提交后失效该批卷的 io 句柄缓存。
///
/// 移动 / 改名按新路径更新卷记录，缓存句柄持有旧路径已失效；内容变更原地改写同一路径的卷文件，
/// 缓存句柄可能仍指向旧内容，同样失效。三者中内容变更的页缓存与缩略图由 [`CachePurgeHandler`]
/// 另行清理，移动 / 改名内容未变、页缓存与缩略图仍有效，故本处理方只失效句柄。
///
/// 扫描期对内容变更卷的探测按路径构造新句柄（不经以卷 id 为键的句柄缓存），与本处理方无先后
/// 依赖——不要求「先失效句柄再探测」。
pub struct HandleInvalidateHandler {
    volumes: VolumeService,
}

impl HandleInvalidateHandler {
    pub fn new(volumes: VolumeService) -> Self {
        Self { volumes }
    }

    /// 登记「失效这批卷的 io 句柄」的延迟任务（空批不登记）。
    fn defer_invalidate(&self, ctx: &mut EventContext<'_>, ids: impl Iterator<Item = i64>) {
        let ids: Vec<i64> = ids.collect();
        if ids.is_empty() {
            return;
        }
        let volumes = self.volumes.clone();
        ctx.defer(DeferredTask::new("io 句柄失效", move || {
            volumes.invalidate_io_handles(&ids);
        }));
    }
}

#[async_trait]
impl VolumeEventHandler<VolumeMovedEvent> for HandleInvalidateHandler {
    fn name(&self) -> &'static str {
        "io 句柄失效"
    }

    async fn handle(
        &self,
        ctx: &mut EventContext<'_>,
        events: &[VolumeMovedEvent],
    ) -> Result<(), AppError> {
        self.defer_invalidate(ctx, events.iter().map(|e| e.id));
        Ok(())
    }
}

#[async_trait]
impl VolumeEventHandler<VolumeRenamedEvent> for HandleInvalidateHandler {
    fn name(&self) -> &'static str {
        "io 句柄失效"
    }

    async fn handle(
        &self,
        ctx: &mut EventContext<'_>,
        events: &[VolumeRenamedEvent],
    ) -> Result<(), AppError> {
        self.defer_invalidate(ctx, events.iter().map(|e| e.id));
        Ok(())
    }
}

#[async_trait]
impl VolumeEventHandler<VolumeContentChangedEvent> for HandleInvalidateHandler {
    fn name(&self) -> &'static str {
        "io 句柄失效"
    }

    async fn handle(
        &self,
        ctx: &mut EventContext<'_>,
        events: &[VolumeContentChangedEvent],
    ) -> Result<(), AppError> {
        self.defer_invalidate(ctx, events.iter().map(|e| e.id));
        Ok(())
    }
}

/// `VolumeContentChanged` / `VolumeRemoved` 联动：提交后清理该批卷的缓存（页缓存 + 缩略图）。
///
/// 清理无事务语义，登记为延迟任务、在扫描事务提交后执行。这类卷内容已变或已删除，页缓存与缩略图
/// 均失效；移动 / 改名 / 新增不触发（其内容未变、缓存仍有效）。
pub struct CachePurgeHandler {
    volumes: VolumeService,
}

impl CachePurgeHandler {
    pub fn new(volumes: VolumeService) -> Self {
        Self { volumes }
    }

    /// 登记「清理这批卷缓存」的延迟任务（空批不登记）。
    fn defer_purge(&self, ctx: &mut EventContext<'_>, ids: impl Iterator<Item = i64>) {
        let ids: Vec<i64> = ids.collect();
        if ids.is_empty() {
            return;
        }
        let volumes = self.volumes.clone();
        ctx.defer(DeferredTask::new("卷缓存清理", move || {
            tokio::task::block_in_place(|| volumes.purge_caches(&ids));
        }));
    }
}

#[async_trait]
impl VolumeEventHandler<VolumeContentChangedEvent> for CachePurgeHandler {
    fn name(&self) -> &'static str {
        "卷缓存清理"
    }

    async fn handle(
        &self,
        ctx: &mut EventContext<'_>,
        events: &[VolumeContentChangedEvent],
    ) -> Result<(), AppError> {
        self.defer_purge(ctx, events.iter().map(|e| e.id));
        Ok(())
    }
}

#[async_trait]
impl VolumeEventHandler<VolumeRemovedEvent> for CachePurgeHandler {
    fn name(&self) -> &'static str {
        "卷缓存清理"
    }

    async fn handle(
        &self,
        ctx: &mut EventContext<'_>,
        events: &[VolumeRemovedEvent],
    ) -> Result<(), AppError> {
        self.defer_purge(ctx, events.iter().map(|e| e.id));
        Ok(())
    }
}

