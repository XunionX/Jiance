// Copyright 2026 Arayuz
// SPDX-License-Identifier: AGPL-3.0-only

use axum::extract::{Path, State};
use axum::Json;

use crate::error::AppError;
use crate::models::task::{TaskListQuery, TaskView, TaskVo};
use crate::services::task::TaskService;

pub async fn list(
    State(task_service): State<TaskService>,
    Json(query): Json<TaskListQuery>,
) -> Json<Vec<TaskVo>> {
    Json(
        task_service
            .list_tasks(&query)
            .into_iter()
            .map(to_vo)
            .collect(),
    )
}

pub async fn get(
    State(task_service): State<TaskService>,
    Path(task_id): Path<String>,
) -> Result<Json<TaskVo>, AppError> {
    let view = task_service.get_task(&task_id)?;
    Ok(Json(to_vo(view)))
}

fn to_vo(view: TaskView) -> TaskVo {
    TaskVo {
        task_id: view.task_id(),
        task_type: view.task_type(),
        display_name: view.display_name(),
        status: view.status(),
        progress: view.progress(),
        failure_reason: view.error().map(|error| error.message),
        retry_ineffective: view.retry_ineffective(),
        tags: view.tags(),
        details: view.details(),
    }
}
