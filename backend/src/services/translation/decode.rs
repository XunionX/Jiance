// Copyright 2026 Arayuz
// SPDX-License-Identifier: AGPL-3.0-only

//! 翻译功能点的内置解码管线：三段推理调用、候选尝试与兜底收尾。
//!
//! 能力：
//! - 命名张量数据安全提取与解码状态形状 / 初始状态构造
//! - 单条文本解码（编码 → 预计算交叉注意力键值 → 逐步解码）
//! - 候选序列尝试、短输入尾部归一化与兜底收尾

use ort::session::{Session, SessionOutputs};
use ort::value::{DynValue, Tensor, TensorRef, ValueType};

use crate::error::TranslationError;
use crate::util::model_usage::ort_unavailable;

use super::engine::LoadedTranslation;
use super::guard::degenerate_translation;
use super::tokenizer::{decode_ids, encode_text};

/// 编码器输入张量名（源文本 token id）。
const ENCODER_INPUT_IDS: &str = "input_ids";
/// 编码器输入张量名（源文本注意力掩码）。
const ENCODER_ATTENTION_MASK: &str = "attention_mask";
/// 编码器输出张量名（编码隐状态，float `[batch, src_len, 768]`）。
const ENCODER_HIDDEN_OUTPUT: &str = "encoder_hidden_states";
/// 交叉注意力键值会话的输入张量名（编码隐状态）。
const CROSS_KV_ENCODER_INPUT: &str = "encoder_hidden_states";
/// 交叉注意力键值会话的输出张量名（逐层键，float `[dec_layers, batch, num_heads, src_len, head_dim]`）。
const CROSS_KV_KEY_OUTPUT: &str = "all_k_enc";
/// 交叉注意力键值会话的输出张量名（逐层值，float `[dec_layers, batch, num_heads, src_len, head_dim]`）。
const CROSS_KV_VALUE_OUTPUT: &str = "all_v_enc";
/// 解码器输入张量名（本步解码 token）。
const DECODER_TOKEN_INPUT: &str = "dec_token_id";
/// 解码器输入张量名（交叉注意力掩码）。
const DECODER_MASK_INPUT: &str = "cross_mask";
/// 解码器输入张量名（交叉注意力逐层键）。
const DECODER_KEY_INPUT: &str = "all_k_enc";
/// 解码器输入张量名（交叉注意力逐层值）。
const DECODER_VALUE_INPUT: &str = "all_v_enc";
/// 解码器输入张量名（卷积状态）。
pub(super) const DECODER_CONV_STATE_INPUT: &str = "all_conv_states";
/// 解码器输入张量名（SSM 状态）。
pub(super) const DECODER_SSM_STATE_INPUT: &str = "all_ssm_states";
/// 解码器输出张量名（本步词表 logits，float `[1, 1, 65536]`）。
const DECODER_LOGITS_OUTPUT: &str = "logits";
/// 解码器输出张量名（更新后的卷积状态，float `[dec_layers, batch, conv_kernel-1, conv_dim]`）。
const DECODER_CONV_STATE_OUTPUT: &str = "new_conv_states";
/// 解码器输出张量名（更新后的 SSM 状态，float `[dec_layers, batch, n_ssm_heads, d_state, ssm_head_dim]`）。
const DECODER_SSM_STATE_OUTPUT: &str = "new_ssm_states";
/// 生成的译文最大 token 数（防止不产出结束 token 时无限生成）。
const MAX_NEW_TOKENS: usize = 256;
/// 短输入阈值：源序列内容 token 数不超过此值时按短输入处理（尾部补分隔符 + 起始 token 改用结束 token）。
///
/// 取值依据：实测中全部空译文样例（如 `買取価格` / `は`）与回声退化样例（如 `再設定!`）的源 token 数均 ≤ 3，
/// 而完整句均 ≥ 5，阈值取两者之间的空档；长句因此保持原有解码路径不变。
const SHORT_SOURCE_TOKENS: usize = 3;

