// Copyright 2026 Arayuz
// SPDX-License-Identifier: AGPL-3.0-only

//! 翻译功能点：逐条文本翻译的内置管线，经 `TranslationEngine` 抽象接入；自带推理基建。
//!
//! 能力：
//! - `TranslationEngine` 接缝（内置管线与外部实现统一接入）
//! - 自有的推理运行时：执行提供器（EP）选择与推理任务执行器
//! - 文本批次翻译：在并发上限内调用引擎产出译文列表
//! - 内置翻译管线：三段 ONNX 会话（编码 → 预计算交叉注意力键值 → 逐步解码）与分词器的懒加载（进程内存缓存）
//! - 短输入归一化与解码保护：极短源文本不再产出空译文，碎片输入的连续重复退化经候选重试抑制（与目标语言无关）
//! - 文本 ↔ token id 编解码（分词器加载与往返）
//!
//! 契约：
//! - 输入为原文文本批次与目标语言，输出为等长译文列表；不传源语言（由实现处理），入参不依赖页 / 卷身份
//! - 目标语言原样透传给所接入的实现；接口与语言方向无关，能覆盖哪些语言方向由实现决定
//! - 空文本批次直接返回空译文列表（不调用引擎）
//! - 非空源文本的译文不为空：空结果经候选重试消解，仍为空则以源文本兜底（空 / 纯空白源文本保持空）
//! - 翻译模型从固定路径懒加载并缓存于进程内存；模型 / 分词器缺失、加载失败或无可用执行提供器 → 引擎不可用
//! - 引擎不可用 / 超时 / 并发超限 → `TranslationError`（上层映射为降级响应）
//! - 不落盘、不改数据库（结果不持久化）

mod decode;
mod engine;
mod guard;
mod service;
#[cfg(test)]
mod test_support;
mod tokenizer;

use std::sync::Arc;
use std::time::Duration;

use crate::services::model_manager::ModelService;
use crate::util::model_usage::{
    ExecutionProviderKind, InferenceExecutor, InferenceRuntime, OrtExecutionProvider,
};

use engine::{BuiltinTranslationEngine, DEFAULT_MAX_CONCURRENCY, DEFAULT_TIMEOUT_SECS};

pub use service::TranslationService;

/// 装配翻译服务：构造推理运行时与内置翻译引擎（模型地址经模型管理服务按模型名取得），
/// 并把引擎与推理任务执行器交给服务。
pub fn init(models: &ModelService) -> TranslationService {
    let mut runtime = InferenceRuntime::new();
    runtime.register(Arc::new(OrtExecutionProvider::new(
        ExecutionProviderKind::Cpu,
    )));
    runtime.register(Arc::new(OrtExecutionProvider::new(
        ExecutionProviderKind::Rocm,
    )));
    let runtime = Arc::new(runtime);
    let engine = Arc::new(BuiltinTranslationEngine::new(runtime, Some(models.clone())));
    log::info!("自动翻译：翻译引擎接入翻译模型（nanosakura）");
    TranslationService::new(
        engine,
        InferenceExecutor::new(
            DEFAULT_MAX_CONCURRENCY,
            Duration::from_secs(DEFAULT_TIMEOUT_SECS),
        ),
    )
}
