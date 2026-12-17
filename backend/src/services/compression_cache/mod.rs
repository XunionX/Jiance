// Copyright 2026 Arayuz
// SPDX-License-Identifier: AGPL-3.0-only

//! 压缩包缓存状态管理、目录校验与迁移编排。
//!
//! 能力：
//! - 校验缓存目录的库根隔离、空目录约束与可写性
//! - 维护各卷缓存大小与最近使用时间
//! - 将内存状态批量持久化到数据库
//! - 立即删除指定卷的缓存状态
//! - 在内容变更或删卷事件提交后清理对应状态
//! - 解压前容量准入与 LRU 淘汰
//! - 压缩包图片导出契约与 ZIP / 7Z / RAR 导出实现
//! - 执行单卷解压与落位
//! - 应用缓存设置并编排目录迁移与账目刷写
//! - 组装缓存服务与其数据库依赖
//!
//! 目标：
//! - 为容量核算与 LRU 判定提供可恢复的实时账目
//!
//! 契约：
//! - 时间戳统一使用 Unix 毫秒。
//! - 账目运行态读取内存账目，启动时从数据库恢复；迁移选择从数据库逐条读取；账目运行态不访问缓存目录。
//! - 目录校验只读数据库并执行临时文件探测，不搬迁缓存或写入设置。
//!
//! 边界：不执行页面读取。设计见 `docs/大型压缩包图片缓存.md`。

mod export;
mod mover;
mod service;
mod state;

use self::service::CacheConfig;
use self::state::{CompressionCacheStateStore, StoreState};
use sqlx::SqlitePool;

use crate::db::SyncDatabase;
use crate::services::library::LibraryService;
use crate::services::task::TaskService;

pub use service::CompressionCacheService;

/// 用启动装配提供的数据库连接构造共享账目存储与缓存服务。
///
/// 不注册设置模块、不启动后台循环，也不注册事件处理方。
pub async fn init(
    pool: SqlitePool,
    sync_db: SyncDatabase,
    task_service: TaskService,
    library: LibraryService,
) -> Result<CompressionCacheService, sqlx::Error> {
    let state = CompressionCacheStateStore::new(pool.clone(), sync_db.clone(), StoreState::default()).await?;
    Ok(CompressionCacheService::new(
        state,
        task_service,
        library,
        pool,
        sync_db,
        CacheConfig::default(),
    ))
}
