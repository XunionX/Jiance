// Copyright 2026 Arayuz
// SPDX-License-Identifier: AGPL-3.0-only

use axum::extract::State;
use axum::Json;

use crate::error::AppError;
use crate::models::dict::OptionItem;
use crate::util::dict;
use crate::AppState;

pub async fn label_types(
    State(state): State<AppState>,
) -> Result<Json<Vec<OptionItem>>, AppError> {
    Ok(Json(
        dict::read_domain(&state.pool, crate::models::label::DICT_DOMAIN).await?,
    ))
}

pub async fn volume_kinds(
    State(state): State<AppState>,
) -> Result<Json<Vec<OptionItem>>, AppError> {
    Ok(Json(
        dict::read_domain(&state.pool, crate::models::volume_kind::DICT_DOMAIN).await?,
    ))
}

pub async fn scan_modes(
    State(state): State<AppState>,
) -> Result<Json<Vec<OptionItem>>, AppError> {
    Ok(Json(
        dict::read_domain(&state.pool, crate::models::scan::DICT_DOMAIN).await?,
    ))
}
