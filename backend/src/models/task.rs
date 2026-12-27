// Copyright 2026 Arayuz
// SPDX-License-Identifier: AGPL-3.0-only

//! 任务系统的数据结构。
//!
//! 能力：
//! - 任务状态、进度、查询条件与错误信息
//! - 创建任务请求数据
//! - 任务句柄与实时只读视图
//! - 任务服务错误
//!
//! 契约：共享任务状态的并发访问由任务句柄的方法封装（内部加锁），外部不接触底层任务状态；只读视图经句柄只读借访问读取，行为定义见 docs/任务系统.md。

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
    pub fn new(kind: TaskErrorKind, message: impl Into<String>) -> Self {
        Self {
            kind,
            message: message.into(),
        }
    }

    pub fn internal(message: impl Into<String>) -> Self {
        Self::new(TaskErrorKind::Internal, message)
    }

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
/// 未设置的 `retry_ineffective` 不限制；设置后按任务的重试无效属性精确匹配。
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
    /// 重试是否无效筛选条件；未设置不限制，设置后按任务属性精确匹配。
    #[serde(default)]
    pub retry_ineffective: Option<bool>,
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
    /// 是否重试无效（确定性失败：重试必然同样失败）；未失败、停止与 panic 为 false。
    pub(crate) retry_ineffective: bool,
    /// 创建时确定的标签；创建后只读。
    pub(crate) tags: HashMap<String, String>,
    /// 由任务类型解释的详情。
    pub(crate) details: Option<Value>,
}

impl Task {
    /// 幂等上报进度：仅 `Running` 状态写入，入参钳位到 `0.0..=1.0`；非 `Running`
    /// （含 `Created`、`Pending` 与已终止状态）静默忽略，重复调用无副作用，不改变状态、不触发通知。
    fn report_progress(&mut self, progress: f64) {
        if self.status == TaskStatus::Running {
            self.progress = progress.clamp(0.0, 1.0);
        }
    }

    /// 幂等设置任务属性 `retry_ineffective`（是否重试无效 / 确定性失败：重试必然同样失败）：
    /// 仅 `Running` 状态置 `true`；非 `Running`（含 `Created`、`Pending` 与已终止状态）
    /// 静默忽略，重复调用无副作用，不清除已置位的属性。
    fn report_retry_ineffective(&mut self) {
        if self.status == TaskStatus::Running {
            self.retry_ineffective = true;
        }
    }
}

/// 任务句柄：内部持有共享任务状态并封装并发访问，所有读写经其方法完成。
#[derive(Debug, Clone)]
pub(crate) struct TaskHandle {
    state: Arc<Mutex<Task>>,
}

impl TaskHandle {
    pub(crate) fn new(task: Task) -> Self {
        Self {
            state: Arc::new(Mutex::new(task)),
        }
    }

    /// 幂等上报进度：仅 `Running` 状态写入，入参钳位到 `0.0..=1.0`；非 `Running` 静默忽略。
    pub(crate) fn report_progress(&self, progress: f64) {
        let mut task = self.state.lock().unwrap_or_else(|error| error.into_inner());
        task.report_progress(progress);
    }

    /// 幂等设置任务属性 `retry_ineffective`：仅 `Running` 状态置 `true`；非 `Running` 静默忽略。
    pub(crate) fn report_retry_ineffective(&self) {
        let mut task = self.state.lock().unwrap_or_else(|error| error.into_inner());
        task.report_retry_ineffective();
    }

    /// 进入运行状态：当前状态为 `Created` / `Pending` 时置 `Running` 并归零进度，返回 `true`；
    /// 其余状态不改数据并返回 `false`。
    pub(crate) fn begin_running(&self) -> bool {
        let mut task = self.state.lock().unwrap_or_else(|error| error.into_inner());
        if matches!(task.status, TaskStatus::Created | TaskStatus::Pending) {
            task.status = TaskStatus::Running;
            task.progress = 0.0;
            true
        } else {
            false
        }
    }

    /// 按执行结果收敛任务：仅 `Running` 状态生效——成功置 `Succeeded` 且清空错误，
    /// 失败置 `Failed` 且写入错误（`retry_ineffective` 保持闭包写入值）；非 `Running` 不改数据。
    pub(crate) fn finish(&self, result: Result<(), TaskErrorInfo>) {
        let mut task = self.state.lock().unwrap_or_else(|error| error.into_inner());
        if task.status != TaskStatus::Running {
            return;
        }
        match result {
            Ok(()) => {
                task.status = TaskStatus::Succeeded;
                task.error = None;
            }
            Err(error) => {
                task.status = TaskStatus::Failed;
                task.error = Some(error);
            }
        }
    }

    /// 停止未开始的任务：仅 `Created` / `Pending` 置 `Failed`、记录停止原因并清除重试无效属性；
    /// 其余状态不改数据。
    pub(crate) fn stop_unstarted(&self) {
        let mut task = self.state.lock().unwrap_or_else(|error| error.into_inner());
        if matches!(task.status, TaskStatus::Created | TaskStatus::Pending) {
            task.status = TaskStatus::Failed;
            task.error = Some(TaskErrorInfo::stopped());
            task.retry_ineffective = false;
        }
    }

