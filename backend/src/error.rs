// Copyright 2026 Arayuz
// SPDX-License-Identifier: AGPL-3.0-only

//! 对外接口错误定义：统一错误类型 [`AppError`]，以及自动翻译的识别 / 翻译功能点错误。
//!
//! 能力：
//! - 错误统一映射：数据库、IO、业务逻辑错误 → HTTP 响应
//! - 变体 → 状态码映射：NotFound → 404、BadRequest → 400、Conflict → 409、
//!   Database / Io / Internal → 500、ServiceUnavailable → 503，响应体统一为 `{"error": "<message>"}`
//! - 日志与响应：Database / Io 记录日志并返回泛化消息；Internal 记录日志后原样回传其
//!   消息（消息文本由构造处决定）
//! - 自动翻译错误定义：[`RecognitionError`] / [`TranslationError`]（引擎不可用 / 超时 / 并发超限），
//!   及各自到 [`AppError`] 的降级映射
//! - 模型管理错误定义：[`ModelError`]（未知模型 / 状态冲突 / 下载与校验失败），及其到 [`AppError`] 的映射

use axum::http::StatusCode;
use axum::response::{IntoResponse, Response};
use serde_json::json;

#[derive(Debug, thiserror::Error)]
pub enum AppError {
    #[error("Not found: {0}")]
    NotFound(String),

    #[error("Bad request: {0}")]
    BadRequest(String),

    #[error("Database error: {0}")]
    Database(#[from] sqlx::Error),

    #[error("IO error: {0}")]
    Io(#[from] std::io::Error),

    #[error("Conflict: {0}")]
    Conflict(String),

    #[error("Internal error: {0}")]
    Internal(String),

    #[error("Service unavailable: {0}")]
    ServiceUnavailable(String),
}

impl IntoResponse for AppError {
    fn into_response(self) -> Response {
        let (status, message) = match &self {
            AppError::NotFound(msg) => (StatusCode::NOT_FOUND, msg.clone()),
            AppError::BadRequest(msg) => (StatusCode::BAD_REQUEST, msg.clone()),
            AppError::Database(e) => {
                log::error!("Database error: {:?}", e);
                (StatusCode::INTERNAL_SERVER_ERROR, "Database error".to_string())
            }
            AppError::Io(e) => {
                log::error!("IO error: {:?}", e);
                (StatusCode::INTERNAL_SERVER_ERROR, "IO error".to_string())
            }
            AppError::Conflict(msg) => (StatusCode::CONFLICT, msg.clone()),
            AppError::Internal(msg) => {
                log::error!("Internal error: {}", msg);
                (StatusCode::INTERNAL_SERVER_ERROR, msg.clone())
            }
            AppError::ServiceUnavailable(msg) => {
                log::warn!("Service unavailable: {}", msg);
                (StatusCode::SERVICE_UNAVAILABLE, msg.clone())
            }
        };

        (status, axum::Json(json!({ "error": message }))).into_response()
    }
}

impl AppError {
    /// 卷不可用统一错误（打开/读取/解码/编码失败均返回此消息）
    pub(crate) fn volume_unavailable(id: i64) -> Self {
        AppError::Internal(format!("卷 {} 已标记为不可用，拒绝打开文件", id))
    }

    /// 读 / 解码失败触发的卷不可用错误：消息带触发页号，便于定位是哪一页。
    ///
    /// 落位语义与 [`volume_unavailable`](Self::volume_unavailable) 一致（卷级不可用），
    /// 仅多出触发页号。
    pub(crate) fn volume_unavailable_at(id: i64, page: usize) -> Self {
        AppError::Internal(format!(
            "卷 {} 第 {} 页读取失败，已标记为不可用，拒绝打开文件",
            id, page
        ))
    }
}

/// 识别功能点错误：引擎不可用 / 超时 / 并发超限，统一映射为降级响应。
#[derive(Debug, thiserror::Error)]
pub enum RecognitionError {
    /// 引擎不可用（模型未就绪 / 无可用执行提供器）。
    #[error("{0}")]
    Unavailable(String),
    /// 识别超时。
    #[error("识别超时")]
    Timeout,
    /// 并发超限：执行器拒绝本次请求而非排队。
    #[error("识别任务并发已满，拒绝本次请求")]
    Busy,
}

/// 翻译功能点错误：引擎不可用 / 超时 / 并发超限，统一映射为降级响应。
#[derive(Debug, thiserror::Error)]
pub enum TranslationError {
    /// 引擎不可用（模型未就绪 / 无可用执行提供器）。
    #[error("{0}")]
    Unavailable(String),
    /// 翻译超时。
    #[error("翻译超时")]
    Timeout,
    /// 并发超限：执行器拒绝本次请求而非排队。
    #[error("翻译任务并发已满，拒绝本次请求")]
    Busy,
}

/// 模型管理错误：未知模型 / 状态冲突 / 下载与校验失败。
#[derive(Debug, thiserror::Error)]
pub enum ModelError {
    /// 未知模型名。
    #[error("未知模型：{0}")]
    Unknown(String),
    /// 状态冲突（下载中重复触发 / 下载中删除等）。
    #[error("{0}")]
    Conflict(String),
    /// 下载失败（网络 / 落盘）。
    #[error("模型下载失败：{0}")]
    Download(String),
    /// 下载内容与来源校验值不一致。
    #[error("模型校验不通过：期望 {expected}，实际 {actual}")]
    ChecksumMismatch { expected: String, actual: String },
    /// 本地文件操作失败。
    #[error("模型文件操作失败：{0}")]
    Io(#[from] std::io::Error),
}

impl From<ModelError> for AppError {
    fn from(err: ModelError) -> Self {
        match err {
            ModelError::Unknown(name) => AppError::NotFound(format!("模型 {} 不存在", name)),
            ModelError::Conflict(msg) => AppError::Conflict(msg),
            ModelError::Download(msg) => AppError::Internal(msg),
            ModelError::ChecksumMismatch { expected, actual } => AppError::Internal(format!(
                "模型校验不通过：期望 {}，实际 {}",
                expected, actual
            )),
            ModelError::Io(e) => AppError::Io(e),
        }
    }
}

impl From<RecognitionError> for AppError {
    fn from(err: RecognitionError) -> Self {
        AppError::ServiceUnavailable(err.to_string())
    }
}

impl From<TranslationError> for AppError {
    fn from(err: TranslationError) -> Self {
        AppError::ServiceUnavailable(err.to_string())
    }
}

/// 从 Option 中 unwrap，若为 None 则返回格式化的 NotFound 错误。
/// entity: 实体名（如 "Volume"），用于错误消息。
/// id: 实体的标识符（实现 Display）。
pub fn not_found_or<T, D: std::fmt::Display>(
    opt: Option<T>,
    entity: &str,
    id: D,
) -> Result<T, AppError> {
    opt.ok_or_else(|| AppError::NotFound(format!("{} {} not found", entity, id)))
}