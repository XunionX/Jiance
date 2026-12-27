// Copyright 2026 Arayuz
// SPDX-License-Identifier: AGPL-3.0-only

//! 模型文件下载：任务内下载执行、校验落位，以及流式下载与落盘实现。
//!
//! 能力：
//! - 任务内下载执行：写任务进度、在每个文件开始前按停止信号停止并清理临时文件
//! - 失败标注（确定性失败 / 可重试失败）：按失败产生点判定，随返回的 `TaskErrorInfo` 标注重试是否无效
//! - 逐文件下载并按清单官方哈希校验，全部通过才落固定路径；失败清理临时文件
//! - 流式下载与中断续传重试、聚合进度上报
//! - 下载临时文件的追加写入与按块流式计算校验值

use std::path::{Path, PathBuf};
use std::sync::Arc;

use sha1::Sha1;
use sha2::{Digest, Sha256};

use crate::error::ModelError;
use crate::models::model_manager::ChecksumKind;
use crate::models::task::{SharedTask, StopSignal, TaskErrorInfo, TaskErrorKind};
use crate::util::http::{content_range_total, get};

use super::service::ModelService;

/// 单文件下载的最大尝试次数（连接中断后续传重试）。
const MAX_DOWNLOAD_ATTEMPTS: usize = 40;

/// 连续无进展（本轮未比上轮多下到任何字节）的最大次数，超过即放弃。
const MAX_STALL_ATTEMPTS: usize = 5;

/// 构造内部错误信息并标注重试是否无效。
fn download_error(message: impl Into<String>, retry_ineffective: bool) -> TaskErrorInfo {
    let mut error = TaskErrorInfo::new(TaskErrorKind::Internal, message);
    error.retry_ineffective = retry_ineffective;
    error
}

