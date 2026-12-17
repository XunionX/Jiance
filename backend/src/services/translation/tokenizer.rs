// Copyright 2026 Arayuz
// SPDX-License-Identifier: AGPL-3.0-only

//! 翻译功能点的分词器：加载、解析与文本 ↔ token id 编解码。
//!
//! 能力：
//! - 分词器加载与解析（固定路径）
//! - 命名特殊 token 的 id 解析
//! - 文本与 token id 往返编解码

use std::path::Path;

use tokenizers::Tokenizer;

use crate::error::TranslationError;

/// 分词器加载自检探针：加载后以此短串往返编解码，确认词表可用。
pub(super) const TOKENIZER_SELF_CHECK: &str = "a";
/// 起始 token 名（解码首步输入）。
pub(super) const BOS_TOKEN: &str = "<bos>";
/// 结束 token 名（解码停止标记；源文本编码前也追加此 token）。
pub(super) const EOS_TOKEN: &str = "<eos>";

/// 加载分词器：读取固定路径的 `tokenizer.json` 后解析；读取或解析失败 → 不可用。
pub(super) fn load_tokenizer(path: &Path) -> Result<Tokenizer, TranslationError> {
    let json = std::fs::read_to_string(path).map_err(|e| {
        TranslationError::Unavailable(format!("翻译分词器读取失败 {}：{e}", path.display()))
    })?;
    parse_tokenizer(&json)
}

/// 解析分词器 JSON（`tokenizer.json` 格式）；解析失败 → 不可用。
pub(super) fn parse_tokenizer(json: &str) -> Result<Tokenizer, TranslationError> {
    json.parse::<Tokenizer>()
        .map_err(|e| TranslationError::Unavailable(format!("翻译分词器解析失败：{e}")))
}

/// 取分词器中命名特殊 token 的 id；缺失 → 不可用（词表与实现约定不符）。
pub(super) fn token_id(tokenizer: &Tokenizer, token: &str) -> Result<i64, TranslationError> {
    tokenizer
        .token_to_id(token)
        .map(i64::from)
        .ok_or_else(|| TranslationError::Unavailable(format!("翻译分词器缺少 token {token}")))
}

/// 文本 → token id：按分词器编码为 token 序列（不附加特殊 token）；编码失败 → 不可用。
pub(super) fn encode_text(tokenizer: &Tokenizer, text: &str) -> Result<Vec<i64>, TranslationError> {
    let encoding = tokenizer
        .encode(text, false)
        .map_err(|e| TranslationError::Unavailable(format!("翻译文本编码失败：{e}")))?;
    Ok(encoding
        .get_ids()
        .iter()
        .map(|&id| i64::from(id))
        .collect())
}

/// token id → 文本：按分词器解码 token 序列（跳过特殊 token）；超出范围的 id 忽略，解码失败 → 不可用。
pub(super) fn decode_ids(tokenizer: &Tokenizer, ids: &[i64]) -> Result<String, TranslationError> {
    let ids: Vec<u32> = ids
        .iter()
        .filter_map(|&id| u32::try_from(id).ok())
        .collect();
    tokenizer
        .decode(&ids, true)
        .map_err(|e| TranslationError::Unavailable(format!("翻译文本解码失败：{e}")))
}

#[cfg(test)]
mod parse_tokenizer {
    use super::*;

    /// 异常：非法 JSON → 不可用（解析失败，不依赖文件）。
    #[test]
    fn parse_tokenizer_unavailable_for_invalid_json() {
        assert!(matches!(
            parse_tokenizer("not a tokenizer json"),
            Err(TranslationError::Unavailable(_))
        ));
    }
}

#[cfg(test)]
mod encode_text {
    use super::*;
    use crate::services::translation::test_support::synthetic_tokenizer;

    /// 正常：按词表把文本编码为 token id。
    #[test]
    fn encode_text_returns_vocab_ids() {
        let tokenizer = synthetic_tokenizer();
        assert_eq!(
            encode_text(&tokenizer, "hello world").expect("应可编码"),
            vec![1, 2],
            "hello / world 应编码为词表 id"
        );
    }
}

#[cfg(test)]
mod decode_ids {
    use super::*;
    use crate::services::translation::test_support::synthetic_tokenizer;

    /// 正常：token id 解码回原文（与编码往返一致）。
    #[test]
    fn decode_ids_restores_text() {
        let tokenizer = synthetic_tokenizer();
        assert_eq!(
            decode_ids(&tokenizer, &[1, 2]).expect("应可解码"),
            "hello world",
            "token id 应解码回原文"
        );
    }
}

#[cfg(test)]
mod token_id {
    use super::*;
    use crate::services::translation::test_support::synthetic_tokenizer;

    /// 异常：分词器缺约定 token → 不可用。
    #[test]
    fn token_id_unavailable_when_missing() {
        let tokenizer = synthetic_tokenizer();
        assert!(matches!(
            token_id(&tokenizer, EOS_TOKEN),
            Err(TranslationError::Unavailable(_))
        ));
    }
}
