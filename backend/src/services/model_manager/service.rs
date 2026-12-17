// Copyright 2026 Arayuz
// SPDX-License-Identifier: AGPL-3.0-only

//! 模型管理服务的对外功能面：列表与状态、下载、模型地址、删除与待删重试。
//!
//! 能力：
//! - 模型列表与状态判定（由下载瞬态、待删标记与模型目录文件共同决定）
//! - 模型下载触发（后台进行，进度经列表查询上报）
//! - 模型地址（按模型名给出固定子目录）
//! - 删除模型（下载中拒绝；删不掉的文件保留，模型进入待删状态）
//! - 待删模型的删除补偿（后台周期重试，进程重启后首轮即继续）
//!
//! 边界：下载的执行与校验落位在下载子模块；本文件触发下载、读取下载瞬态，并在删除成功时清理该瞬态。

use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex};
use std::time::Duration;

use crate::error::ModelError;
use crate::models::model_manager::{Manifest, ModelInfo, ModelSpec, ModelStatus};

use super::download::Transient;

/// 待删标记文件名：模型子目录内出现该文件即表示删除未完成。
const DELETING_MARKER: &str = ".deleting";
/// 待删模型的重试间隔。
const DELETE_RETRY_INTERVAL: Duration = Duration::from_secs(5);

/// 模型管理服务：持有清单、模型目录、HTTP 客户端与下载瞬态。
#[derive(Clone)]
pub struct ModelService {
    models_dir: PathBuf,
    pub(super) client: reqwest::Client,
    pub(super) manifest: Manifest,
    pub(super) state: Arc<Mutex<HashMap<String, Transient>>>,
}

impl ModelService {
    pub(super) fn new(models_dir: PathBuf, manifest: Manifest) -> Self {
        Self {
            models_dir,
            client: reqwest::Client::new(),
            manifest,
            state: Arc::new(Mutex::new(HashMap::new())),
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

    /// 触发一次后台下载：立即返回（状态置为下载中），实际下载与校验在后台进行。
    ///
    /// 未知模型 → `Unknown`；该模型已在下载中 → `Conflict`。
    pub fn download(&self, name: &str) -> Result<ModelInfo, ModelError> {
        let spec = self.find(name)?;
        let model_name = spec.name.clone();
        {
            let mut state = self.state.lock().unwrap();
            if matches!(state.get(&model_name), Some(Transient::Downloading { .. })) {
                return Err(ModelError::Conflict(format!("模型 {model_name} 正在下载中")));
            }
            state.insert(
                model_name.clone(),
                Transient::Downloading {
                    downloaded: 0,
                    total: None,
                },
            );
        }
        let info = self.info(spec);
        let service = self.clone();
        tokio::spawn(async move {
            let _ = service.run_download(&model_name).await;
        });
        Ok(info)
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
    ///
    /// 未知模型 → `Unknown`；该模型正在下载中 → `Conflict`。
    pub async fn delete(&self, name: &str) -> Result<ModelInfo, ModelError> {
        let spec = self.find(name)?;
        {
            let state = self.state.lock().unwrap();
            if matches!(state.get(&spec.name), Some(Transient::Downloading { .. })) {
                return Err(ModelError::Conflict(format!(
                    "模型 {} 正在下载中，无法删除",
                    spec.name
                )));
            }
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
        self.state.lock().unwrap().remove(&spec.name);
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

    /// 组装单个模型的对外状态：下载中优先；带待删标记按未就绪；文件齐备即就绪；文件不齐且上次下载失败按失败；其余未就绪。
    ///
    /// 就绪判定 = 固定文件集合齐备；大小 = 各文件字节数之和。
    fn info(&self, spec: &ModelSpec) -> ModelInfo {
        let transient = self.state.lock().unwrap().get(&spec.name).cloned();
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
        let (status, downloaded_bytes, total_bytes) = match &transient {
            Some(Transient::Downloading { downloaded, total }) => {
                (ModelStatus::Downloading, *downloaded, *total)
            }
            _ if pending_deletion => (ModelStatus::NotReady, 0, None),
            _ => {
                if all_present {
                    (ModelStatus::Ready, 0, None)
                } else if matches!(transient, Some(Transient::Failed)) {
                    (ModelStatus::Failed, 0, None)
                } else {
                    (ModelStatus::NotReady, 0, None)
                }
            }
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
            downloaded_bytes,
            total_bytes,
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    use sha2::{Digest, Sha256};

    use crate::models::model_manager::{ChecksumKind, ModelFile, ModelPurpose};

    /// 测试用模型目录根：只参与路径派生，不落真实文件系统。
    const MODELS_DIR: &str = "/models";

    fn sha256_hex(bytes: &[u8]) -> String {
        let mut hasher = Sha256::new();
        hasher.update(bytes);
        hex::encode(hasher.finalize())
    }

    const SAMPLE_BASE: &str = "https://example.test";
    const SAMPLE_REPO: &str = "example/repo";
    const SAMPLE_REPO_PATH: &str = "sample/model.bin";

    /// 声明一个文件：官方哈希取内容 SHA-256，字节数取内容长度。
    fn sha256_file(file_name: &str, repo_path: &str, body: &[u8]) -> ModelFile {
        ModelFile {
            file_name: file_name.to_string(),
            repo_path: repo_path.to_string(),
            checksum: sha256_hex(body),
            checksum_kind: ChecksumKind::Sha256,
            size: body.len() as u64,
        }
    }

    /// 单模型清单：子目录 `sample`，文件集合由调用方给出。
    fn manifest_with(files: Vec<ModelFile>) -> Manifest {
        Manifest {
            source_base: SAMPLE_BASE.to_string(),
            models: vec![ModelSpec {
                name: "sample".to_string(),
                purpose: ModelPurpose::Detection,
                dir: "sample".to_string(),
                repo: SAMPLE_REPO.to_string(),
                revision: "v1".to_string(),
                files,
            }],
        }
    }

    /// 模型目录根为 MODELS_DIR 的服务。
    fn service(files: Vec<ModelFile>) -> ModelService {
        ModelService::new(PathBuf::from(MODELS_DIR), manifest_with(files))
    }

    mod download {
        use super::*;

        /// 异常：模型已在下载中时重复触发下载 → Conflict。
        #[tokio::test]
        async fn download_conflicts_when_already_downloading() {
            let svc = service(vec![sha256_file("model.bin", SAMPLE_REPO_PATH, b"")]);
            svc.set_downloading("sample", 3, Some(10));

            let err = svc.download("sample").unwrap_err();
            assert!(matches!(err, ModelError::Conflict(_)), "got: {err:?}");
        }
    }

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