impl ModelService {
    /// 在任务内执行一次完整下载：逐文件下载到临时文件、按清单官方哈希校验通过才落固定路径。
    ///
    /// 进度按（已完成文件字节 + 当前文件已收字节）/ 清单总字节写入任务进度，成功结束时置 1.0；
    /// 每个文件开始前检查停止信号，置位即清掉本次已暂存临时文件并返回停止错误。校验不通过、
    /// 下载出错或收到停止信号时丢弃本次临时文件并以错误结束任务；既有文件不被覆盖。
    /// 返回的错误按失败产生点标注重试是否无效：校验不通过、下载源 4xx 与本地文件操作失败标
    /// `retry_ineffective = true`；网络请求失败、流中断耗尽与下载源 5xx 及其它非 4xx 非 2xx 状态
    /// 标 `false`；停止为 `stopped` 且标 `false`。
    pub(super) async fn run_download(
        &self,
        name: &str,
        shared: SharedTask,
        signal: StopSignal,
    ) -> Result<(), TaskErrorInfo> {
        let spec = self
            .find(name)
            .map_err(|err| TaskErrorInfo::internal(err.to_string()))?;
        let model_name = spec.name.clone();

        let result: Result<(), TaskErrorInfo> = async {
            let dir = self.dir_path_of(spec);
            tokio::fs::create_dir_all(&dir)
                .await
                .map_err(|err| download_error(ModelError::from(err).to_string(), true))?;

            // 全模型总字节数取自清单声明的官方文件大小（聚合进度用）
            let grand_total: u64 = spec.files.iter().map(|file| file.size).sum();

            let mut completed: u64 = 0;
            // 逐文件下载到临时文件并校验；全部通过前不改名（不落固定路径）
            let mut staged: Vec<(PathBuf, PathBuf)> = Vec::with_capacity(spec.files.len());
            for file in &spec.files {
                if signal.is_stopped() {
                    cleanup_parts(&staged).await;
                    return Err(TaskErrorInfo::stopped());
                }
                let final_path = self.file_path_of(spec, &file.file_name);
                let tmp_path = dir.join(format!("{}.part", file.file_name));

                let shared_for_progress = Arc::clone(&shared);
                let completed_bytes = completed;
                let on_progress = move |downloaded: u64, _total: Option<u64>| {
                    if grand_total == 0 {
                        return;
                    }
                    shared_for_progress
                        .lock()
                        .unwrap_or_else(|error| error.into_inner())
                        .report_progress((completed_bytes + downloaded) as f64 / grand_total as f64);
                };

                let url = spec.file_url(file, &self.manifest.source_base);
                let outcome = match download_file(&self.client, &url, &tmp_path, &on_progress).await {
                    Ok(outcome) => outcome,
                    Err(error) => {
                        let _ = tokio::fs::remove_file(&tmp_path).await;
                        cleanup_parts(&staged).await;
                        return Err(error);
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
                    return Err(download_error(
                        ModelError::ChecksumMismatch { expected, actual }.to_string(),
                        true,
                    ));
                }

                completed += outcome.bytes;
                staged.push((tmp_path, final_path));
            }

            // 全部校验通过：统一改名到固定路径
            for (tmp_path, final_path) in &staged {
                tokio::fs::rename(tmp_path, final_path)
                    .await
                    .map_err(|err| download_error(ModelError::from(err).to_string(), true))?;
            }
            Ok(())
        }
        .await;

        match result {
            Ok(()) => {
                shared
                    .lock()
                    .unwrap_or_else(|error| error.into_inner())
                    .report_progress(1.0);
                log::info!("模型 {model_name} 下载完成并校验通过");
                Ok(())
            }
            Err(error) => {
                log::warn!("模型 {model_name} 下载失败：{}", error.message);
                Err(error)
            }
        }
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
/// 返回的错误按失败产生点标注重试是否无效：本地文件操作失败与下载源 4xx 标为真；网络请求
/// 失败、流中断耗尽与下载源 5xx 及其它非 4xx 非 2xx 状态标为假。
async fn download_file(
    client: &reqwest::Client,
    url: &str,
    path: &Path,
    on_progress: &(dyn Fn(u64, Option<u64>) + Send + Sync),
) -> Result<DownloadOutcome, TaskErrorInfo> {
    let sink = FsDownloadSink::new(path.to_path_buf());

    use futures_util::StreamExt;

    let mut attempt: usize = 0;
    let mut stall: usize = 0;
    loop {
        attempt += 1;
        let resume_from = sink
            .len()
            .await
            .map_err(|err| download_error(err.to_string(), true))?;

        let resp = get(client, url, (resume_from > 0).then_some(resume_from))
            .await
            .map_err(|e| {
                download_error(
                    ModelError::Download(format!("请求模型文件失败：{e}")).to_string(),
                    false,
                )
            })?;
        let status = resp.status();
        if !status.is_success() {
            return Err(download_error(
                ModelError::Download(format!("模型文件请求返回 {status}")).to_string(),
                status.is_client_error(),
            ));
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
            sink.truncate()
                .await
                .map_err(|err| download_error(err.to_string(), true))?;
        }
        let mut downloaded: u64 = if appending { resume_from } else { 0 };
        let mut stream = resp
            .bytes_stream()
            .map(|chunk| chunk.map(|bytes| bytes.to_vec()).map_err(|e| e.to_string()));
        let mut stream_error: Option<String> = None;
        while let Some(chunk) = stream.next().await {
            match chunk {
                Ok(chunk) => {
                    sink.append(&chunk)
                        .await
                        .map_err(|err| download_error(err.to_string(), true))?;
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
            return Err(download_error(
                ModelError::Download(format!(
                    "下载流中断：{detail}（已尝试 {attempt} 次）"
                ))
                .to_string(),
                false,
            ));
        }
    }

    let (bytes, sha256, git_blob_sha1) = sink
        .digest()
        .await
        .map_err(|err| download_error(err.to_string(), true))?;
    Ok(DownloadOutcome {
        bytes,
        sha256,
        git_blob_sha1,
    })
}
