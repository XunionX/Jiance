// Copyright 2026 Arayuz
// SPDX-License-Identifier: AGPL-3.0-only

//! 翻译功能点的内置翻译引擎：模型路径解析、推理会话懒加载与翻译管线编排。
//!
//! 能力：
//! - 内置翻译引擎（编码、交叉注意力预计算与逐步解码三段 ONNX 管线）
//! - 模型就绪检查与推理会话懒加载（固定路径、进程内缓存）
//! - 翻译资源加载（分词器自检与解码状态形状推断）

use std::sync::{Arc, Mutex};

use async_trait::async_trait;
use ort::session::Session;
use tokenizers::Tokenizer;

use crate::error::TranslationError;
use crate::services::model_manager::ModelService;
use crate::util::model_usage::{
    ExecutionProvider, InferenceRuntime, ModelUsage, ModelUsageError,
};

use super::decode::{
    state_tensor_shape, translate_texts, DECODER_CONV_STATE_INPUT, DECODER_SSM_STATE_INPUT,
};
use super::service::TranslationEngine;
use super::tokenizer::{
    decode_ids, encode_text, load_tokenizer, token_id, BOS_TOKEN, EOS_TOKEN, TOKENIZER_SELF_CHECK,
};

/// 推理并发上限默认值（任务数）。
pub(super) const DEFAULT_MAX_CONCURRENCY: usize = 2;
/// 单次推理超时默认值（秒）。
pub(super) const DEFAULT_TIMEOUT_SECS: u64 = 30;
/// 翻译模型的模型名（内置清单中的标识）。
const TRANSLATION_MODEL_NAME: &str = "nanosakura";
/// 编码器权重文件名（相对翻译模型子目录）。
const TRANSLATION_ENCODER_FILE: &str = "encoder.onnx";
/// 交叉注意力键值权重文件名。
const TRANSLATION_CROSS_KV_FILE: &str = "cross_kv.onnx";
/// 逐步解码器权重文件名。
const TRANSLATION_DECODER_FILE: &str = "decoder_step.onnx";
/// 分词器文件名。
const TRANSLATION_TOKENIZER_FILE: &str = "tokenizer.json";

/// 内置翻译引擎：本地 Seq2Seq 翻译模型的逐条翻译管线。
///
/// 目标语言由所接入的实现自行决定如何消费，接口不做语言判定。源文本经编码器一次前向得到编码隐状态，
/// 再由交叉注意力会话预计算逐层键值；解码器以起始 token
/// 起逐步取末位 logits 的 argmax 产出译文 token，每步携带上一步的卷积状态与 SSM 状态，遇结束
/// token 或达最大步数停止。模型（三段 ONNX）与分词器从固定路径懒加载并缓存于进程内存。
#[derive(Clone)]
pub(super) struct BuiltinTranslationEngine {
    runtime: Arc<InferenceRuntime>,
    /// 模型管理服务；未装配时为 `None`（引擎不可用）。
    models: Option<ModelService>,
    /// 懒加载的推理会话与分词器缓存（进程内存，重启即失效）。
    loaded: Arc<Mutex<Option<LoadedTranslation>>>,
}

/// 已加载的翻译资源：三段推理会话、分词器，以及解码所需的起始 / 结束 token 与初始状态形状。
pub(super) struct LoadedTranslation {
    pub(super) encoder: Session,
    pub(super) cross_kv: Session,
    pub(super) decoder: Session,
    pub(super) tokenizer: Tokenizer,
    /// 解码初始卷积状态形状（批量维固定为 1）。
    pub(super) conv_state_shape: Vec<usize>,
    /// 解码初始 SSM 状态形状（批量维固定为 1）。
    pub(super) ssm_state_shape: Vec<usize>,
    /// 解码起始 token（bos）。
    pub(super) bos_token_id: i64,
    /// 解码结束 token（eos）；源文本编码前也追加此 token。
    pub(super) eos_token_id: i64,
}

impl BuiltinTranslationEngine {
    /// 装配内置翻译引擎：`models` 为模型管理服务，翻译模型按模型名经它解析固定子目录；
    /// 传入 `None` 表示未装配，`translate` 一律返回不可用（对应降级）。
    pub(super) fn new(runtime: Arc<InferenceRuntime>, models: Option<ModelService>) -> Self {
        Self {
            runtime,
            models,
            loaded: Arc::new(Mutex::new(None)),
        }
    }
}

