// Copyright 2026 Arayuz
// SPDX-License-Identifier: AGPL-3.0-only

//! 任务服务的创建、执行、状态查询与执行结束等待。
//!
//! 能力：
//! - 创建任务并保存执行闭包产生的 future
//! - 按任务标识安排执行与立即停止，由执行闭包自行更新进度
//! - 查询、列出任务只读视图
//! - 异步等待已启动任务结束并返回最终视图
//!
//! 契约：服务列表持有任务记录；启停准入与状态迁移由本服务维护，执行 future 由记录保存，执行真正开始时进入 Running；TaskView 是唯一实时只读视图，底层 Task 不对外暴露；行为定义见 docs/任务系统.md。

use std::collections::HashMap;
use std::future::Future;
use std::panic::AssertUnwindSafe;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{SystemTime, UNIX_EPOCH};

use futures_util::{future::BoxFuture, FutureExt};
use tokio::sync::watch;

use crate::error::AppError;
use crate::models::task::{
    CreateTaskRequest, SharedTask, StopSignal, Task, TaskError, TaskErrorInfo, TaskListQuery, TaskStatus, TaskView,
};

type TaskExecution = BoxFuture<'static, Result<(), TaskErrorInfo>>;

/// 服务为单条任务保存的共享状态引用、执行 future、结束通知发送端与停止信号。
pub(super) struct TaskEntry {
    task: SharedTask,
    execution: Option<TaskExecution>,
    watch_sender: watch::Sender<TaskView>,
    signal: StopSignal,
}

static NEXT_TASK_SEQUENCE: AtomicU64 = AtomicU64::new(0);

impl From<TaskError> for AppError {
    fn from(error: TaskError) -> Self {
        match error {
            TaskError::EmptyTaskType | TaskError::EmptyTaskId => AppError::BadRequest(error.to_string()),
            TaskError::TaskNotFound(task_id) => AppError::NotFound(format!("任务 {task_id} 不存在")),
            TaskError::TaskAlreadyStarted(task_id) => AppError::Conflict(format!("任务 {task_id} 已启动")),
            TaskError::TaskNotStarted(task_id) => AppError::Conflict(format!("任务 {task_id} 尚未启动")),
            TaskError::TaskAlreadyTerminated(task_id) => AppError::Conflict(format!("任务 {task_id} 已终止")),
            TaskError::InvalidExecutionState(message) | TaskError::TaskIdCollision(message) => AppError::Internal(message),
        }
    }
}

/// 进程内任务服务；克隆实例共享同一任务列表。
#[derive(Clone)]
pub struct TaskService {
    tasks: Arc<Mutex<HashMap<String, TaskEntry>>>,
}

impl TaskService {
    pub(super) fn new() -> Self {
        Self {
            tasks: Arc::new(Mutex::new(HashMap::new())),
        }
    }

    /// 创建处于 Created 状态的任务，返回共享同一任务状态的只读视图；把共享任务引用与停止信号交给执行闭包并保存 future，本调用不启动任务。
    pub(crate) fn create_task<F, Fut>(&self, request: CreateTaskRequest, execute: F) -> Result<TaskView, TaskError>
    where
        F: FnOnce(SharedTask, StopSignal) -> Fut + Send + 'static,
        Fut: Future<Output = Result<(), TaskErrorInfo>> + Send + 'static,
    {
        if request.task_type.is_empty() {
            return Err(TaskError::EmptyTaskType);
        }

        let task_id = next_task_id();
        let display_name = request
            .display_name
            .filter(|name| !name.is_empty())
            .unwrap_or_else(|| request.task_type.clone());
        let task = Arc::new(Mutex::new(Task {
            task_id: task_id.clone(),
            task_type: request.task_type,
            display_name,
            status: TaskStatus::Created,
            progress: 0.0,
            error: None,
            tags: request.tags,
            details: request.details,
        }));
        let signal = StopSignal::new();
        let execution: TaskExecution = Box::pin(execute(Arc::clone(&task), signal.clone()));
        let view = TaskView::new(Arc::clone(&task));
        let (watch_sender, _) = watch::channel(TaskView::new(Arc::clone(&task)));
        let entry = TaskEntry {
            task,
            execution: Some(execution),
            watch_sender,
            signal,
        };

        let mut tasks = self.tasks.lock().map_err(|_| TaskError::InvalidExecutionState(task_id.clone()))?;
        if tasks.contains_key(&task_id) {
            return Err(TaskError::TaskIdCollision(task_id));
        }
        tasks.insert(task_id, entry);

        Ok(view)
    }

