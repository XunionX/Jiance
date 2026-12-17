// Copyright 2026 Arayuz
// SPDX-License-Identifier: AGPL-3.0-only

//! 模型文件下载：下载瞬态、后台执行、校验落位，以及流式下载与落盘实现。
//!
//! 能力：
//! - 下载瞬态（下载中进度 / 下载失败）与后台执行
//! - 逐文件下载并按清单官方哈希校验，全部通过才落固定路径；失败清理临时文件
//! - 流式下载与中断续传重试、聚合进度上报
//! - 下载临时文件的追加写入与按块流式计算校验值

use std::path::{Path, PathBuf};
use std::sync::Arc;

use sha1::Sha1;
use sha2::{Digest, Sha256};

use crate::error::ModelError;
use crate::models::model_manager::{ChecksumKind, ModelSpec};
use crate::util::http::{content_range_total, get};

use super::service::ModelService;

/// 单文件下载的最大尝试次数（连接中断后续传重试）。
const MAX_DOWNLOAD_ATTEMPTS: usize = 40;

/// 连续无进展（本轮未比上轮多下到任何字节）的最大次数，超过即放弃。
const MAX_STALL_ATTEMPTS: usize = 5;

/// 进程内下载瞬态：仅在下载进行中 / 上次下载失败时存在，其余状态由文件系统判定。
#[derive(Debug, Clone)]
pub(super) enum Transient {
    Downloading { downloaded: u64, total: Option<u64> },
    Failed,
}

impl ModelService {
    /// 执行一次完整下载（含状态流转）：下载到临时文件、校验通过才落固定路径。
    ///
    /// 校验不通过或下载出错时丢弃临时文件、标记下载失败；既有文件不被覆盖。
    pub(super) async fn run_download(&self, name: &str) -> Result<(), ModelError> {
        let spec = self.find(name)?;
        let model_name = spec.name.clone();
        self.set_downloading(&model_name, 0, None);
        let result = self.perform_download(spec).await;
        {
            let mut state = self.state.lock().unwrap();
            match &result {
                Ok(()) => {
                    state.remove(&model_name);
                }
                Err(_) => {
                    state.insert(model_name.clone(), Transient::Failed);
                }
            }
        }
        match &result {
            Ok(()) => log::info!("模型 {model_name} 下载完成并校验通过"),
            Err(err) => log::warn!("模型 {model_name} 下载失败：{err}"),
        }
        result
    }

    pub(super) fn set_downloading(&self, name: &str, downloaded: u64, total: Option<u64>) {
        self.state
            .lock()
            .unwrap()
            .insert(name.to_string(), Transient::Downloading { downloaded, total });
    }

