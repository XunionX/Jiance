// Copyright 2026 Arayuz
// SPDX-License-Identifier: AGPL-3.0-only

use axum::extract::State;
use axum::Json;
use std::collections::HashMap;

use crate::error::AppError;
use crate::models::settings::SettingModuleDef;
use crate::services::settings::SettingsService;

pub async fn get_schema(State(service): State<SettingsService>) -> Json<Vec<SettingModuleDef>> {
    Json(service.visible_schema())
}

pub async fn get_settings(
    State(service): State<SettingsService>,
) -> Result<Json<HashMap<String, String>>, AppError> {
    let values = service.visible_values().await?;
    Ok(Json(values))
}

pub async fn update_settings(
    State(service): State<SettingsService>,
    Json(changes): Json<HashMap<String, String>>,
) -> Result<Json<HashMap<String, String>>, AppError> {
    let result = service.update(&changes).await?;
    Ok(Json(result))
}