    /// 启动处于 created / pending 的任务；重复启动或已终止返回错误。
    pub fn start(&self, task_id: &str) -> Result<(), TaskError> {
        if task_id.is_empty() {
            return Err(TaskError::EmptyTaskId);
        }

        let mut tasks = self.tasks.lock().map_err(|_| TaskError::InvalidExecutionState(task_id.to_owned()))?;
        let entry = tasks.get_mut(task_id).ok_or_else(|| TaskError::TaskNotFound(task_id.to_owned()))?;
        let execution = {
            let task = entry.task.lock().map_err(|_| TaskError::InvalidExecutionState(task_id.to_owned()))?;
            match task.status {
                TaskStatus::Succeeded | TaskStatus::Failed => {
                    return Err(TaskError::TaskAlreadyTerminated(task_id.to_owned()));
                }
                TaskStatus::Running => {
                    return Err(TaskError::TaskAlreadyStarted(task_id.to_owned()));
                }
                TaskStatus::Created | TaskStatus::Pending => {}
            }

            let Some(execution) = entry.execution.take() else {
                return Ok(());
            };
            execution
        };

        let service = self.clone();
        let task_id = task_id.to_owned();
        tokio::spawn(async move { service.run_task(task_id, execution).await });
        Ok(())
    }

    /// 停止未终止的任务；已终止返回错误。
    ///
    /// 未开始任务直接置为失败并丢弃执行 future；运行中任务只置停止信号并等待执行结束，
    /// 最终状态由执行结果决定。返回时运行中任务的执行器已结束。
    pub async fn stop(&self, task_id: &str) -> Result<(), TaskError> {
        if task_id.is_empty() {
            return Err(TaskError::EmptyTaskId);
        }

        let waits_for_execution = {
            let mut tasks = self.tasks.lock().map_err(|_| TaskError::InvalidExecutionState(task_id.to_owned()))?;
            let entry = tasks.get_mut(task_id).ok_or_else(|| TaskError::TaskNotFound(task_id.to_owned()))?;
            let mut task = entry.task.lock().map_err(|_| TaskError::InvalidExecutionState(task_id.to_owned()))?;
            match task.status {
                TaskStatus::Succeeded | TaskStatus::Failed => {
                    return Err(TaskError::TaskAlreadyTerminated(task_id.to_owned()));
                }
                TaskStatus::Created | TaskStatus::Pending => {
                    task.status = TaskStatus::Failed;
                    task.error = Some(TaskErrorInfo::stopped());
                    entry.execution.take();
                    false
                }
                TaskStatus::Running => {
                    entry.signal.request();
                    true
                }
            }
        };

        if waits_for_execution {
            self.watch(task_id).await?;
        }

        log::info!("任务 {task_id} 停止请求已处理");
        Ok(())
    }

    /// 查询任务的当前状态、进度与错误信息，并返回共享同一任务状态的只读视图。
    pub fn get_task(&self, task_id: &str) -> Result<TaskView, TaskError> {
        if task_id.is_empty() {
            return Err(TaskError::EmptyTaskId);
        }
        let tasks = self.tasks.lock().map_err(|_| TaskError::InvalidExecutionState(task_id.to_owned()))?;
        let entry = tasks.get(task_id).ok_or_else(|| TaskError::TaskNotFound(task_id.to_owned()))?;
        Ok(TaskView::new(Arc::clone(&entry.task)))
    }