/// 从会话输出中安全取出命名张量的形状与 f32 数据。
///
/// 张量缺失或类型不符（非 f32 张量）→ 不可用（降级错误），不 panic。
fn take_output_f32(
    outputs: &mut SessionOutputs<'_>,
    name: &str,
) -> Result<(Vec<i64>, Vec<f32>), TranslationError> {
    let value = outputs
        .remove(name)
        .ok_or_else(|| TranslationError::Unavailable(format!("翻译模型缺少输出张量 {name}")))?;
    let (shape, data) = value.try_extract_tensor::<f32>().map_err(|_| {
        TranslationError::Unavailable(format!("翻译模型输出张量 {name} 非 f32 张量"))
    })?;
    Ok((shape.iter().copied().collect(), data.to_vec()))
}

/// 逐条翻译：每条走「编码 → 预计算交叉注意力键值 → 逐步解码」，返回与入参等长的列表。
pub(super) fn translate_texts(
    loaded: &mut LoadedTranslation,
    texts: &[String],
) -> Result<Vec<String>, TranslationError> {
    let mut translations = Vec::with_capacity(texts.len());
    for text in texts {
        translations.push(translate_one(loaded, text)?);
    }
    Ok(translations)
}

/// 翻译单条文本（带短输入保护）：按候选序列逐条尝试，取首个可接受译文；不可接受时按兜底口径收尾。
///
/// 短输入（源 token 数不超过 `SHORT_SOURCE_TOKENS`）额外核验退化形态并继续尝试后续候选；
/// 长输入只取首个非空译文，保证完整句行为不变。
fn translate_one(loaded: &mut LoadedTranslation, text: &str) -> Result<String, TranslationError> {
    let short = encode_text(&loaded.tokenizer, text)?.len() <= SHORT_SOURCE_TOKENS;
    try_candidates(text, short, |source, start_with_eos| {
        decode_candidate(loaded, source, start_with_eos)
    })
}

/// 逐条翻译的候选尝试与兜底：按候选顺序尝试，取首个「非空且不退化」的译文。
///
/// 收尾口径（都不满足时）：优先取首个非空译文（退化仍好过空），全部为空则以源文本兜底——
/// 非空源文本不向上层返回空译文（以源文本原样呈现，供调用方按原文兜底显示）；
/// 空 / 纯空白源文本无字可译，不进入解码、直接返回空。候选解码错误（不可用）不在本层吞掉，直接向上传播。
fn try_candidates<F>(text: &str, short: bool, mut decode: F) -> Result<String, TranslationError>
where
    F: FnMut(&str, bool) -> Result<String, TranslationError>,
{
    if text.trim().is_empty() {
        return Ok(String::new());
    }
    let mut first_non_empty: Option<String> = None;
    for (source, start_with_eos) in candidates(text) {
        let translated = decode(source.as_str(), start_with_eos)?;
        if translated.trim().is_empty() {
            continue;
        }
        if !short || !degenerate_translation(text, &translated) {
            return Ok(translated);
        }
        first_non_empty.get_or_insert(translated);
    }
    Ok(first_non_empty.unwrap_or_else(|| text.trim().to_string()))
}

/// 逐条翻译的候选序列（按优先级）：
/// - 原有路径（源文本原样、起始 token）：保证既有正常输出不变；
/// - 尾部补分隔符：单 token 源序列的空译文由此消除；
/// - 起始结束 token：碎片输入的回声重复由此抑制。
fn candidates(text: &str) -> Vec<(String, bool)> {
    vec![
        (text.to_string(), false),
        (normalized_source(text), false),
        (text.to_string(), true),
    ]
}

/// 尾部补分隔符：源序列退化为「单 token + 结束 token」时，解码首步的 argmax 直接落在结束 token 上
/// 产出空译文；补一个尾部分隔符后源序列不再退化。已以空白结尾的文本原样返回。
fn normalized_source(text: &str) -> String {
    if text.ends_with(char::is_whitespace) {
        text.to_string()
    } else {
        format!("{text} ")
    }
}