    /// 在一次加锁内对任务状态做只读借访问；锁与引用不逃逸，闭包内读取一致的任务状态。
    pub(crate) fn with_task<R>(&self, f: impl FnOnce(&Task) -> R) -> R {
        let task = self.state.lock().unwrap_or_else(|error| error.into_inner());
        f(&task)
    }
}

/// 持有任务句柄的实时只读视图。
#[derive(Debug, Clone)]
pub struct TaskView {
    task: TaskHandle,
}

impl TaskView {
    pub(crate) fn new(task: TaskHandle) -> Self {
        Self { task }
    }

    pub fn task_id(&self) -> String {
        self.task.with_task(|task| task.task_id.clone())
    }

    pub fn task_type(&self) -> String {
        self.task.with_task(|task| task.task_type.clone())
    }

    /// 返回任务显示名字；创建时确定，未设置显示名字时取任务类型原文。
    pub fn display_name(&self) -> String {
        self.task.with_task(|task| task.display_name.clone())
    }

    pub fn status(&self) -> TaskStatus {
        self.task.with_task(|task| task.status)
    }

    pub fn progress(&self) -> f64 {
        self.task.with_task(|task| task.progress)
    }

    pub fn error(&self) -> Option<TaskErrorInfo> {
        self.task.with_task(|task| task.error.clone())
    }

    /// 返回是否重试无效（确定性失败：重试必然同样失败）；未失败、停止与 panic 为 false。
    pub fn retry_ineffective(&self) -> bool {
        self.task.with_task(|task| task.retry_ineffective)
    }

    pub fn details(&self) -> Option<serde_json::Value> {
        self.task.with_task(|task| task.details.clone())
    }

    /// 返回创建时确定的任务标签；任务无标签时为空。
    pub fn tags(&self) -> HashMap<String, String> {
        self.task.with_task(|task| task.tags.clone())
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
    /// 是否重试无效（确定性失败：重试必然同样失败）；未失败任务为 false。
    pub(crate) retry_ineffective: bool,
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
mod tests {
    use super::*;

    fn task_with_status(status: TaskStatus, progress: f64) -> Task {
        Task {
            task_id: "task-1".to_owned(),
            task_type: "test-task".to_owned(),
            display_name: "test-task".to_owned(),
            status,
            progress,
            error: None,
            retry_ineffective: false,
            tags: HashMap::new(),
            details: None,
        }
    }

    mod report_progress {
        use super::*;

        #[test]
        fn writes_progress_when_running() {
            let handle = TaskHandle::new(task_with_status(TaskStatus::Running, 0.0));

            handle.report_progress(0.4);

            assert_eq!(handle.with_task(|task| task.progress), 0.4);
            assert_eq!(handle.with_task(|task| task.status), TaskStatus::Running);
        }

        #[test]
        fn clamps_out_of_range_progress() {
            let handle = TaskHandle::new(task_with_status(TaskStatus::Running, 0.5));

            handle.report_progress(-0.5);

            assert_eq!(handle.with_task(|task| task.progress), 0.0);

            handle.report_progress(1.5);

            assert_eq!(handle.with_task(|task| task.progress), 1.0);
        }

        #[test]
        fn ignores_progress_when_not_running() {
            let created = TaskHandle::new(task_with_status(TaskStatus::Created, 0.2));
            let failed = TaskHandle::new(task_with_status(TaskStatus::Failed, 0.3));

            created.report_progress(0.4);
            failed.report_progress(0.8);

            assert_eq!(created.with_task(|task| task.progress), 0.2);
            assert_eq!(failed.with_task(|task| task.progress), 0.3);
        }
    }

    mod report_retry_ineffective {
        use super::*;

        #[test]
        fn sets_flag_when_running() {
            let handle = TaskHandle::new(task_with_status(TaskStatus::Running, 0.0));

            handle.report_retry_ineffective();

            assert!(handle.with_task(|task| task.retry_ineffective));
            assert_eq!(handle.with_task(|task| task.status), TaskStatus::Running);
        }

        #[test]
        fn ignores_when_not_running() {
            for status in [
                TaskStatus::Created,
                TaskStatus::Pending,
                TaskStatus::Succeeded,
                TaskStatus::Failed,
            ] {
                let handle = TaskHandle::new(task_with_status(status, 0.0));

                handle.report_retry_ineffective();

                assert!(!handle.with_task(|task| task.retry_ineffective), "状态 {status:?} 不应置位");
            }
        }

        #[test]
        fn repeated_calls_are_idempotent() {
            let handle = TaskHandle::new(task_with_status(TaskStatus::Running, 0.0));

            handle.report_retry_ineffective();
            handle.report_retry_ineffective();

            assert!(handle.with_task(|task| task.retry_ineffective));
        }

        #[test]
        fn view_reads_same_flag() {
            let handle = TaskHandle::new(task_with_status(TaskStatus::Running, 0.0));
            let view = TaskView::new(handle.clone());

            handle.report_retry_ineffective();

            assert!(view.retry_ineffective());
            assert!(handle.with_task(|task| task.retry_ineffective));
        }
    }
}
