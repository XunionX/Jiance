// Copyright 2026 Arayuz
// SPDX-License-Identifier: AGPL-3.0-only

//! 模型使用的公共基类与推理基建。
//!
//! 能力：
//! - 模型使用基类 `ModelUsage`：取址、就绪校验、会话加载、缓存锁与懒加载的公共默认流程（可覆盖）
//! - 统一错误 `ModelUsageError`
//! - 推理基建：执行提供器接缝、按优先级选择的推理运行时、并发上限与超时约束的任务执行器

mod base;
mod error;
mod inference;

pub use base::ModelUsage;
pub use error::ModelUsageError;
pub use inference::{
    ort_unavailable, ExecutionProvider, ExecutionProviderKind, InferenceExecutor, InferenceRuntime,
    InferenceTaskError, OrtExecutionProvider,
};