    /// 按类型、状态与标签筛选任务，返回按任务标识升序排列的实时只读视图。
    ///
    /// 未设置的类型、空状态列表或空标签不限制筛选；非空标签要求任务标签包含其中全部键值对；无匹配时返回空数组。
    pub fn list_tasks(&self, query: &TaskListQuery) -> Vec<TaskView> {
        let tasks = self.tasks.lock().unwrap_or_else(|error| error.into_inner());
        let mut views = Vec::with_capacity(tasks.len());
        for entry in tasks.values() {
            let task = entry.task.lock().unwrap_or_else(|error| error.into_inner());
            let matches_type = query.task_type.as_deref().is_none_or(|task_type| task.task_type.as_str() == task_type);
            let matches_status = query.statuses.is_empty() || query.statuses.contains(&task.status);
            let matches_tags = query.tags.is_empty() || query.tags.iter().all(|(key, value)| task.tags.get(key) == Some(value));
            if matches_type && matches_status && matches_tags {
                views.push(TaskView::new(Arc::clone(&entry.task)));
            }
        }
        views.sort_by_key(|view| view.task_id());
        views
    }

    /// 异步等待已启动任务执行结束，并返回最终只读视图。
    ///
    /// 已终止任务立即返回；等待中的运行中任务被停止后，仍等待执行器真正结束再返回最终视图。
    pub async fn watch(&self, task_id: &str) -> Result<TaskView, TaskError> {
        if task_id.is_empty() {
            return Err(TaskError::EmptyTaskId);
        }
        let mut receiver = {
            let tasks = self.tasks.lock().map_err(|_| TaskError::InvalidExecutionState(task_id.to_owned()))?;
            let entry = tasks.get(task_id).ok_or_else(|| TaskError::TaskNotFound(task_id.to_owned()))?;
            if entry.execution.is_some() {
                return Err(TaskError::TaskNotStarted(task_id.to_owned()));
            }
            let mut receiver = entry.watch_sender.subscribe();
            receiver.borrow_and_update();
            receiver
        };
        if matches!(receiver.borrow().status(), TaskStatus::Succeeded | TaskStatus::Failed) {
            return Ok(receiver.borrow().clone());
        }
        receiver.changed().await.map_err(|_| TaskError::InvalidExecutionState(task_id.to_owned()))?;
        let view = receiver.borrow().clone();
        Ok(view)
    }

    /// 执行 future 并收敛最终结果。
    ///
    /// 进入 future 前将非终止任务置为 Running 并把进度归零；执行结束后按执行结果收敛：
    /// 成功即 Succeeded，失败即 Failed 并保存错误。已终止任务不执行且不发送结束通知。
    async fn run_task(&self, task_id: String, execution: TaskExecution) {
        {
            let tasks = self.tasks.lock().unwrap_or_else(|error| error.into_inner());
            let Some(entry) = tasks.get(&task_id) else {
                return;
            };
            let mut task = entry.task.lock().unwrap_or_else(|error| error.into_inner());
            if matches!(task.status, TaskStatus::Succeeded | TaskStatus::Failed) {
                return;
            }
            task.status = TaskStatus::Running;
            task.progress = 0.0;
        }

        let result = match AssertUnwindSafe(execution).catch_unwind().await {
            Ok(result) => result,
            Err(_) => {
                log::error!("任务 {task_id} 执行 panic");
                Err(TaskErrorInfo::internal("任务执行异常终止"))
            }
        };

        let mut tasks = self.tasks.lock().unwrap_or_else(|error| error.into_inner());
        let Some(entry) = tasks.get_mut(&task_id) else {
            return;
        };
        {
            let mut task = entry.task.lock().unwrap_or_else(|error| error.into_inner());
            if task.status == TaskStatus::Running {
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
        }
        let view = TaskView::new(Arc::clone(&entry.task));
        let _ = entry.watch_sender.send_replace(view);
    }
}

impl Default for TaskService {
    fn default() -> Self {
        Self::new()
    }
}

fn next_task_id() -> String {
    let sequence = NEXT_TASK_SEQUENCE.fetch_add(1, Ordering::Relaxed);
    let timestamp = SystemTime::now().duration_since(UNIX_EPOCH).unwrap_or_default().as_nanos();
    format!("task-{}-{timestamp}-{sequence}", std::process::id())
}

#[cfg(test)]
mod tests {
    use std::collections::HashMap;
    use std::sync::atomic::{AtomicUsize, Ordering};
    use std::sync::Arc;

