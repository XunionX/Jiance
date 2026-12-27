// Copyright 2026 Arayuz
// SPDX-License-Identifier: AGPL-3.0-only

//! 模型管理服务的对外功能面：列表与状态、下载、模型地址、删除与待删重试。
//!
//! 能力：
//! - 模型列表与状态判定（由该模型的下载任务、待删标记、模型目录文件与删除清除标记共同决定）
//! - 模型下载触发（创建并启动下载任务，进度经任务记录上报；该模型最近一次下载任务失败且任务属性为重试无效时重复触发直接返回该失败，不新建任务且无解除路径）
//! - 模型地址（按模型名给出固定子目录）
//! - 删除模型（存在未结束下载任务时拒绝；删不掉的文件保留，模型进入待删状态；删除成功后清除失败呈现，不解除下载失败拦截）
//! - 待删模型的删除补偿（后台周期重试，进程重启后首轮即继续）
//!
//! 边界：下载的执行与校验落位在下载子模块；本文件创建并启动下载任务、派生模型状态，并维护失败清除标记。

use std::collections::{HashMap, HashSet};
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex};
use std::time::Duration;

use crate::error::ModelError;
use crate::models::model_manager::{Manifest, ModelInfo, ModelSpec, ModelStatus};
use crate::models::task::{CreateTaskRequest, TaskListQuery, TaskStatus};
use crate::services::task::TaskService;

/// 待删标记文件名：模型子目录内出现该文件即表示删除未完成。
const DELETING_MARKER: &str = ".deleting";
/// 待删模型的重试间隔。
const DELETE_RETRY_INTERVAL: Duration = Duration::from_secs(5);
/// 模型下载任务的任务类型。
const MODEL_DOWNLOAD_TASK_TYPE: &str = "model_download";
/// 模型下载任务标识所属模型的标签键。
const MODEL_NAME_TAG: &str = "model_name";

/// 模型管理服务：持有清单、模型目录、HTTP 客户端、任务服务、下载触发串行化锁与失败清除标记。
#[derive(Clone)]
pub struct ModelService {
    models_dir: PathBuf,
    pub(super) client: reqwest::Client,
    pub(super) manifest: Manifest,
    task_service: TaskService,
    /// 串行化「查未结束下载任务 → 创建 → 启动」区间。
    download_guard: Arc<Mutex<()>>,
    /// 删除成功后记入、该模型创建下载任务时移除的模型名集合；用于清除该模型的失败呈现。
    cleared_failures: Arc<Mutex<HashSet<String>>>,
}

impl ModelService {
    pub(super) fn new(models_dir: PathBuf, manifest: Manifest, task_service: TaskService) -> Self {
        Self {
            models_dir,
            client: reqwest::Client::new(),
            manifest,
            task_service,
            download_guard: Arc::new(Mutex::new(())),
            cleared_failures: Arc::new(Mutex::new(HashSet::new())),
        }
    }

    /// 全部内置模型及其当前状态。
    pub fn list(&self) -> Vec<ModelInfo> {
        self.manifest
            .models
            .iter()
            .map(|spec| self.info(spec))
            .collect()
    }

    /// 触发一次后台下载：创建并启动模型下载任务，立即返回（状态为下载中），实际下载与校验在任务中执行。
    ///
    /// 未知模型 → `Unknown`；该模型存在未结束的下载任务 → `Conflict`；该模型最近一次下载任务为
    /// `failed` 且任务属性为重试无效（`retry_ineffective` 为真） → `Download`（返回该次失败内容，不新建任务、不改任何标记；
    /// 该拦截无解除路径，删除模型不解除，进程重启清空任务后恢复）。
    pub fn download(&self, name: &str) -> Result<ModelInfo, ModelError> {
        let spec = self.find(name)?;
        let model_name = spec.name.clone();
        // 串行化「查未结束下载任务 → 创建 → 启动」区间：并发触发不会为同一模型建出两个任务
        let _guard = self
            .download_guard
            .lock()
            .unwrap_or_else(|error| error.into_inner());

        let task_query = TaskListQuery {
            task_type: Some(MODEL_DOWNLOAD_TASK_TYPE.to_owned()),
            statuses: Vec::new(),
            tags: HashMap::from([(MODEL_NAME_TAG.to_owned(), model_name.clone())]),
            retry_ineffective: None,
        };
        let tasks = self.task_service.list_tasks(&task_query);
        if tasks.iter().any(|task| {
            matches!(
                task.status(),
                TaskStatus::Created | TaskStatus::Pending | TaskStatus::Running
            )
        }) {
            return Err(ModelError::Conflict(format!("模型 {model_name} 正在下载中")));
        }
        if let Some(message) = tasks
            .last()
            .filter(|task| task.status() == TaskStatus::Failed && task.retry_ineffective())
            .and_then(|task| task.error())
            .map(|error| error.message)
        {
            return Err(ModelError::Download(message));
        }

        self.cleared_failures
            .lock()
            .unwrap_or_else(|error| error.into_inner())
            .remove(&model_name);

        let total_bytes: u64 = spec.files.iter().map(|file| file.size).sum();
        let service = self.clone();
        let task_name = model_name.clone();
        let view = self
            .task_service
            .create_task(
                CreateTaskRequest {
                    task_type: MODEL_DOWNLOAD_TASK_TYPE.to_owned(),
                    display_name: Some("下载模型".to_owned()),
                    tags: HashMap::from([(MODEL_NAME_TAG.to_owned(), model_name.clone())]),
                    details: Some(serde_json::json!({ "total_bytes": total_bytes })),
                },
                move |task, signal| async move {
                    service.run_download(&task_name, task, signal).await
                },
            )
            .map_err(|err| ModelError::Download(format!("创建模型 {model_name} 的下载任务失败：{err}")))?;
        self.task_service
            .start(&view.task_id())
            .map_err(|err| ModelError::Download(format!("启动模型 {model_name} 的下载任务失败：{err}")))?;

        Ok(self.info(spec))
    }

