// Copyright 2026 Arayuz
// SPDX-License-Identifier: AGPL-3.0-only

//! 翻译功能的请求结构定义。
//!
//! 能力：翻译请求体（原文文本批次与目标语言）。

use serde::Deserialize;

/// 翻译请求体：原文文本批次与目标语言。入参即文本，不依赖页 / 卷身份；不传源语言（由实现处理）。
#[derive(Debug, Deserialize)]
pub struct TranslationRequest {
    /// 原文文本批次。
    pub texts: Vec<String>,
    /// 目标语言（如 `"zh"`）。
    pub target_lang: String,
}
