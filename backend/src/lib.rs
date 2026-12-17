// Copyright 2026 Arayuz
// SPDX-License-Identifier: AGPL-3.0-only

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