    use tokio::sync::{mpsc, oneshot};

    use crate::models::task::{TaskError, TaskErrorKind, TaskView};

    use super::{CreateTaskRequest, TaskErrorInfo, TaskExecution, TaskListQuery, TaskService, TaskStatus};

    const TASK_TYPE: &str = "memory-task";

    fn create_request(task_type: &str) -> CreateTaskRequest {
        CreateTaskRequest {
            task_type: task_type.to_owned(),
            display_name: None,
            tags: HashMap::new(),
            details: Some(serde_json::json!({ "source": "memory" })),
        }
    }

    /// 列表查询：只设任务类型，状态与标签不限制。
    fn type_query(task_type: Option<&str>) -> TaskListQuery {
        TaskListQuery {
            task_type: task_type.map(str::to_owned),
            statuses: Vec::new(),
            tags: HashMap::new(),
        }
    }

    /// 断言视图处于停止后的失败状态：failed、错误类型 stopped、内容「任务已停止」、重试无效标注为否。
    fn assert_stopped(view: &TaskView) {
        assert_eq!(view.status(), TaskStatus::Failed);
        let error = view.error().expect("停止的任务应有错误信息");
        assert_eq!(error.kind, TaskErrorKind::Stopped);
        assert_eq!(error.message, "任务已停止");
        assert!(!error.retry_ineffective);
    }

    fn take_execution(service: &TaskService, task_id: &str) -> TaskExecution {
        let mut tasks = service.tasks.lock().unwrap();
        tasks.get_mut(task_id).unwrap().execution.take().unwrap()
    }

    mod create_task {
        use super::*;

        #[tokio::test]
        async fn creates_task_without_polling_future() {
            let service = TaskService::new();
            let closure_calls = Arc::new(AtomicUsize::new(0));
            let future_calls = Arc::new(AtomicUsize::new(0));
            let request = create_request(TASK_TYPE);

            let task = service
                .create_task(request.clone(), {
                    let closure_calls = Arc::clone(&closure_calls);
                    let future_calls = Arc::clone(&future_calls);
                    move |_, _| {
                        closure_calls.fetch_add(1, Ordering::SeqCst);
                        Box::pin(async move {
                            future_calls.fetch_add(1, Ordering::SeqCst);
                            Ok(())
                        })
                    }
                })
                .unwrap();

            assert_eq!(closure_calls.load(Ordering::SeqCst), 1);
            assert_eq!(future_calls.load(Ordering::SeqCst), 0);
            assert!(!task.task_id().is_empty());
            assert_eq!(task.task_type(), TASK_TYPE);
            assert_eq!(task.display_name(), TASK_TYPE);
            assert_eq!(task.status(), TaskStatus::Created);
            assert_eq!(task.progress(), 0.0);
            assert_eq!(task.error(), None);
            assert_eq!(task.tags(), request.tags);
            assert_eq!(task.details(), request.details);

            let view = service.get_task(&task.task_id()).unwrap();
            assert_eq!(view.task_id(), task.task_id());
            assert_eq!(view.task_type(), TASK_TYPE);
            assert_eq!(view.display_name(), TASK_TYPE);
            assert_eq!(view.status(), TaskStatus::Created);
            assert_eq!(view.progress(), 0.0);
            assert_eq!(view.error(), None);
            assert_eq!(view.tags(), request.tags);
            assert_eq!(view.details(), request.details);
        }

        #[tokio::test]
        async fn rejects_empty_task_type_without_invoking_execute() {
            let service = TaskService::new();
            let closure_calls = Arc::new(AtomicUsize::new(0));

            let error = match service.create_task(create_request(""), {
                let closure_calls = Arc::clone(&closure_calls);
                move |_, _| {
                    closure_calls.fetch_add(1, Ordering::SeqCst);
                    Box::pin(async { Ok(()) })
                }
            }) {
                Ok(_) => panic!("空任务类型不应创建任务"),
                Err(error) => error,
            };

            assert!(matches!(error, TaskError::EmptyTaskType));
            assert_eq!(closure_calls.load(Ordering::SeqCst), 0);
            assert!(service.list_tasks(&TaskListQuery::default()).is_empty());
        }

