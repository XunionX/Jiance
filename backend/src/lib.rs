// Copyright 2026 Arayuz
// SPDX-License-Identifier: AGPL-3.0-only

//! 后端 crate 根：模块声明、应用状态聚合与提取器桥接。
//!
//! 能力：
//! - 声明后端各层模块
//! - 聚合数据库连接池与各服务实例为 `AppState`
//! - 通过 `FromRef` 向 handler 提供各服务提取

pub mod bootstrap;
pub mod config;
pub mod db;
pub mod error;
pub mod handlers;
pub mod logging;
pub mod models;
pub mod platform;
pub mod util;
pub mod services;

use axum::extract::FromRef;
use db::SyncDatabase;
use services::compression_cache::CompressionCacheService;
use services::label::LabelService;
use services::library::LibraryService;
use services::model_manager::ModelService;
use services::recognition::RecognitionService;
use services::settings::SettingsService;
use services::task::TaskService;
use services::translation::TranslationService;
use services::volume::VolumeService;
use sqlx::SqlitePool;

#[derive(Clone)]
pub struct AppState {
    pub pool: SqlitePool,
    pub sync_db: SyncDatabase,
    pub library: LibraryService,
    pub settings: SettingsService,
    pub volumes: VolumeService,
    pub compression_cache: CompressionCacheService,
    pub labels: LabelService,
    pub recognition: RecognitionService,
    pub translation: TranslationService,
    pub models: ModelService,
    pub task_service: TaskService,
}

impl FromRef<AppState> for SqlitePool {
    fn from_ref(state: &AppState) -> Self {
        state.pool.clone()
    }
}

impl FromRef<AppState> for SettingsService {
    fn from_ref(state: &AppState) -> Self {
        state.settings.clone()
    }
}

impl FromRef<AppState> for LabelService {
    fn from_ref(state: &AppState) -> Self {
        state.labels.clone()
    }
}

impl FromRef<AppState> for TaskService {
    fn from_ref(state: &AppState) -> Self {
        state.task_service.clone()
    }
}

impl FromRef<AppState> for VolumeService {
    fn from_ref(state: &AppState) -> Self {
        state.volumes.clone()
    }
}

impl FromRef<AppState> for LibraryService {
    fn from_ref(state: &AppState) -> Self {
        state.library.clone()
    }
}
