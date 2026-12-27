// Copyright 2026 Arayuz
// SPDX-License-Identifier: AGPL-3.0-only

use axum::extract::{Path, State};
use axum::Json;

use crate::error::AppError;
use crate::models::model_manager::ModelInfo;
use crate::AppState;

pub async fn list(State(state): State<AppState>) -> Json<Vec<ModelInfo>> {
    Json(state.models.list())
}

/// 触发后台下载：立即返回（状态置为下载中），实际下载与校验在后台进行。
/// 未知模型 → 404；该模型已在下载中 → 409；该模型最近一次下载失败且任务属性为重试无效 → 500（返回该失败文本，不新建任务）。
pub async fn download(
    State(state): State<AppState>,
    Path(name): Path<String>,
) -> Result<Json<ModelInfo>, AppError> {
    let info = state.models.download(&name)?;
    Ok(Json(info))
}

/// 删除模型；未知模型 → 404；该模型正在下载中 → 409。
pub async fn delete(
    State(state): State<AppState>,
    Path(name): Path<String>,
) -> Result<Json<ModelInfo>, AppError> {
    let info = state.models.delete(&name).await?;
    Ok(Json(info))
}
