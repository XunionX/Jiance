// Copyright 2026 Arayuz
// SPDX-License-Identifier: AGPL-3.0-only

use axum::extract::{Path, Query, State};
use axum::http::StatusCode;
use axum::Json;

use crate::error::AppError;
use crate::models::label::{
    CreateBody, DisabledBody, LabelInfo, ListParams, RecomputeRequest, RecomputeSource,
    RecomputeSourceResult, RenameBody,
};
use crate::services::label::LabelService;

pub async fn list(
    State(labels): State<LabelService>,
    Query(params): Query<ListParams>,
) -> Result<Json<Vec<LabelInfo>>, AppError> {
    let disabled = params.disabled.map(|d| d != 0);
    let result = labels
        .list_infos(params.q.as_deref(), params.type_filter.as_deref(), disabled)
        .await?;
    Ok(Json(result))
}

pub async fn create(
    State(labels): State<LabelService>,
    Json(body): Json<CreateBody>,
) -> Result<(StatusCode, Json<LabelInfo>), AppError> {
    let label = labels.create(body.name).await?;
    Ok((StatusCode::CREATED, Json(label)))
}

pub async fn rename(
    Path(id): Path<i64>,
    State(labels): State<LabelService>,
    Json(body): Json<RenameBody>,
) -> Result<Json<LabelInfo>, AppError> {
    let label = labels.rename(id, body.name).await?;
    Ok(Json(label))
}

pub async fn set_disabled(
    Path(id): Path<i64>,
    State(labels): State<LabelService>,
    Json(body): Json<DisabledBody>,
) -> Result<Json<LabelInfo>, AppError> {
    let label = labels.set_disabled(id, body.disabled).await?;
    Ok(Json(label))
}

pub async fn delete(
    Path(id): Path<i64>,
    State(labels): State<LabelService>,
) -> Result<StatusCode, AppError> {
    labels.delete(id).await?;
    Ok(StatusCode::NO_CONTENT)
}

/// 来源按登记次序返回。
pub async fn sources(
    State(labels): State<LabelService>,
) -> Result<Json<Vec<RecomputeSource>>, AppError> {
    let sources: Vec<RecomputeSource> = labels
        .label_generators()
        .iter()
        .map(|generator| {
            let metadata = generator.metadata();
            RecomputeSource {
                source_type: metadata.source_type.to_string(),
                display_name: metadata.display_name.to_string(),
            }
        })
        .collect();
    Ok(Json(sources))
}

pub async fn recompute(
    State(labels): State<LabelService>,
    Json(body): Json<RecomputeRequest>,
) -> Result<Json<Vec<RecomputeSourceResult>>, AppError> {
    let results = labels.recompute(&body.sources).await?;
    Ok(Json(results))
}
