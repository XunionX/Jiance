// Copyright 2026 Arayuz
// SPDX-License-Identifier: AGPL-3.0-only

use axum::extract::{Path, State};
use axum::http::StatusCode;
use axum::response::IntoResponse;
use axum::Json;

use crate::error::AppError;
use crate::AppState;
use crate::models::volume::{
    NeighborResponse, VolumeInfo, VolumeListQuery, VolumeListResponse, VolumeNeighborsQuery,
    VolumeNeighborsResponse, VolumePageIndexResponse, VolumeReindexResponse,
};
use crate::services::volume::VolumeService;

/// 注意：`labels` 恒为空列表（规避 N+1 查询），仅单卷查询才加载标签。
pub async fn list(
    State(volumes): State<VolumeService>,
    Json(mut params): Json<VolumeListQuery>,
) -> Result<Json<VolumeListResponse>, AppError> {
    let page = params.page.unwrap_or(0);
    let per_page = params.per_page.unwrap_or(24).min(200);
    params.page = Some(page);
    params.per_page = Some(per_page);
    let result = volumes.list_volumes(params).await?;
    let items = result.records.iter().map(VolumeInfo::from).collect();
    Ok(Json(VolumeListResponse {
        items,
        total: result.total,
        page,
        per_page,
    }))
}

/// 惰性调用 `ensure_open_state`（未就绪则打开卷补齐页数 / 索引 / 指纹）。
pub async fn get(
    State(state): State<AppState>,
    Path(id): Path<i64>,
) -> Result<Json<VolumeInfo>, AppError> {
    let volume = state.volumes.ensure_open_state(id).await?;
    let mut info = VolumeInfo::from(&volume);
    info.labels = state.volumes.get_labels(volume.id).await;
    Ok(Json(info))
}

pub async fn reindex(
    State(volumes): State<VolumeService>,
    Path(id): Path<i64>,
) -> Result<Json<VolumeReindexResponse>, AppError> {
    Ok(Json(volumes.reindex_volume(id).await?))
}

/// 纯 DB 操作，不打开文件。当前卷自身为失败卷时仍可返回邻居。
pub async fn get_prev_neighbor(
    State(volumes): State<VolumeService>,
    Path(id): Path<i64>,
    Json(params): Json<VolumeListQuery>,
) -> Result<Json<NeighborResponse>, AppError> {
    let neighbor_id = volumes.get_neighbor(id, "prev", params).await?;
    Ok(Json(NeighborResponse { id: neighbor_id }))
}

/// 纯 DB 操作，不打开文件。当前卷自身为失败卷时仍可返回邻居。
pub async fn get_next_neighbor(
    State(volumes): State<VolumeService>,
    Path(id): Path<i64>,
    Json(params): Json<VolumeListQuery>,
) -> Result<Json<NeighborResponse>, AppError> {
    let neighbor_id = volumes.get_neighbor(id, "next", params).await?;
    Ok(Json(NeighborResponse { id: neighbor_id }))
}

pub async fn get_neighbors(
    State(volumes): State<VolumeService>,
    Path(id): Path<i64>,
    Json(params): Json<VolumeNeighborsQuery>,
) -> Result<Json<VolumeNeighborsResponse>, AppError> {
    Ok(Json(volumes.get_neighbors(id, params).await?))
}

pub async fn get_page_index(
    State(volumes): State<VolumeService>,
    Path(id): Path<i64>,
    Json(params): Json<VolumeListQuery>,
) -> Result<Json<VolumePageIndexResponse>, AppError> {
    Ok(Json(volumes.get_page_index(id, params).await?))
}

/// 并发触发时幂等防重入。
pub async fn generate_thumbnails(
    State(volumes): State<VolumeService>,
) -> Result<impl IntoResponse, AppError> {
    volumes.generate_all_thumbnails().await?;
    Ok((
        StatusCode::ACCEPTED,
        Json(serde_json::json!({ "message": "缩略图生成任务已启动" })),
    ))
}