    /// 下载 + 校验 + 落位：逐文件写临时文件 → 按配置官方哈希比对 → 全部通过才改名到固定路径。
    ///
    /// 任一文件下载或校验失败即整体失败：清掉本次临时文件、不覆盖既有文件。
    /// 进度按全模型聚合（已完成文件字节数 + 当前文件已下载字节数 / 全模型总字节数）。
    async fn perform_download(&self, spec: &ModelSpec) -> Result<(), ModelError> {
        let dir = self.dir_path_of(spec);
        tokio::fs::create_dir_all(&dir).await?;

        // 全模型总字节数取自清单声明的官方文件大小（聚合进度用）
        let grand_total: u64 = spec.files.iter().map(|file| file.size).sum();

        let state = Arc::clone(&self.state);
        let mut completed: u64 = 0;
        // 逐文件下载到临时文件并校验；全部通过前不改名（不落固定路径）
        let mut staged: Vec<(PathBuf, PathBuf)> = Vec::with_capacity(spec.files.len());
        for file in &spec.files {
            let final_path = self.file_path_of(spec, &file.file_name);
            let tmp_path = dir.join(format!("{}.part", file.file_name));

            let state_for_progress = Arc::clone(&state);
            let name_for_progress = spec.name.clone();
            let on_progress = move |downloaded: u64, _total: Option<u64>| {
                state_for_progress.lock().unwrap().insert(
                    name_for_progress.clone(),
                    Transient::Downloading {
                        downloaded: completed + downloaded,
                        total: Some(grand_total),
                    },
                );
            };

            let url = spec.file_url(file, &self.manifest.source_base);
            let outcome = match download_file(&self.client, &url, &tmp_path, &on_progress).await {
                Ok(outcome) => outcome,
                Err(err) => {
                    let _ = tokio::fs::remove_file(&tmp_path).await;
                    cleanup_parts(&staged).await;
                    return Err(err);
                }
            };

            let (expected, actual) = match file.checksum_kind {
                ChecksumKind::Sha256 => {
                    (file.checksum.trim().to_lowercase(), outcome.sha256.clone())
                }
                ChecksumKind::GitBlobSha1 => (
                    file.checksum.trim().to_lowercase(),
                    outcome.git_blob_sha1.clone(),
                ),
            };
            if actual != expected {
                let _ = tokio::fs::remove_file(&tmp_path).await;
                cleanup_parts(&staged).await;
                return Err(ModelError::ChecksumMismatch { expected, actual });
            }

            completed += outcome.bytes;
            staged.push((tmp_path, final_path));
        }

        // 全部校验通过：统一改名到固定路径
        for (tmp_path, final_path) in &staged {
            tokio::fs::rename(tmp_path, final_path).await?;
        }
        Ok(())
    }
}

/// 清理已暂存的临时文件（下载整体失败时调用）。
async fn cleanup_parts(staged: &[(PathBuf, PathBuf)]) {
    for (tmp_path, _) in staged {
        let _ = tokio::fs::remove_file(tmp_path).await;
    }
}

/// 一次下载的落盘结果。
#[derive(Debug, Clone)]
pub(super) struct DownloadOutcome {
    /// 落盘字节数。
    pub bytes: u64,
    /// 内容 SHA-256（十六进制小写）。
    pub sha256: String,
    /// 内容的 git blob SHA-1（十六进制小写，`SHA1("blob <长度>\0" + 内容)`）。
    pub git_blob_sha1: String,
}

/// 文件系统下载落盘：写入句柄在整次下载内复用，校验值按块流式读取计算，不整文件进内存。
struct FsDownloadSink {
    path: PathBuf,
    handle: tokio::sync::Mutex<Option<tokio::fs::File>>,
}

impl FsDownloadSink {
    fn new(path: PathBuf) -> Self {
        Self {
            path,
            handle: tokio::sync::Mutex::new(None),
        }
    }

    async fn len(&self) -> Result<u64, ModelError> {
        match tokio::fs::metadata(&self.path).await {
            Ok(meta) => Ok(meta.len()),
            Err(err) if err.kind() == std::io::ErrorKind::NotFound => Ok(0),
            Err(err) => Err(err.into()),
        }
    }

    async fn append(&self, bytes: &[u8]) -> Result<(), ModelError> {
        use tokio::io::AsyncWriteExt;

        let mut handle = self.handle.lock().await;
        let file = match handle.as_mut() {
            Some(file) => file,
            None => handle.insert(
                tokio::fs::OpenOptions::new()
                    .append(true)
                    .create(true)
                    .open(&self.path)
                    .await?,
            ),
        };
        file.write_all(bytes).await?;
        Ok(())
    }

    async fn truncate(&self) -> Result<(), ModelError> {
        let mut handle = self.handle.lock().await;
        *handle = None;
        tokio::fs::File::create(&self.path).await?;
        Ok(())
    }