        #[tokio::test]
        async fn display_name_falls_back_to_task_type_when_absent_or_empty() {
            let service = TaskService::new();
            let absent = service
                .create_task(create_request(TASK_TYPE), |_, _| Box::pin(async { Ok(()) }))
                .unwrap();
            let empty = service
                .create_task(
                    CreateTaskRequest {
                        display_name: Some(String::new()),
                        ..create_request(TASK_TYPE)
                    },
                    |_, _| Box::pin(async { Ok(()) }),
                )
                .unwrap();

            assert_eq!(absent.display_name(), TASK_TYPE);
            assert_eq!(empty.display_name(), TASK_TYPE);
        }

        #[tokio::test]
        async fn keeps_given_display_name_and_task_type() {
            let service = TaskService::new();
            let task = service
                .create_task(
                    CreateTaskRequest {
                        display_name: Some("自定义名".to_owned()),
                        ..create_request(TASK_TYPE)
                    },
                    |_, _| Box::pin(async { Ok(()) }),
                )
                .unwrap();

            assert_eq!(task.display_name(), "自定义名");
            assert_eq!(task.task_type(), TASK_TYPE);
        }
    }

    mod start {
        use super::*;

        #[tokio::test]
        async fn schedules_future_and_marks_running_when_future_starts() {
            let service = TaskService::new();
            let (started_tx, mut started_rx) = mpsc::unbounded_channel();
            let (release_tx, release_rx) = oneshot::channel();
            let task = service
                .create_task(create_request(TASK_TYPE), move |_, _| {
                    Box::pin(async move {
                        started_tx.send(()).unwrap();
                        release_rx.await.unwrap();
                        Ok(())
                    })
                })
                .unwrap();
            let task_id = task.task_id();

            service.start(&task_id).unwrap();

            assert_eq!(task.status(), TaskStatus::Created);
            started_rx.recv().await.unwrap();
            assert_eq!(task.status(), TaskStatus::Running);

            release_tx.send(()).unwrap();
            let final_view = service.watch(&task_id).await.unwrap();
            assert_eq!(final_view.status(), TaskStatus::Succeeded);
            assert_eq!(task.status(), TaskStatus::Succeeded);
        }

        #[tokio::test]
        async fn exposes_closure_reported_progress_through_object_and_view() {
            let service = TaskService::new();
            let (progress_tx, mut progress_rx) = mpsc::unbounded_channel();
            let (continue_tx, continue_rx) = oneshot::channel();
            let (finish_tx, finish_rx) = oneshot::channel();
            let task = service
                .create_task(create_request(TASK_TYPE), move |shared, _| {
                    Box::pin(async move {
                        shared.lock().unwrap().report_progress(0.4);
                        progress_tx.send(0.4).unwrap();
                        continue_rx.await.unwrap();
                        shared.lock().unwrap().report_progress(0.8);
                        progress_tx.send(0.8).unwrap();
                        finish_rx.await.unwrap();
                        Ok(())
                    })
                })
                .unwrap();
            let view = service.get_task(&task.task_id()).unwrap();
            let task_id = task.task_id();

            service.start(&task_id).unwrap();

            assert_eq!(progress_rx.recv().await.unwrap(), 0.4);
            assert_eq!(task.progress(), 0.4);
            assert_eq!(view.progress(), 0.4);

            continue_tx.send(()).unwrap();

            assert_eq!(progress_rx.recv().await.unwrap(), 0.8);
            assert_eq!(task.progress(), 0.8);
            assert_eq!(view.progress(), 0.8);

            finish_tx.send(()).unwrap();
            let final_view = service.watch(&task_id).await.unwrap();
            assert_eq!(final_view.status(), TaskStatus::Succeeded);
        }
    }

    mod stop {
        use super::*;

