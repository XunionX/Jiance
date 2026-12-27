// Copyright 2026 Arayuz
// SPDX-License-Identifier: AGPL-3.0-only

//! 任务系统的数据结构。
//!
//! 能力：
//! - 任务状态、进度、查询条件与错误信息
//! - 创建任务请求数据
//! - 任务共享状态引用与实时只读视图
//! - 任务服务错误
//!
//! 契约：共享任务状态只经只读视图访问，不暴露可变入口；行为定义见 docs/任务系统.md。

use std::collections::HashMap;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};

use serde::{Deserialize, Serialize};
use serde_json::Value;

/// 任务失败或停止的错误类型。
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum TaskErrorKind {
    /// 读取卷文件失败。
    FileRead,
    /// 任务被停止。
    Stopped,
    /// 任务执行时 panic。
    Panic,
    /// 任务内部错误。
    Internal,
}

/// 任务的当前状态。
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum TaskStatus {
    /// 已创建，等待显式启动。
    Created,
    /// 已请求启动，但尚未获准执行。
    Pending,
    /// 正在执行任务。
    Running,
    /// 执行成功。
    Succeeded,
    /// 执行失败或已停止。
    Failed,
}

/// 任务失败或停止的错误信息：错误类型、错误内容与重试是否无效标注。
///
/// `retry_ineffective`（是否重试无效 / 确定性失败：重试必然同样失败）由任务创建者填写，
/// 默认 `false`；任务系统只存储透传、不解释该标注。
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct TaskErrorInfo {
    /// 错误类型。
    pub kind: TaskErrorKind,
    /// 错误内容。
    pub message: String,
    /// 是否重试无效（确定性失败：重试必然同样失败）；由任务创建者填写。
    pub retry_ineffective: bool,
}

impl TaskErrorInfo {
    /// 构造错误信息，只填必填的错误类型与错误内容；`retry_ineffective` 默认 `false`，
    /// 需要标注重试无效的调用方自行置位。
    pub fn new(kind: TaskErrorKind, message: impl Into<String>) -> Self {
        Self {
            kind,
            message: message.into(),
            retry_ineffective: false,
        }
    }

    /// 构造内部错误；重试是否无效默认否。
    pub fn internal(message: impl Into<String>) -> Self {
        Self::new(TaskErrorKind::Internal, message)
    }

    /// 构造任务已停止的错误；重试是否无效默认否。
    pub fn stopped() -> Self {
        Self::new(TaskErrorKind::Stopped, "任务已停止")
    }
}

/// 任务服务错误。
#[derive(Debug, thiserror::Error)]
pub enum TaskError {
    /// 任务类型为空。
    #[error("任务类型不能为空")]
    EmptyTaskType,

    /// 任务标识为空。
    #[error("任务标识不能为空")]
    EmptyTaskId,

    /// 任务不存在。
    #[error("任务 {0} 不存在")]
    TaskNotFound(String),

    /// 任务已启动，不能重复启动。
    #[error("任务 {0} 已启动")]
    TaskAlreadyStarted(String),

    /// 任务尚未启动。
    #[error("任务 {0} 尚未启动")]
    TaskNotStarted(String),

    /// 任务已进入终止状态。
    #[error("任务 {0} 已终止")]
    TaskAlreadyTerminated(String),

    /// 运行时内部状态不满足操作前提。
    #[error("任务 {0} 的执行状态无效")]
    InvalidExecutionState(String),

    /// 生成的任务标识与已有任务冲突。
    #[error("任务标识 {0} 冲突")]
    TaskIdCollision(String),
}

/// 任务列表 JSON 查询条件。
///
/// 未设置的 `task_type` 不限制任务类型；设置后按任务类型精确匹配。
/// `statuses` 为空不限制状态；多个状态取并集，命中任一状态即保留。
/// `tags` 为空不限制标签；非空时任务标签必须包含全部键值对。
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
pub struct TaskListQuery {
    /// 可选的任务类型筛选条件。
    pub task_type: Option<String>,
    /// 状态筛选条件；空数组表示不限制，多个状态取并集。
    #[serde(default)]
    pub statuses: Vec<TaskStatus>,
    /// 标签筛选条件；空 map 表示不限制，非空时要求任务标签包含全部键值对。
    #[serde(default)]
    pub tags: HashMap<String, String>,
}

/// 任务的内部状态数据，由任务服务管理并包装为只读投影。
#[derive(Debug, Clone, PartialEq, Serialize)]
pub(crate) struct Task {
    /// 任务标识。
    pub(crate) task_id: String,
    /// 任务类型。
    pub(crate) task_type: String,
    /// 任务显示名字；创建时确定并归一，未设置或为空字符串时取任务类型原文。
    pub(crate) display_name: String,
    /// 当前状态。
    pub(crate) status: TaskStatus,
    /// 任务进度，范围 0..1。
    pub(crate) progress: f64,
    /// 失败或停止的错误信息；未失败时为空。
    pub(crate) error: Option<TaskErrorInfo>,
    /// 创建时确定的标签；创建后只读。
    pub(crate) tags: HashMap<String, String>,
    /// 由任务类型解释的详情。
    pub(crate) details: Option<Value>,
}

