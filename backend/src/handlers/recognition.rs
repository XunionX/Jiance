// Copyright 2026 Arayuz
// SPDX-License-Identifier: AGPL-3.0-only

use axum::body::Bytes;
use axum::extract::State;
use axum::Json;

use crate::error::AppError;
use crate::models::recognition::PageRecognition;
use crate::AppState;

/// 请求体须为非空、可解码的图片字节，否则 400（页不存在由调用方取图那步处理，识别功能点不知页 / 卷）；
/// 引擎不可用 / 超时 / 并发超限 → 降级响应（503）；成功 → 组织好的单元列表与整页语言标记。
pub async fn post_recognition(
    State(state): State<AppState>,
    body: Bytes,
) -> Result<Json<PageRecognition>, AppError> {
    state.recognition.validate_image(&body)?;
    let recognition = state.recognition.recognize(&body).await?;
    Ok(Json(recognition))
}