    /// 模型固定子目录 `<models_dir>/<模型子目录>`；清单无此模型返回 `None`。
    pub fn model_dir(&self, name: &str) -> Option<PathBuf> {
        self.manifest
            .models
            .iter()
            .find(|spec| spec.name == name)
            .map(|spec| self.dir_path_of(spec))
    }

    /// 删除模型：删除固定路径文件；删不掉的文件保留，模型进入待删状态，由后台周期重试删除。
    /// 删除成功后记入失败清除标记（用于状态呈现），不解除重试无效的下载失败拦截。
    ///
    /// 未知模型 → `Unknown`；该模型存在未结束的下载任务 → `Conflict`。
    pub async fn delete(&self, name: &str) -> Result<ModelInfo, ModelError> {
        let spec = self.find(name)?;
        let unfinished_query = TaskListQuery {
            task_type: Some(MODEL_DOWNLOAD_TASK_TYPE.to_owned()),
            statuses: vec![TaskStatus::Created, TaskStatus::Pending, TaskStatus::Running],
            tags: HashMap::from([(MODEL_NAME_TAG.to_owned(), spec.name.clone())]),
            retry_ineffective: None,
        };
        if !self.task_service.list_tasks(&unfinished_query).is_empty() {
            return Err(ModelError::Conflict(format!(
                "模型 {} 正在下载中，无法删除",
                spec.name
            )));
        }
        let dir = self.dir_path_of(spec);
        let marker = dir.join(DELETING_MARKER);
        // 从未下载过的模型没有子目录：先确保目录存在，待删标记才能落盘
        tokio::fs::create_dir_all(&dir).await?;
        tokio::fs::File::create(&marker).await?;
        for file in &spec.files {
            let path = dir.join(&file.file_name);
            if std::fs::metadata(&path).is_ok() {
                tokio::fs::remove_file(&path).await?;
            }
        }
        tokio::fs::remove_file(&marker).await?;
        self.cleared_failures
            .lock()
            .unwrap_or_else(|error| error.into_inner())
            .insert(spec.name.clone());
        log::info!("模型 {} 已删除", spec.name);
        Ok(self.info(spec))
    }

    /// 重试待删模型的删除：对带待删标记的模型重新删文件，文件删净后清标记。
    ///
    /// 出错只记日志、留待下一轮；启动后的首轮重试覆盖重启前遗留的标记。
    async fn retry_pending_deletions(&self) {
        for spec in &self.manifest.models {
            let dir = self.dir_path_of(spec);
            let marker = dir.join(DELETING_MARKER);
            if std::fs::metadata(&marker).is_err() {
                continue;
            }
            let mut removed_all = true;
            for file in &spec.files {
                let path = dir.join(&file.file_name);
                if std::fs::metadata(&path).is_err() {
                    continue;
                }
                if let Err(err) = tokio::fs::remove_file(&path).await {
                    log::warn!("模型 {} 待删文件删除失败，下轮重试：{err}", spec.name);
                    removed_all = false;
                    break;
                }
            }
            if !removed_all {
                continue;
            }
            if let Err(err) = tokio::fs::remove_file(&marker).await {
                log::warn!("模型 {} 待删标记清除失败，下轮重试：{err}", spec.name);
            }
        }
    }

    /// 启动待删模型的后台周期重试：首轮立即执行（覆盖启动前遗留的标记），此后按固定间隔重试。
    pub(super) fn spawn_delete_retry(&self) {
        let service = self.clone();
        tokio::spawn(async move {
            let mut interval = tokio::time::interval(DELETE_RETRY_INTERVAL);
            loop {
                interval.tick().await;
                service.retry_pending_deletions().await;
            }
        });
    }