impl Task {
    /// 幂等上报进度：仅 `Running` 状态写入，入参钳位到 `0.0..=1.0`；非 `Running`
    /// （含 `Created`、`Pending` 与已终止状态）静默忽略，重复调用无副作用，不改变状态、不触发通知。
    pub(crate) fn report_progress(&mut self, progress: f64) {
        if self.status == TaskStatus::Running {
            self.progress = progress.clamp(0.0, 1.0);
        }
    }
}

/// 单条任务的共享状态引用。
pub(crate) type SharedTask = Arc<Mutex<Task>>;

/// 持有共享任务状态引用的实时只读视图。
#[derive(Debug, Clone)]
pub struct TaskView {
    task: SharedTask,
}

impl TaskView {
    pub(crate) fn new(task: SharedTask) -> Self {
        Self { task }
    }

    pub fn task_id(&self) -> String {
        let task = self.task.lock().unwrap_or_else(|error| error.into_inner());
        task.task_id.clone()
    }

    pub fn task_type(&self) -> String {
        let task = self.task.lock().unwrap_or_else(|error| error.into_inner());
        task.task_type.clone()
    }

    /// 返回任务显示名字；创建时确定，未设置显示名字时取任务类型原文。
    pub fn display_name(&self) -> String {
        let task = self.task.lock().unwrap_or_else(|error| error.into_inner());
        task.display_name.clone()
    }

    pub fn status(&self) -> TaskStatus {
        let task = self.task.lock().unwrap_or_else(|error| error.into_inner());
        task.status
    }

    pub fn progress(&self) -> f64 {
        let task = self.task.lock().unwrap_or_else(|error| error.into_inner());
        task.progress
    }

    pub fn error(&self) -> Option<TaskErrorInfo> {
        let task = self.task.lock().unwrap_or_else(|error| error.into_inner());
        task.error.clone()
    }

    pub fn details(&self) -> Option<serde_json::Value> {
        let task = self.task.lock().unwrap_or_else(|error| error.into_inner());
        task.details.clone()
    }

    /// 返回创建时确定的任务标签；任务无标签时为空。
    pub fn tags(&self) -> HashMap<String, String> {
        let task = self.task.lock().unwrap_or_else(|error| error.into_inner());
        task.tags.clone()
    }
}

/// 任务视图对象：任务数据的只读表示。
#[derive(Debug, Clone, Serialize)]
pub struct TaskVo {
    pub(crate) task_id: String,
    pub(crate) task_type: String,
    /// 任务显示名字；创建时确定，恒为非空。
    pub(crate) display_name: String,
    pub(crate) status: TaskStatus,
    pub(crate) progress: f64,
    pub(crate) failure_reason: Option<String>,
    pub(crate) tags: HashMap<String, String>,
    pub(crate) details: Option<Value>,
}

/// 进程内创建任务的请求数据；执行闭包由服务调用单独接收。
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct CreateTaskRequest {
    /// 任务类型；必须非空。
    pub task_type: String,
    /// 任务显示名字；未设置或为空字符串时取任务类型原文。
    pub display_name: Option<String>,
    /// 标签键值；空 map 表示任务无标签。
    #[serde(default)]
    pub tags: HashMap<String, String>,
    /// 由任务类型解释的详情。
    pub details: Option<Value>,
}

/// 停止信号：任务被请求停止时置位；执行闭包在长任务中轮询它，命中即终止并清理。
#[derive(Clone)]
pub struct StopSignal(Arc<AtomicBool>);

impl StopSignal {
    pub(crate) fn new() -> Self {
        Self(Arc::new(AtomicBool::new(false)))
    }

    /// 是否已请求停止。
    pub fn is_stopped(&self) -> bool {
        self.0.load(Ordering::Relaxed)
    }

    pub(crate) fn request(&self) {
        self.0.store(true, Ordering::Relaxed);
    }
}

#[cfg(test)]
mod report_progress {
    use super::*;

    fn task_with_status(status: TaskStatus, progress: f64) -> Task {
        Task {
            task_id: "task-1".to_owned(),
            task_type: "test-task".to_owned(),
            display_name: "test-task".to_owned(),
            status,
            progress,
            error: None,
            tags: HashMap::new(),
            details: None,
        }
    }

    #[test]
    fn writes_progress_when_running() {
        let mut task = task_with_status(TaskStatus::Running, 0.0);

        task.report_progress(0.4);

        assert_eq!(task.progress, 0.4);
        assert_eq!(task.status, TaskStatus::Running);
    }

    #[test]
    fn clamps_out_of_range_progress() {
        let mut task = task_with_status(TaskStatus::Running, 0.5);

        task.report_progress(-0.5);

        assert_eq!(task.progress, 0.0);

        task.report_progress(1.5);

        assert_eq!(task.progress, 1.0);
    }

    #[test]
    fn ignores_progress_when_not_running() {
        let mut created = task_with_status(TaskStatus::Created, 0.2);
        let mut failed = task_with_status(TaskStatus::Failed, 0.3);

        created.report_progress(0.4);
        failed.report_progress(0.8);

        assert_eq!(created.progress, 0.2);
        assert_eq!(failed.progress, 0.3);
    }
}