        #[tokio::test]
        async fn stops_created_task_without_executing_future() {
            let service = TaskService::new();
            let future_calls = Arc::new(AtomicUsize::new(0));
            let task = service
                .create_task(create_request(TASK_TYPE), {
                    let future_calls = Arc::clone(&future_calls);
                    move |_, _| {
                        Box::pin(async move {
                            future_calls.fetch_add(1, Ordering::SeqCst);
                            Ok(())
                        })
                    }
                })
                .unwrap();
            let task_id = task.task_id();

            service.stop(&task_id).await.unwrap();

            assert_stopped(&task);
            assert_eq!(future_calls.load(Ordering::SeqCst), 0);

            let error = service.start(&task_id).unwrap_err();
            assert!(matches!(
                error,
                TaskError::TaskAlreadyTerminated(ref id) if id == &task_id
            ));
            assert_eq!(future_calls.load(Ordering::SeqCst), 0);

            let final_view = service.watch(&task_id).await.unwrap();
            assert_stopped(&final_view);
        }

        #[tokio::test]
        async fn requests_stop_and_waits_for_running_execution_to_finish() {
            let service = TaskService::new();
            let (started_tx, mut started_rx) = mpsc::unbounded_channel();
            let (release_tx, release_rx) = oneshot::channel();
            let task = service
                .create_task(create_request(TASK_TYPE), move |_, signal| {
                    Box::pin(async move {
                        started_tx.send(()).unwrap();
                        release_rx.await.unwrap();
                        if signal.is_stopped() {
                            return Err(TaskErrorInfo::stopped());
                        }
                        Ok(())
                    })
                })
                .unwrap();
            let task_id = task.task_id();

            service.start(&task_id).unwrap();
            started_rx.recv().await.unwrap();
            assert_eq!(task.status(), TaskStatus::Running);

            // 停止运行中任务只置停止信号并等待执行器结束：执行器结束前 stop 不返回
            let mut stop = Box::pin(service.stop(&task_id));
            tokio::select! {
                biased;
                result = &mut stop => panic!("执行器未结束时 stop 不应返回: {result:?}"),
                _ = tokio::task::yield_now() => {}
            }
            assert_eq!(task.status(), TaskStatus::Running);

            release_tx.send(()).unwrap();
            stop.await.unwrap();
            assert_stopped(&task);

            let final_view = service.watch(&task_id).await.unwrap();
            assert_stopped(&final_view);
        }

        #[tokio::test]
        async fn keeps_execution_result_as_final_state_after_stop() {
            let service = TaskService::new();
            let (started_tx, mut started_rx) = mpsc::unbounded_channel();
            let (release_tx, release_rx) = oneshot::channel();
            let task = service
                .create_task(create_request(TASK_TYPE), move |_, _| {
                    Box::pin(async move {
                        started_tx.send(()).unwrap();
                        release_rx.await.unwrap();
                        Ok(())
                    })
                })
                .unwrap();
            let task_id = task.task_id();

            service.start(&task_id).unwrap();
            started_rx.recv().await.unwrap();

            let mut stop = Box::pin(service.stop(&task_id));
            tokio::select! {
                biased;
                result = &mut stop => panic!("执行器未结束时 stop 不应返回: {result:?}"),
                _ = tokio::task::yield_now() => {}
            }

            release_tx.send(()).unwrap();
            stop.await.unwrap();
            assert_eq!(task.status(), TaskStatus::Succeeded);
            assert_eq!(task.error(), None);
        }
    }

    mod run_task {
        use super::*;

        #[tokio::test]
        async fn converges_success_to_succeeded() {
            let service = TaskService::new();
            let task = service.create_task(create_request(TASK_TYPE), |_, _| Box::pin(async { Ok(()) })).unwrap();
            let task_id = task.task_id();
            let execution = take_execution(&service, &task_id);

            service.clone().run_task(task_id.clone(), execution).await;

            let view = service.get_task(&task_id).unwrap();
            assert_eq!(view.status(), TaskStatus::Succeeded);
            assert_eq!(view.error(), None);
        }