impl ModelUsage for BuiltinTranslationEngine {
    type Loaded = LoadedTranslation;

    fn models(&self) -> Option<&ModelService> {
        self.models.as_ref()
    }

    fn runtime(&self) -> &Arc<InferenceRuntime> {
        &self.runtime
    }

    fn cache(&self) -> &Arc<Mutex<Option<Self::Loaded>>> {
        &self.loaded
    }

    fn load(&self, provider: &Arc<dyn ExecutionProvider>) -> Result<Self::Loaded, ModelUsageError> {
        let model_dir = self.model_dir(TRANSLATION_MODEL_NAME, "翻译模型")?;
        let encoder_path = model_dir.join(TRANSLATION_ENCODER_FILE);
        let cross_kv_path = model_dir.join(TRANSLATION_CROSS_KV_FILE);
        let decoder_path = model_dir.join(TRANSLATION_DECODER_FILE);
        let tokenizer_path = model_dir.join(TRANSLATION_TOKENIZER_FILE);
        self.ensure_ready(
            "翻译模型",
            &[&encoder_path, &cross_kv_path, &decoder_path, &tokenizer_path],
        )?;

        // 加载翻译资源：从固定路径构建三段 ONNX 会话与分词器，解析起始 / 结束 token 与初始状态形状。
        // 执行提供器注册失败时由 ONNX Runtime 自动回落到 CPU 兜底；模型 / 分词器加载失败、
        // 分词器缺约定 token、状态形状无法推断 → 加载失败。
        let encoder = self.load_session(provider, &encoder_path)?;
        let cross_kv = self.load_session(provider, &cross_kv_path)?;
        let decoder = self.load_session(provider, &decoder_path)?;
        let tokenizer = load_tokenizer(&tokenizer_path)
            .map_err(|e| ModelUsageError::LoadFailed(e.to_string()))?;
        // 自检：分词器可加载并正确往返编解码（词表损坏 / 格式不兼容在此暴露）
        let probe = encode_text(&tokenizer, TOKENIZER_SELF_CHECK)
            .map_err(|e| ModelUsageError::LoadFailed(e.to_string()))?;
        let _ = decode_ids(&tokenizer, &probe)
            .map_err(|e| ModelUsageError::LoadFailed(e.to_string()))?;
        let bos_token_id = token_id(&tokenizer, BOS_TOKEN)
            .map_err(|e| ModelUsageError::LoadFailed(e.to_string()))?;
        let eos_token_id = token_id(&tokenizer, EOS_TOKEN)
            .map_err(|e| ModelUsageError::LoadFailed(e.to_string()))?;
        let conv_state_shape = state_tensor_shape(&decoder, DECODER_CONV_STATE_INPUT)
            .map_err(|e| ModelUsageError::LoadFailed(e.to_string()))?;
        let ssm_state_shape = state_tensor_shape(&decoder, DECODER_SSM_STATE_INPUT)
            .map_err(|e| ModelUsageError::LoadFailed(e.to_string()))?;
        log::info!(
            "翻译模型已加载：词表 {} 项 / 解码状态 conv {:?} / ssm {:?}",
            tokenizer.get_vocab_size(true),
            conv_state_shape,
            ssm_state_shape,
        );
        Ok(LoadedTranslation {
            encoder,
            cross_kv,
            decoder,
            tokenizer,
            conv_state_shape,
            ssm_state_shape,
            bos_token_id,
            eos_token_id,
        })
    }
}

#[async_trait]
impl TranslationEngine for BuiltinTranslationEngine {
    async fn translate(
        &self,
        texts: &[String],
        _target_lang: &str,
    ) -> Result<Vec<String>, TranslationError> {
        // 无可用执行提供器 → 运行时不可用，归入翻译错误
        let provider = self
            .select_provider()
            .map_err(|e| TranslationError::Unavailable(e.to_string()))?;

        // 加载与推理在阻塞线程池执行（模型加载与逐步解码均为 CPU / IO 密集）
        let engine = self.clone();
        let texts = texts.to_vec();
        let translations = tokio::task::spawn_blocking(move || {
            engine
                .with_loaded(&provider, "翻译资源", |loaded| translate_texts(loaded, &texts))
                .map_err(|e| TranslationError::Unavailable(e.to_string()))?
        })
        .await
        .map_err(|e| TranslationError::Unavailable(format!("翻译任务执行失败：{e}")))??;

        Ok(translations)
    }
}
