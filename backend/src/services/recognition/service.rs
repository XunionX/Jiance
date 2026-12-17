// Copyright 2026 Arayuz
// SPDX-License-Identifier: AGPL-3.0-only

//! 识别功能点的服务接口：引擎接缝、识别服务与图片内容校验。
//!
//! 能力：
//! - 识别引擎接缝（内置管线与外部实现统一到同一识别接口）
//! - 识别调用（在并发上限内调用引擎，返回单元列表与整页语言标记）
//! - 图片内容校验（空或无法解码 → 参数错误）

use std::sync::Arc;

use async_trait::async_trait;

use crate::error::{AppError, RecognitionError};
use crate::models::recognition::PageRecognition;
use crate::util::model_usage::{InferenceExecutor, InferenceTaskError, ModelUsageError};

/// 识别引擎接缝：把「文字检测 + 组织成单元 + 逐区域文字识别」的内置管线与外部 HTTP 实现统一到同一接口。
#[cfg_attr(test, mockall::automock)]
#[async_trait]
pub(super) trait OcrEngine: Send + Sync {
    /// 识别单页图片：返回组织好的单元列表与整页语言标记。页无文字返回空单元列表。
    async fn recognize(&self, image: &[u8]) -> Result<PageRecognition, RecognitionError>;
}

/// 识别功能点服务：持有引擎与任务执行器。
#[derive(Clone)]
pub struct RecognitionService {
    engine: Arc<dyn OcrEngine>,
    executor: Arc<InferenceExecutor>,
}

impl RecognitionService {
    pub(super) fn new(engine: Arc<dyn OcrEngine>, executor: InferenceExecutor) -> Self {
        Self {
            engine,
            executor: Arc::new(executor),
        }
    }

    /// 识别图片内容：在并发上限内调用引擎，返回单元列表与整页语言标记。
    ///
    /// 引擎不可用 / 超时 / 并发超限 → `RecognitionError`。
    pub async fn recognize(&self, image: &[u8]) -> Result<PageRecognition, RecognitionError> {
        let engine = Arc::clone(&self.engine);
        let image = image.to_vec();
        self.executor
            .run(async move { engine.recognize(&image).await })
            .await
    }

    /// 图片内容校验：空或无法解码的图片字节 → `AppError::BadRequest`。
    pub fn validate_image(&self, bytes: &[u8]) -> Result<(), AppError> {
        if bytes.is_empty() {
            return Err(AppError::BadRequest("识别请求图片为空".to_string()));
        }
        image::ImageReader::new(std::io::Cursor::new(bytes))
            .with_guessed_format()
            .map_err(|_| AppError::BadRequest("识别请求图片无法识别格式".to_string()))?
            .into_dimensions()
            .map_err(|_| AppError::BadRequest("识别请求图片无法解码".to_string()))?;
        Ok(())
    }
}

impl InferenceTaskError for RecognitionError {
    fn busy() -> Self {
        Self::Busy
    }

    fn timeout() -> Self {
        Self::Timeout
    }
}

impl From<ModelUsageError> for RecognitionError {
    fn from(err: ModelUsageError) -> Self {
        Self::Unavailable(err.to_string())
    }
}

#[cfg(test)]
mod recognize {
    use super::*;
    use crate::models::recognition::UnitDirection;
    use crate::services::recognition::test_support::{sample_unit, service};

    /// 正常：识别返回引擎给出的单元与语言标记；无结果缓存，重复请求每次都调用引擎。
    #[tokio::test]
    async fn recognize_returns_units_and_calls_engine_each_time() {
        let mut engine = MockOcrEngine::new();
        engine.expect_recognize().times(2).returning(|_| {
            Ok(PageRecognition {
                language: "ja".to_string(),
                units: vec![sample_unit()],
            })
        });
        let svc = service(Arc::new(engine), 2);

        let first = svc.recognize(b"image").await.unwrap();
        assert_eq!(first.units.len(), 1);
        assert_eq!(first.units[0].text, "こんにちは");
        assert_eq!(first.units[0].direction, UnitDirection::Vertical);
        assert_eq!(first.language, "ja");

        let second = svc.recognize(b"image").await.unwrap();
        assert_eq!(second.units.len(), 1);
    }

    /// 异常：引擎不可用时向上传播不可用错误（上层映射为降级响应）。
    #[tokio::test]
    async fn recognize_propagates_engine_unavailable() {
        let mut engine = MockOcrEngine::new();
        engine.expect_recognize().times(1).returning(|_| {
            Err(RecognitionError::Unavailable("引擎不可用".to_string()))
        });
        let svc = service(Arc::new(engine), 2);

        let err = svc.recognize(b"image").await.unwrap_err();
        assert!(
            matches!(err, RecognitionError::Unavailable(_)),
            "引擎不可用应返回 Unavailable, got: {:?}",
            err
        );
    }
}