        #[tokio::test]
        async fn converges_failure_and_preserves_reason() {
            let service = TaskService::new();
            let failure = TaskErrorInfo::new(TaskErrorKind::FileRead, "执行闭包返回失败");
            let task = service
                .create_task(create_request(TASK_TYPE), {
                    let failure = failure.clone();
                    move |_, _| Box::pin(async move { Err(failure) })
                })
                .unwrap();
            let task_id = task.task_id();
            let execution = take_execution(&service, &task_id);

            service.clone().run_task(task_id.clone(), execution).await;

            let view = service.get_task(&task_id).unwrap();
            assert_eq!(view.status(), TaskStatus::Failed);
            assert_eq!(view.error(), Some(failure));
        }

        #[tokio::test]
        async fn converges_failure_and_preserves_retry_ineffective_flag() {
            let service = TaskService::new();
            let mut failure = TaskErrorInfo::internal("确定性失败");
            failure.retry_ineffective = true;
            let task = service
                .create_task(create_request(TASK_TYPE), {
                    let failure = failure.clone();
                    move |_, _| Box::pin(async move { Err(failure) })
                })
                .unwrap();
            let task_id = task.task_id();
            let execution = take_execution(&service, &task_id);

            service.clone().run_task(task_id.clone(), execution).await;

            let view = service.get_task(&task_id).unwrap();
            assert_eq!(view.status(), TaskStatus::Failed);
            let error = view.error().expect("失败任务应有错误信息");
            assert_eq!(error.kind, TaskErrorKind::Internal);
            assert_eq!(error.message, "确定性失败");
            assert!(error.retry_ineffective);
        }

        #[tokio::test]
        async fn converges_panic_to_failed_with_fixed_reason() {
            let service = TaskService::new();
            let task = service.create_task(create_request(TASK_TYPE), |_, _| Box::pin(async { panic!("测试任务主动 panic") })).unwrap();
            let task_id = task.task_id();
            let execution = take_execution(&service, &task_id);

            service.clone().run_task(task_id.clone(), execution).await;

            let view = service.get_task(&task_id).unwrap();
            assert_eq!(view.status(), TaskStatus::Failed);
            let error = view.error().expect("panic 后应有错误信息");
            assert_eq!(error.kind, TaskErrorKind::Internal);
            assert_eq!(error.message, "任务执行异常终止");
        }
    }

    mod get_task {
        use super::*;

        #[tokio::test]
        async fn returns_view_and_rejects_unknown_or_empty_ids() {
            let service = TaskService::new();
            let task = service.create_task(create_request(TASK_TYPE), |_, _| Box::pin(async { Ok(()) })).unwrap();

            let view = service.get_task(&task.task_id()).unwrap();
            assert_eq!(view.task_id(), task.task_id());
            assert_eq!(view.task_type(), TASK_TYPE);
            assert_eq!(view.status(), TaskStatus::Created);

            let error = service.get_task("missing-task").unwrap_err();
            assert!(matches!(
                error,
                TaskError::TaskNotFound(ref task_id) if task_id == "missing-task"
            ));

            let error = service.get_task("").unwrap_err();
            assert!(matches!(error, TaskError::EmptyTaskId));
        }
    }

    mod list_tasks {
        use super::*;

        #[tokio::test]
        async fn sorts_tasks_by_task_id() {
            let service = TaskService::new();
            let first = service.create_task(create_request(TASK_TYPE), |_, _| Box::pin(async { Ok(()) })).unwrap();
            let second = service.create_task(create_request(TASK_TYPE), |_, _| Box::pin(async { Ok(()) })).unwrap();
            let third = service.create_task(create_request(TASK_TYPE), |_, _| Box::pin(async { Ok(()) })).unwrap();
            let mut expected = vec![first.task_id(), second.task_id(), third.task_id()];
            expected.sort();

            let tasks = service.list_tasks(&TaskListQuery::default());
            let actual: Vec<String> = tasks.into_iter().map(|task| task.task_id()).collect();

            assert_eq!(actual, expected);
        }