/// 翻译单个候选：源文本追加结束 token 后编码，经三段会话生成译文 token，再解码为文本。
///
/// `start_with_eos` 为真时解码以结束 token 起步（碎片输入的起始处理），否则以起始 token 起步。
///
/// 三段张量契约（与模型签名逐字一致）：
/// - 编码器：输入 `input_ids` / `attention_mask`（int64 `[1, src_len]`）→ 输出 `encoder_hidden_states`（f32 `[1, src_len, d_model]`）；
/// - 交叉注意力键值：输入 `encoder_hidden_states` → 输出 `all_k_enc` / `all_v_enc`（f32 `[dec_layers, batch, num_heads, src_len, head_dim]`）；
/// - 解码器：输入 `dec_token_id`（int64 `[1, 1]`）、`cross_mask`（bool `[1, 1, 1, src_len]`）、`all_k_enc` / `all_v_enc`、
///   `all_conv_states` / `all_ssm_states`（f32 状态）→ 输出 `logits`（f32 `[1, 1, vocab]`）、`new_conv_states` / `new_ssm_states`。
///
/// 任一命名张量缺失或类型不符 → 不可用（降级错误），不 panic。
fn decode_candidate(
    loaded: &mut LoadedTranslation,
    text: &str,
    start_with_eos: bool,
) -> Result<String, TranslationError> {
    let mut source_ids = encode_text(&loaded.tokenizer, text)?;
    // 官方用法：源文本末尾追加结束 token 后再编码
    source_ids.push(loaded.eos_token_id);
    let sequence = source_ids.len();

    // 编码：整段源文本一次前向，得到编码隐状态
    let input_ids = Tensor::from_array(([1usize, sequence], source_ids.into_boxed_slice()))
        .map_err(ort_unavailable)?;
    let attention_mask = Tensor::from_array((
        [1usize, sequence],
        vec![1i64; sequence].into_boxed_slice(),
    ))
    .map_err(ort_unavailable)?;
    let mut encoder_outputs = loaded
        .encoder
        .run(ort::inputs![
            ENCODER_INPUT_IDS => input_ids,
            ENCODER_ATTENTION_MASK => attention_mask,
        ])
        .map_err(ort_unavailable)?;
    let (encoder_shape, encoder_hidden) =
        take_output_f32(&mut encoder_outputs, ENCODER_HIDDEN_OUTPUT)?;
    let encoder_dims = shape_usizes(&encoder_shape);

    // 预计算交叉注意力键值：对整段编码隐状态只算一次，解码各步复用
    let encoder_hidden_tensor =
        TensorRef::from_array_view((encoder_dims, encoder_hidden.as_slice())).map_err(ort_unavailable)?;
    let mut cross_outputs = loaded
        .cross_kv
        .run(ort::inputs![CROSS_KV_ENCODER_INPUT => encoder_hidden_tensor])
        .map_err(ort_unavailable)?;
    let (key_shape, all_k) = take_output_f32(&mut cross_outputs, CROSS_KV_KEY_OUTPUT)?;
    let all_k_dims = shape_usizes(&key_shape);
    let (value_shape, all_v) = take_output_f32(&mut cross_outputs, CROSS_KV_VALUE_OUTPUT)?;
    let all_v_dims = shape_usizes(&value_shape);

    // 逐步解码：从起始 token（起始处理时为结束 token）起贪心取下一个 token，遇结束 token 或达最大步数停止
    let mask: Vec<bool> = vec![true; sequence];
    let mut conv_state = zero_state(&loaded.conv_state_shape)?;
    let mut ssm_state = zero_state(&loaded.ssm_state_shape)?;
    let mut token = if start_with_eos {
        loaded.eos_token_id
    } else {
        loaded.bos_token_id
    };
    let mut generated: Vec<i64> = Vec::new();
    for _ in 0..MAX_NEW_TOKENS {
        let dec_token = Tensor::from_array(([1usize, 1usize], vec![token].into_boxed_slice()))
            .map_err(ort_unavailable)?;
        let cross_mask =
            TensorRef::from_array_view(([1usize, 1usize, 1usize, sequence], mask.as_slice()))
                .map_err(ort_unavailable)?;
        let key = TensorRef::from_array_view((all_k_dims.clone(), all_k.as_slice()))
            .map_err(ort_unavailable)?;
        let value = TensorRef::from_array_view((all_v_dims.clone(), all_v.as_slice()))
            .map_err(ort_unavailable)?;
        let mut outputs = loaded
            .decoder
            .run(ort::inputs![
                DECODER_TOKEN_INPUT => dec_token,
                DECODER_MASK_INPUT => cross_mask,
                DECODER_KEY_INPUT => key,
                DECODER_VALUE_INPUT => value,
                DECODER_CONV_STATE_INPUT => conv_state,
                DECODER_SSM_STATE_INPUT => ssm_state,
            ])
            .map_err(ort_unavailable)?;
        let (logits_shape, logits) = take_output_f32(&mut outputs, DECODER_LOGITS_OUTPUT)?;
        let next = argmax_last(&logits_shape, &logits)?;
        // 状态输出 move 回下一步输入，不做逐层拷贝
        conv_state = outputs
            .remove(DECODER_CONV_STATE_OUTPUT)
            .ok_or_else(|| TranslationError::Unavailable("翻译解码缺少卷积状态输出".to_string()))?;
        ssm_state = outputs
            .remove(DECODER_SSM_STATE_OUTPUT)
            .ok_or_else(|| TranslationError::Unavailable("翻译解码缺少 SSM 状态输出".to_string()))?;
        if next == loaded.eos_token_id {
            break;
        }
        generated.push(next);
        token = next;
    }
    decode_ids(&loaded.tokenizer, &generated)
}

