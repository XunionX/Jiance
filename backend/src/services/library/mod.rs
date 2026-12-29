// Copyright 2026 Arayuz
// SPDX-License-Identifier: AGPL-3.0-only

//! 书库服务——书库资源的业务逻辑与数据访问入口。
//!
//! 能力：
//! - 库根管理
//! - 扫描：库根遍历、双键 diff、探测与卷事件产出
//! - 卷事件发布与处理方注册
//!
//! 契约：
//! - 服务自持卷事件管理器（唯一构造点在本模块 `init`），对外只暴露发布与注册入口。

mod event;
mod roots;
mod scan;
mod service;

use std::sync::Arc;

use sqlx::SqlitePool;

use crate::db::SyncDatabase;
use self::event::VolumeEventManager;

pub use service::LibraryService;

/// 构造书库服务：接收数据库连接，并在本模块内构造服务自持的卷事件管理器。
pub fn init(pool: SqlitePool, sync_db: SyncDatabase) -> LibraryService {
    let events = Arc::new(VolumeEventManager::new(pool.clone()));
    LibraryService::new(pool, sync_db, events)
}
