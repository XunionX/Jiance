// Copyright 2026 Arayuz
// SPDX-License-Identifier: AGPL-3.0-only

use axum::extract::rejection::JsonRejection;
use axum::extract::State;
use axum::Json;

use crate::error::AppError;
use crate::models::translation::TranslationRequest;
use crate::AppState;

/// 请求体反序列化失败（缺字段 / 非法 JSON / 非 JSON 内容类型）→ 400（覆盖 axum 默认的 422 / 415）。
/// 空文本批次 → 200 + 空列表；引擎不可用 / 超时 / 并发超限 → 降级响应（503）。
pub async fn post_translation(
    State(state): State<AppState>,
    body: Result<Json<TranslationRequest>, JsonRejection>,
) -> Result<Json<Vec<String>>, AppError> {
    let Json(request) = body.map_err(|rejection| AppError::BadRequest(rejection.body_text()))?;
    let translations = state
        .translation
        .translate_batch(&request.texts, &request.target_lang)
        .await?;
    Ok(Json(translations))
}