/// 从解码模型的状态输入声明推断初始状态形状：批量维（第 1 维）固定为 1，其余维度须为固定正值。
///
/// 状态输入缺失或非张量、任一非批量维度未固定 → 不可用（无法构造初始状态）。
pub(super) fn state_tensor_shape(session: &Session, name: &str) -> Result<Vec<usize>, TranslationError> {
    let outlet = session
        .inputs()
        .iter()
        .find(|outlet| outlet.name() == name)
        .ok_or_else(|| TranslationError::Unavailable(format!("翻译模型缺少状态输入 {name}")))?;
    let dims: Vec<i64> = match outlet.dtype() {
        ValueType::Tensor { shape, .. } => shape.iter().copied().collect(),
        _ => {
            return Err(TranslationError::Unavailable(format!(
                "翻译模型状态输入 {name} 非张量"
            )))
        }
    };
    batch_one_shape(&dims).ok_or_else(|| {
        TranslationError::Unavailable(format!("翻译模型状态输入 {name} 形状未固定，无法推断解码状态"))
    })
}

/// 把状态输入声明形状的批量维（第 1 维）固定为 1，其余维度须为固定正值。
///
/// 维度不足 2 或任一非批量维度非正 → `None`（无法构造确定形状的初始状态）。
fn batch_one_shape(dims: &[i64]) -> Option<Vec<usize>> {
    if dims.len() < 2 {
        return None;
    }
    let mut shape = Vec::with_capacity(dims.len());
    for (index, &dim) in dims.iter().enumerate() {
        if index == 1 {
            shape.push(1);
        } else if dim > 0 {
            shape.push(dim as usize);
        } else {
            return None;
        }
    }
    Some(shape)
}

/// 构造全 0 的解码初始状态张量（形状由模型输入声明推断）。
fn zero_state(shape: &[usize]) -> Result<DynValue, TranslationError> {
    Tensor::from_array((
        shape.to_vec(),
        vec![0f32; shape.iter().product()].into_boxed_slice(),
    ))
    .map(|tensor| tensor.into_dyn())
    .map_err(|err| TranslationError::from(ort_unavailable(err)))
}

/// 取解码输出末位 logits 的 argmax 作为下一个 token。
///
/// `shape` 为 logits 形状 `[批量, 序列长, 词表大小]`，`logits` 为其展平数据；
/// 形状或数据长度非法 → 不可用（解码失败）。
fn argmax_last(shape: &[i64], logits: &[f32]) -> Result<i64, TranslationError> {
    if shape.len() < 3 {
        return Err(TranslationError::Unavailable(
            "翻译解码输出形状非法".to_string(),
        ));
    }
    let sequence = shape[shape.len() - 2];
    let vocab = shape[shape.len() - 1];
    if sequence < 1 || vocab < 1 {
        return Err(TranslationError::Unavailable(
            "翻译解码输出形状非法".to_string(),
        ));
    }
    let (sequence, vocab) = (sequence as usize, vocab as usize);
    let offset = (sequence - 1) * vocab;
    if offset + vocab > logits.len() {
        return Err(TranslationError::Unavailable(
            "翻译解码输出数据不足".to_string(),
        ));
    }
    logits[offset..offset + vocab]
        .iter()
        .enumerate()
        .max_by(|(_, a), (_, b)| a.partial_cmp(b).unwrap_or(std::cmp::Ordering::Equal))
        .map(|(index, _)| index as i64)
        .ok_or_else(|| TranslationError::Unavailable("翻译解码无 logits".to_string()))
}