        #[tokio::test]
        async fn filters_task_type_exactly() {
            let service = TaskService::new();
            let exact = service.create_task(create_request(TASK_TYPE), |_, _| Box::pin(async { Ok(()) })).unwrap();
            service.create_task(create_request(&format!("{TASK_TYPE}-extra")), |_, _| Box::pin(async { Ok(()) })).unwrap();
            let query = type_query(Some(TASK_TYPE));

            let tasks = service.list_tasks(&query);

            assert_eq!(tasks.len(), 1);
            assert_eq!(tasks[0].task_id(), exact.task_id());
            assert_eq!(tasks[0].task_type(), TASK_TYPE);
        }

        #[tokio::test]
        async fn unions_multiple_statuses() {
            let service = TaskService::new();
            let succeeded = service.create_task(create_request(TASK_TYPE), |_, _| Box::pin(async { Ok(()) })).unwrap();
            let failed = service.create_task(create_request(TASK_TYPE), |_, _| Box::pin(async { Ok(()) })).unwrap();
            let created = service.create_task(create_request(TASK_TYPE), |_, _| Box::pin(async { Ok(()) })).unwrap();
            service.start(&succeeded.task_id()).unwrap();
            service.watch(&succeeded.task_id()).await.unwrap();
            service.stop(&failed.task_id()).await.unwrap();
            let mut expected = vec![succeeded.task_id(), failed.task_id()];
            expected.sort();
            let query = TaskListQuery {
                task_type: None,
                statuses: vec![TaskStatus::Succeeded, TaskStatus::Failed],
                tags: HashMap::new(),
            };

            let tasks = service.list_tasks(&query);
            let actual: Vec<String> = tasks.into_iter().map(|task| task.task_id()).collect();

            assert_eq!(actual, expected);
            assert!(!actual.contains(&created.task_id()));
        }

        #[tokio::test]
        async fn returns_empty_when_no_task_matches() {
            let service = TaskService::new();
            service.create_task(create_request(TASK_TYPE), |_, _| Box::pin(async { Ok(()) })).unwrap();

            let unknown_type = service.list_tasks(&type_query(Some("unknown-task-type")));
            let unmatched_status = service.list_tasks(&TaskListQuery {
                task_type: None,
                statuses: vec![TaskStatus::Running],
                tags: HashMap::new(),
            });

            assert!(unknown_type.is_empty());
            assert!(unmatched_status.is_empty());
        }
    }

    mod watch {
        use super::*;

        #[tokio::test]
        async fn rejects_unknown_and_empty_ids() {
            let service = TaskService::new();

            let error = service.watch("missing-task").await.unwrap_err();
            assert!(matches!(
                error,
                TaskError::TaskNotFound(ref task_id) if task_id == "missing-task"
            ));

            let error = service.watch("").await.unwrap_err();
            assert!(matches!(error, TaskError::EmptyTaskId));
        }

        #[tokio::test]
        async fn returns_only_after_handler_finishes() {
            let service = TaskService::new();
            let (progress_tx, mut progress_rx) = mpsc::unbounded_channel();
            let (release_tx, release_rx) = oneshot::channel();
            let task = service
                .create_task(create_request(TASK_TYPE), move |shared, _| {
                    Box::pin(async move {
                        shared.lock().unwrap().report_progress(0.6);
                        progress_tx.send(()).unwrap();
                        release_rx.await.unwrap();
                        Ok(())
                    })
                })
                .unwrap();
            let task_id = task.task_id();

            service.start(&task_id).unwrap();
            progress_rx.recv().await.unwrap();
            assert_eq!(task.progress(), 0.6);

            let watcher = {
                let service = service.clone();
                let task_id = task_id.clone();
                tokio::spawn(async move { service.watch(&task_id).await.unwrap() })
            };
            tokio::task::yield_now().await;
            assert!(!watcher.is_finished(), "执行器未结束时等待不应返回");

            release_tx.send(()).unwrap();
            let final_view = watcher.await.unwrap();
            assert_eq!(final_view.status(), TaskStatus::Succeeded);
            assert_eq!(final_view.progress(), 0.6);
        }
    }
}
