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

/// 任务失败或停止的错误信息：错误类型与错误内容。
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct TaskErrorInfo {
    /// 错误类型。
    pub kind: TaskErrorKind,
    /// 错误内容。
    pub message: String,
}

impl TaskErrorInfo {
    /// 构造内部错误。
    pub fn internal(message: impl Into<String>) -> Self {
        Self {
            kind: TaskErrorKind::Internal,
            message: message.into(),
        }
    }

    /// 构造任务已停止的错误。
    pub fn stopped() -> Self {
        Self {
            kind: TaskErrorKind::Stopped,
            message: "任务已停止".to_owned(),
        }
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