    async fn digest(&self) -> Result<(u64, String, String), ModelError> {
        use tokio::io::{AsyncReadExt, AsyncWriteExt};

        {
            let mut handle = self.handle.lock().await;
            if let Some(file) = handle.as_mut() {
                file.flush().await?;
            }
            *handle = None;
        }

        let mut file = tokio::fs::File::open(&self.path).await?;
        let len = file.metadata().await?.len();
        let mut sha256 = Sha256::new();
        let mut git_blob_sha1 = Sha1::new();
        git_blob_sha1.update(format!("blob {len}\0").as_bytes());
        let mut buf = vec![0u8; 1024 * 1024];
        let mut total: u64 = 0;
        loop {
            let read = file.read(&mut buf).await?;
            if read == 0 {
                break;
            }
            sha256.update(&buf[..read]);
            git_blob_sha1.update(&buf[..read]);
            total += read as u64;
        }
        Ok((
            total,
            hex::encode(sha256.finalize()),
            hex::encode(git_blob_sha1.finalize()),
        ))
    }
}

/// 下载到 `path`，连接中断时按已写入字节续传重试，直至文件完整；完成后读取落盘内容算校验值。
///
/// 续传依赖来源支持 `Range` 请求：请求带 `Range: bytes=<已写入字节>-`，响应为 `206` 时
/// 追加写入；来源忽略 `Range`（响应 `200` 整文件）时从头重下。文件完整前不改名、由调用方
/// 在全部文件通过校验后统一落位，故中断留下的临时文件可安全用于续传。
pub(super) async fn download_file(
    client: &reqwest::Client,
    url: &str,
    path: &Path,
    on_progress: &(dyn Fn(u64, Option<u64>) + Send + Sync),
) -> Result<DownloadOutcome, ModelError> {
    let sink = FsDownloadSink::new(path.to_path_buf());

    use futures_util::StreamExt;

    let mut attempt: usize = 0;
    let mut stall: usize = 0;
    loop {
        attempt += 1;
        let resume_from = sink.len().await?;

        let resp = get(client, url, (resume_from > 0).then_some(resume_from))
            .await
            .map_err(|e| ModelError::Download(format!("请求模型文件失败：{e}")))?;
        let status = resp.status();
        if !status.is_success() {
            return Err(ModelError::Download(format!("模型文件请求返回 {status}")));
        }

        let content_length = resp.content_length();
        let content_range = resp
            .headers()
            .get(reqwest::header::CONTENT_RANGE)
            .and_then(|value| value.to_str().ok())
            .map(str::to_string);

        // 仅当来源按 Range 返回部分内容时才续写，否则从头覆盖
        let appending = resume_from > 0 && status == reqwest::StatusCode::PARTIAL_CONTENT;
        let total = if appending {
            content_range
                .as_deref()
                .and_then(content_range_total)
                .or_else(|| content_length.map(|len| resume_from + len))
        } else {
            content_length
        };

        if !appending {
            sink.truncate().await?;
        }
        let mut downloaded: u64 = if appending { resume_from } else { 0 };
        let mut stream = resp
            .bytes_stream()
            .map(|chunk| chunk.map(|bytes| bytes.to_vec()).map_err(|e| e.to_string()));
        let mut stream_error: Option<String> = None;
        while let Some(chunk) = stream.next().await {
            match chunk {
                Ok(chunk) => {
                    sink.append(&chunk).await?;
                    downloaded += chunk.len() as u64;
                    on_progress(downloaded, total);
                }
                Err(e) => {
                    stream_error = Some(e);
                    break;
                }
            }
        }

        let complete = stream_error.is_none() && total.is_none_or(|total| downloaded >= total);
        if complete {
            break;
        }

        stall = if downloaded > resume_from { 0 } else { stall + 1 };
        if attempt >= MAX_DOWNLOAD_ATTEMPTS || stall >= MAX_STALL_ATTEMPTS {
            let detail = stream_error.unwrap_or_else(|| "下载未达预期长度".to_string());
            return Err(ModelError::Download(format!(
                "下载流中断：{detail}（已尝试 {attempt} 次）"
            )));
        }
    }

    let (bytes, sha256, git_blob_sha1) = sink.digest().await?;
    Ok(DownloadOutcome {
        bytes,
        sha256,
        git_blob_sha1,
    })
}
