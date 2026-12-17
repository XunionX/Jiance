// Copyright 2026 Arayuz
// SPDX-License-Identifier: AGPL-3.0-only

use axum::extract::State;
use axum::Json;
use serde_json::json;

use crate::error::AppError;
use crate::models::volume::ResetRequest;
use crate::models::volume_event::{VolumeEvent, VolumeResetEvent};
use crate::services::library::LibraryService;

/// 重置：把三个开关表达为一条全库 `VolumeReset` 事件、经书库服务的发布入口发布。
///
/// 载荷不带卷 id（全库重置语义），各域处理方对本域数据做「清空」；发布入口内部一次
/// 完成事务 → 分发 → 提交 → 逐事件 info 日志 → 延迟任务，端点只构造事件并发布。
pub async fn reset(
    State(library): State<LibraryService>,
    Json(body): Json<ResetRequest>,
) -> Result<Json<serde_json::Value>, AppError> {
    let events = vec![VolumeEvent::VolumeReset(VolumeResetEvent {
        clear_index: body.clear_index,
        clear_labels: body.clear_labels,
        clear_thumbnails: body.clear_thumbnails,
    })];
    library.publish_events(&events).await?;

    Ok(Json(json!({ "cleared": true })))
}
