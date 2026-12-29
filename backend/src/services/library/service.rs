// Copyright 2026 Arayuz
// SPDX-License-Identifier: AGPL-3.0-only

//! 书库服务的实现。
//!
//! 注意：模块职责与对外契约见同模块入口 `mod.rs`。

use std::sync::Arc;

use sqlx::SqlitePool;

use crate::db::SyncDatabase;

use super::event::VolumeEventManager;

/// 书库服务：统一持有库根管理、扫描、卷事件发布与注册所需的数据库连接与卷事件管理器。
#[derive(Clone)]
pub struct LibraryService {
    pub(super) pool: SqlitePool,
    pub(super) sync_db: SyncDatabase,
    pub(super) events: Arc<VolumeEventManager>,
}

impl LibraryService {
    /// 接收数据库连接与卷事件管理器，只持有依赖、不构造项目对象。
    pub(super) fn new(
        pool: SqlitePool,
        sync_db: SyncDatabase,
        events: Arc<VolumeEventManager>,
    ) -> Self {
        Self {
            pool,
            sync_db,
            events,
        }
    }
}
