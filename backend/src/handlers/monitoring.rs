// Copyright 2026 Arayuz
// SPDX-License-Identifier: AGPL-3.0-only

use axum::extract::State;
use axum::Json;

use crate::error::AppError;
use crate::models::volume::{IOCacheStats, PageCacheStats};
use crate::services::volume::VolumeService;

pub async fn page_cache(
    State(volumes): State<VolumeService>,
) -> Result<Json<PageCacheStats>, AppError> {
    let stats = volumes.page_cache_stats();
    Ok(Json(stats))
}

pub async fn io_cache(
    State(volumes): State<VolumeService>,
) -> Result<Json<IOCacheStats>, AppError> {
    let stats = volumes.io_cache_stats();
    Ok(Json(stats))
}