/// 张量形状 i64 维 → usize（负值 / 动态维按 0 处理；仅用于回传已计算出的实际输出形状）。
fn shape_usizes(shape: &[i64]) -> Vec<usize> {
    shape.iter().map(|&dim| dim.max(0) as usize).collect()
}

#[cfg(test)]
mod normalized_source {
    use super::*;

    /// 正常：尾部补分隔符——不以空白结尾的文本补一个尾空格，已以空白结尾的文本原样返回。
    #[test]
    fn normalized_source_appends_trailing_separator_once() {
        assert_eq!(normalized_source("買取価格"), "買取価格 ");
        assert_eq!(normalized_source("買取価格 "), "買取価格 ");
        assert_eq!(normalized_source("買取価格\n"), "買取価格\n");
        assert_eq!(normalized_source(""), " ");
    }
}

#[cfg(test)]
mod candidates {
    use super::*;

    /// 正常：候选顺序为「原有路径 → 尾部补分隔符 → 起始结束 token」。
    #[test]
    fn candidates_order_original_then_separated_then_eos_start() {
        assert_eq!(
            candidates("再設定!"),
            vec![
                ("再設定!".to_string(), false),
                ("再設定! ".to_string(), false),
                ("再設定!".to_string(), true),
            ]
        );
    }
}

#[cfg(test)]
mod try_candidates {
    use super::*;

    /// 正常：首选候选非空且不退化即返回，不再尝试其余候选。
    #[test]
    fn try_candidates_returns_first_acceptable_without_retry() {
        let mut calls: Vec<(String, bool)> = Vec::new();
        let out = try_candidates("凛々しき女聖騎士だ。", false, |source, start_with_eos| {
            calls.push((source.to_string(), start_with_eos));
            Ok("是威风凛凛的女圣骑士。".to_string())
        })
        .expect("可接受结果应直接返回");
        assert_eq!(out, "是威风凛凛的女圣骑士。");
        assert_eq!(
            calls,
            vec![("凛々しき女聖騎士だ。".to_string(), false)],
            "可接受结果不应触发后续候选"
        );
    }

    /// 正常：短输入首选候选退化时继续尝试后续候选，取不退化者。
    #[test]
    fn try_candidates_skips_degenerate_result_for_short_input() {
        let mut calls = 0usize;
        let out = try_candidates("どうぞ", true, |_source, _start_with_eos| {
            calls += 1;
            if calls == 1 {
                Ok("请请请请请请".to_string())
            } else {
                Ok("请随意".to_string())
            }
        })
        .expect("后续候选应被采用");
        assert_eq!(out, "请随意");
        assert_eq!(calls, 2, "退化译文应触发后续候选");
    }

    /// 正常：长输入不核验退化形态，退化译文照常返回（完整句行为不变）。
    #[test]
    fn try_candidates_accepts_degenerate_result_for_long_input() {
        let mut calls = 0usize;
        let out = try_candidates(
            "速瀬はははは。自分の一発で組み合わせるシンプルは",
            false,
            |_source, _start_with_eos| {
                calls += 1;
                Ok("速濑哈哈哈哈。用自己的一发组合的简单".to_string())
            },
        )
        .expect("长输入应直接采用首个非空译文");
        assert_eq!(out, "速濑哈哈哈哈。用自己的一发组合的简单");
        assert_eq!(calls, 1, "长输入不应因退化形态重试");
    }

    /// 正常：全部候选都退化时取首个非空译文（退化仍好过空）。
    #[test]
    fn try_candidates_keeps_first_non_empty_when_all_degenerate() {
        let mut calls = 0usize;
        let out = try_candidates("設定変更", true, |_source, _start_with_eos| {
            calls += 1;
            Ok(format!("设定设定变更{calls}"))
        })
        .expect("全部退化时应保留首个非空译文");
        assert_eq!(out, "设定设定变更1", "应保留候选顺序中的首个非空译文");
        assert_eq!(calls, 3, "三个候选都尝试后再收尾");
    }

    /// 正常：首选候选为空时按候选顺序重试，取首个可接受译文。
    #[test]
    fn try_candidates_retries_after_empty_result() {
        let mut calls = 0usize;
        let out = try_candidates("買取価格", true, |_source, _start_with_eos| {
            calls += 1;
            if calls == 1 {
                Ok(String::new())
            } else {
                Ok("收购".to_string())
            }
        })
        .expect("重试候选应产出译文");
        assert_eq!(out, "收购");
        assert_eq!(calls, 2, "首选候选为空应继续尝试下一候选");
    }

