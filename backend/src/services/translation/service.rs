// Copyright 2026 Arayuz
// SPDX-License-Identifier: AGPL-3.0-only

//! 翻译功能点的服务接口：翻译引擎接缝与翻译服务。
//!
//! 能力：
//! - 翻译引擎接缝（内置管线与外部实现统一到同一翻译接口）
//! - 文本批次翻译（空批次直接返回空列表，非空在并发上限内调用引擎）

use std::sync::Arc;

use async_trait::async_trait;

use crate::error::TranslationError;
use crate::util::model_usage::{InferenceExecutor, InferenceTaskError, ModelUsageError};

/// 翻译引擎接缝：把内置翻译管线与外部 HTTP 实现统一到同一接口。
///
/// 接口只收目标语言，源语言由实现自行处理——接口不绑死语言方向。
#[cfg_attr(test, mockall::automock)]
#[async_trait]
pub(super) trait TranslationEngine: Send + Sync {
    /// 逐条翻译一批原文文本。返回与 `texts` 等长的译文列表（空批次返回空列表）。
    ///
    /// `target_lang` 为期望译文语言；源语言不在入参中、由实现自行处理。
    async fn translate(
        &self,
        texts: &[String],
        target_lang: &str,
    ) -> Result<Vec<String>, TranslationError>;
}

/// 翻译功能点服务：持有引擎与任务执行器。
#[derive(Clone)]
pub struct TranslationService {
    engine: Arc<dyn TranslationEngine>,
    executor: Arc<InferenceExecutor>,
}

impl TranslationService {
    pub(super) fn new(engine: Arc<dyn TranslationEngine>, executor: InferenceExecutor) -> Self {
        Self {
            engine,
            executor: Arc::new(executor),
        }
    }

    /// 翻译一批原文文本：空批次直接返回空列表；否则在并发上限内调用引擎。
    ///
    /// 引擎不可用 / 超时 / 并发超限 → `TranslationError`。
    pub async fn translate_batch(
        &self,
        texts: &[String],
        target_lang: &str,
    ) -> Result<Vec<String>, TranslationError> {
        if texts.is_empty() {
            return Ok(Vec::new());
        }

        let engine = Arc::clone(&self.engine);
        let texts = texts.to_vec();
        let target_lang = target_lang.to_string();
        self.executor
            .run(async move { engine.translate(&texts, &target_lang).await })
            .await
    }
}

impl InferenceTaskError for TranslationError {
    fn busy() -> Self {
        Self::Busy
    }

    fn timeout() -> Self {
        Self::Timeout
    }
}

impl From<ModelUsageError> for TranslationError {
    fn from(err: ModelUsageError) -> Self {
        Self::Unavailable(err.to_string())
    }
}

#[cfg(test)]
mod translate_batch {
    use super::*;
    use crate::services::translation::test_support::service;

    /// 正常：翻译返回引擎给出的译文，且调用一次引擎。
    #[tokio::test]
    async fn translate_returns_engine_output() {
        let mut engine = MockTranslationEngine::new();
        engine
            .expect_translate()
            .times(1)
            .returning(|_, _| Ok(vec!["你好".to_string()]));
        let svc = service(Arc::new(engine));

        let out = svc
            .translate_batch(&["こんにちは".to_string()], "zh")
            .await
            .unwrap();
        assert_eq!(out, vec!["你好".to_string()]);
    }

    /// 正常（边界）：空文本批次直接返回空列表且不调用引擎。
    #[tokio::test]
    async fn translate_empty_batch_returns_empty_without_engine() {
        let mut engine = MockTranslationEngine::new();
        engine.expect_translate().times(0);
        let svc = service(Arc::new(engine));

        let out = svc.translate_batch(&[], "zh").await.unwrap();
        assert!(out.is_empty(), "空批次应返回空译文列表");
    }

    /// 异常：引擎不可用时向上传播不可用错误（上层映射为降级响应）。
    #[tokio::test]
    async fn translate_propagates_engine_unavailable() {
        let mut engine = MockTranslationEngine::new();
        engine
            .expect_translate()
            .times(1)
            .returning(|_, _| Err(TranslationError::Unavailable("引擎不可用".to_string())));
        let svc = service(Arc::new(engine));

        let err = svc
            .translate_batch(&["こんにちは".to_string()], "zh")
            .await
            .unwrap_err();
        assert!(
            matches!(err, TranslationError::Unavailable(_)),
            "引擎不可用应返回 Unavailable, got: {:?}",
            err
        );
    }
}
