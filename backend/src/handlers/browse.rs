// Copyright 2026 Arayuz
// SPDX-License-Identifier: AGPL-3.0-only

use axum::extract::Query;
use axum::Json;

use crate::error::AppError;
use crate::models::browse::{BrowseQuery, BrowseResult};
use crate::util::browse;

pub async fn list_directory(
    Query(params): Query<BrowseQuery>,
) -> Result<Json<BrowseResult>, AppError> {
    Ok(Json(browse::list_directory(params.path.as_deref()).await?))
}