    /// 正常：全部候选为空时以源文本兜底（不向上层返回空译文）。
    #[test]
    fn try_candidates_falls_back_to_source_text_when_all_empty() {
        let out = try_candidates("買取価格", true, |_source, _start_with_eos| {
            Ok("  ".to_string())
        })
        .expect("兜底不应报错");
        assert_eq!(out, "買取価格", "全空结果应以源文本兜底（去首尾空白）");
    }

    /// 异常：源文本为空或纯空白时无字可译，不进解码、兜底保持空。
    #[test]
    fn try_candidates_keeps_empty_for_blank_source() {
        let mut calls = 0usize;
        let mut decode = |_source: &str, _start_with_eos: bool| {
            calls += 1;
            Ok(String::new())
        };
        assert_eq!(try_candidates("", true, &mut decode).unwrap(), "");
        assert_eq!(try_candidates("  ", false, &mut decode).unwrap(), "");
        assert_eq!(calls, 0, "空 / 纯空白源文本不应进入解码");
    }

    /// 异常：候选解码错误向上传播，不被兜底吞掉。
    #[test]
    fn try_candidates_propagates_decode_error() {
        let err = try_candidates("買取価格", true, |_source, _start_with_eos| {
            Err(TranslationError::Unavailable("模拟解码失败".to_string()))
        })
        .unwrap_err();
        assert!(
            matches!(err, TranslationError::Unavailable(_)),
            "候选解码错误应原样传播, got: {err:?}"
        );
    }
}

#[cfg(test)]
mod batch_one_shape {
    use super::*;

    /// 正常：批量维（第 1 维）固定为 1，其余维度保留声明值。
    #[test]
    fn batch_one_shape_fixes_batch_dimension() {
        assert_eq!(
            batch_one_shape(&[12, -1, 3, 1792]),
            Some(vec![12, 1, 3, 1792])
        );
        assert_eq!(
            batch_one_shape(&[12, 1, 24, 128, 64]),
            Some(vec![12, 1, 24, 128, 64])
        );
    }

    /// 异常：维度不足或非批量维度未固定 → 无法推断。
    #[test]
    fn batch_one_shape_none_when_unfixed() {
        assert_eq!(batch_one_shape(&[12]), None);
        assert_eq!(batch_one_shape(&[-1, -1, 3]), None);
    }
}

#[cfg(test)]
mod zero_state {
    use super::*;

    /// 正常：全 0 初始状态长度等于形状元素数。
    #[test]
    fn zero_state_has_expected_length_and_zeros() {
        let value = zero_state(&[2, 1, 3]).unwrap();
        let (shape, data) = value.try_extract_tensor::<f32>().unwrap();
        let dims: Vec<i64> = shape.iter().copied().collect();
        assert_eq!(dims, vec![2, 1, 3]);
        assert_eq!(data.len(), 6);
        assert!(data.iter().all(|&v| v == 0.0), "初始状态应全 0");
    }
}

#[cfg(test)]
mod argmax_last {
    use super::*;

    /// 正常：取末位 logits 的 argmax 作为下一个 token。
    #[test]
    fn argmax_last_picks_max_of_last_row() {
        // 形状 [1, 2, 3]：末位 logits = [0.1, 0.9, 0.2] → argmax = 1
        let data = vec![0.0, 0.0, 0.0, 0.1, 0.9, 0.2];
        assert_eq!(argmax_last(&[1, 2, 3], &data).unwrap(), 1);
    }

    /// 异常：形状维度不足 → 不可用（解码失败）。
    #[test]
    fn argmax_last_errors_on_malformed_shape() {
        assert!(matches!(
            argmax_last(&[2, 3], &[0.0; 6]),
            Err(TranslationError::Unavailable(_))
        ));
    }

    /// 异常：数据长度不足 → 不可用（解码失败）。
    #[test]
    fn argmax_last_errors_when_data_too_short() {
        assert!(matches!(
            argmax_last(&[1, 2, 3], &[0.0; 2]),
            Err(TranslationError::Unavailable(_))
        ));
    }
}
