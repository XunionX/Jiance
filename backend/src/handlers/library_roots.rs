// Copyright 2026 Arayuz
// SPDX-License-Identifier: AGPL-3.0-only

use axum::extract::{Path, State};
use axum::Json;

use crate::error::AppError;
use crate::models::library_root::{CreateLibraryRoot, LibraryRoot};
use crate::services::library::LibraryService;

pub async fn list(
    State(library): State<LibraryService>,
) -> Result<Json<Vec<LibraryRoot>>, AppError> {
    Ok(Json(library.list_library_roots()?))
}

pub async fn create(
    State(library): State<LibraryService>,
    Json(input): Json<CreateLibraryRoot>,
) -> Result<Json<LibraryRoot>, AppError> {
    Ok(Json(library.create_library_root(input).await?))
}

pub async fn delete(
    State(library): State<LibraryService>,
    Path(id): Path<i64>,
) -> Result<Json<serde_json::Value>, AppError> {
    library.delete_library_root(id).await?;
    Ok(Json(serde_json::json!({ "deleted": true })))
}