    /// 按名查模型声明。未知模型 → `Unknown`。
    pub(super) fn find(&self, name: &str) -> Result<&ModelSpec, ModelError> {
        self.manifest
            .models
            .iter()
            .find(|spec| spec.name == name)
            .ok_or_else(|| ModelError::Unknown(name.to_string()))
    }

    /// 模型固定子目录：`<models_dir>/<spec.dir>`。
    pub(super) fn dir_path_of(&self, spec: &ModelSpec) -> PathBuf {
        self.models_dir.join(&spec.dir)
    }

    /// 模型内单个文件的固定路径：`<模型子目录>/<file_name>`。
    pub(super) fn file_path_of(&self, spec: &ModelSpec, file_name: &str) -> PathBuf {
        self.dir_path_of(spec).join(file_name)
    }

    /// 组装单个模型的对外状态：存在未结束下载任务为下载中；带待删标记按未就绪；文件齐备即就绪；
    /// 最近一次下载任务失败且未被删除清除为失败；其余未就绪。
    ///
    /// 就绪判定 = 固定文件集合齐备；大小 = 各文件字节数之和。
    fn info(&self, spec: &ModelSpec) -> ModelInfo {
        let task_query = TaskListQuery {
            task_type: Some(MODEL_DOWNLOAD_TASK_TYPE.to_owned()),
            statuses: Vec::new(),
            tags: HashMap::from([(MODEL_NAME_TAG.to_owned(), spec.name.clone())]),
            retry_ineffective: None,
        };
        let tasks = self.task_service.list_tasks(&task_query);
        let dir = self.dir_path_of(spec);
        let include = |path: &Path| {
            path.file_name().is_some_and(|name| {
                spec.files
                    .iter()
                    .any(|file| name == file.file_name.as_str())
            })
        };
        let total_size = crate::util::fs::directory_size(&dir, Some(&include)).unwrap_or(0);
        let mut all_present = true;
        for file in &spec.files {
            if std::fs::metadata(self.file_path_of(spec, &file.file_name)).is_err() {
                all_present = false;
            }
        }
        let pending_deletion = std::fs::metadata(dir.join(DELETING_MARKER)).is_ok();
        let unfinished = tasks.iter().find(|task| {
            matches!(
                task.status(),
                TaskStatus::Created | TaskStatus::Pending | TaskStatus::Running
            )
        });
        let status = if unfinished.is_some() {
            ModelStatus::Downloading
        } else if pending_deletion {
            ModelStatus::NotReady
        } else if all_present {
            ModelStatus::Ready
        } else if tasks.last().is_some_and(|task| task.status() == TaskStatus::Failed)
            && !self
                .cleared_failures
                .lock()
                .unwrap_or_else(|error| error.into_inner())
                .contains(&spec.name)
        {
            ModelStatus::Failed
        } else {
            ModelStatus::NotReady
        };
        ModelInfo {
            name: spec.name.to_string(),
            purpose: spec.purpose,
            status,
            size_bytes: if status == ModelStatus::Ready {
                Some(total_size)
            } else {
                None
            },
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    use crate::models::model_manager::{ChecksumKind, ModelFile, ModelPurpose};

    const SAMPLE_BASE: &str = "https://example.test";

    mod file_url {
        use super::*;

        /// 正常：下载地址由来源基址、来源仓库与来源修订、仓库内路径拼出。
        #[test]
        fn file_url_built_from_source_base() {
            let file = ModelFile {
                file_name: "model.onnx".to_string(),
                repo_path: "det/model.onnx".to_string(),
                checksum: "00".to_string(),
                checksum_kind: ChecksumKind::Sha256,
                size: 0,
            };
            let spec = ModelSpec {
                name: "sample".to_string(),
                purpose: ModelPurpose::Detection,
                dir: "sample".to_string(),
                repo: "example/model".to_string(),
                revision: "v1".to_string(),
                files: vec![file.clone()],
            };
            assert_eq!(
                spec.file_url(&file, SAMPLE_BASE),
                "https://example.test/example/model/resolve/v1/det/model.onnx"
            );
        }

        /// 正常：子目录文件的下载地址含父目录。
        #[test]
        fn nested_file_url_includes_parent_dir() {
            let file = ModelFile {
                file_name: "a.onnx".to_string(),
                repo_path: "onnx/a.onnx".to_string(),
                checksum: "00".to_string(),
                checksum_kind: ChecksumKind::Sha256,
                size: 0,
            };
            let spec = ModelSpec {
                name: "sample".to_string(),
                purpose: ModelPurpose::Detection,
                dir: "sample".to_string(),
                repo: "example/model".to_string(),
                revision: "v1".to_string(),
                files: vec![file.clone()],
            };
            assert_eq!(
                spec.file_url(&file, SAMPLE_BASE),
                "https://example.test/example/model/resolve/v1/onnx/a.onnx"
            );
        }
    }
}
