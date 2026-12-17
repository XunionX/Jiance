// Copyright 2026 Arayuz
// SPDX-License-Identifier: AGPL-3.0-only

//! 模型使用的统一错误。
//!
//! 能力：
//! - 模型使用公共流程的统一错误表示（未装配 / 未就绪 / 锁失效 / 执行提供器不可用 / 加载失败）

use std::fmt;
use std::path::PathBuf;

/// 模型使用统一错误：公共流程失败的原因。
#[derive(Debug)]
pub enum ModelUsageError {
    /// 模型未装配（模型管理服务未注入或清单无此模型）。
    NotConfigured(String),
    /// 模型文件未就绪。
    NotReady { label: String, path: PathBuf },
    /// 会话缓存锁失效。
    LockFailed(String),
    /// 无可用执行提供器或执行提供器未接入。
    ProviderUnavailable(String),
    /// 推理运行时 / 模型资源加载失败。
    LoadFailed(String),
}

impl fmt::Display for ModelUsageError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::NotConfigured(label) => write!(f, "{label}未装配"),
            Self::NotReady { label, path } => write!(f, "{label}未就绪：{}", path.display()),
            Self::LockFailed(label) => write!(f, "{label}锁失效"),
            Self::ProviderUnavailable(msg) => write!(f, "{msg}"),
            Self::LoadFailed(msg) => write!(f, "{msg}"),
        }
    }
}

impl std::error::Error for ModelUsageError {}
