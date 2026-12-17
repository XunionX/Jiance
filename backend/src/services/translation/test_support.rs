// Copyright 2026 Arayuz
// SPDX-License-Identifier: AGPL-3.0-only

//! 翻译功能点的测试共享夹具：翻译服务与合成分词器构造。
//!
//! 能力：
//! - 翻译服务测试对象构造
//! - 内存 JSON 合成分词器构造

use std::sync::Arc;
use std::time::Duration;

use tokenizers::Tokenizer;

use crate::util::model_usage::InferenceExecutor;

use super::service::{TranslationEngine, TranslationService};
use super::tokenizer::parse_tokenizer;

// 共享夹具：内存 JSON 构造的合成分词器。

pub(super) fn service(engine: Arc<dyn TranslationEngine>) -> TranslationService {
    TranslationService::new(
        engine,
        InferenceExecutor::new(2, Duration::from_secs(5)),
    )
}

/// 合成词表分词器的内存 JSON：`[UNK]` / `hello` / `world` 三项，空白预切分。
const TOKENIZER_JSON: &str = r#"{
  "version": "1.0",
  "pre_tokenizer": {"type": "Whitespace"},
  "model": {"type": "WordLevel", "vocab": {"[UNK]": 0, "hello": 1, "world": 2}, "unk_token": "[UNK]"}
}"#;

/// 由合成 JSON 解析出的分词器（不落盘）。
pub(super) fn synthetic_tokenizer() -> Tokenizer {
    parse_tokenizer(TOKENIZER_JSON).expect("合成词表应可解析")
}
