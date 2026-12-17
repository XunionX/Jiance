// Copyright 2026 Arayuz
// SPDX-License-Identifier: AGPL-3.0-only

//! 翻译功能点的译文退化保护：短输入译文的连续重复退化判据。
//!
//! 能力：
//! - 译文退化判定（连续同字与连续重复片段，只统计文字字符）
//! - 源文本自身重复时豁免判定

/// 短输入译文的退化判据阈值：连续同字达到此数视为退化（如「请请请请」）。
const DEGENERATE_RUN: usize = 3;

/// 译文退化判据（仅在短输入上核验）：连续 3 个以上同字，或连续重复的 2-4 字片段。
///
/// 只统计文字字符（标点与空白不计——「！！！」这类标点重复属正常强调）；
/// 源文本自身已有连续 3 个以上同字时（如「ほほほ」→「呵呵呵」），译文复现属正常对应，不判退化。
pub(super) fn degenerate_translation(source: &str, translated: &str) -> bool {
    if repeated_run(source, DEGENERATE_RUN) {
        return false;
    }
    repeated_run(translated, DEGENERATE_RUN) || repeated_group(translated, 2, 4)
}

/// 是否存在连续 `min_run` 个以上相同文字字符（标点与空白不参与计数）。
fn repeated_run(text: &str, min_run: usize) -> bool {
    let chars: Vec<char> = text.chars().collect();
    let mut run = 1usize;
    for window in chars.windows(2) {
        let counted = window[0].is_alphanumeric() && window[0] == window[1];
        if counted {
            run += 1;
            if run >= min_run {
                return true;
            }
        } else {
            run = 1;
        }
    }
    false
}

/// 是否存在连续重复的 `min_group..=max_group` 字文字片段（如「设定设定」）。
fn repeated_group(text: &str, min_group: usize, max_group: usize) -> bool {
    let chars: Vec<char> = text.chars().collect();
    for start in 0..chars.len() {
        if !chars[start].is_alphanumeric() {
            continue;
        }
        for len in min_group..=max_group {
            let end = start + 2 * len;
            if end > chars.len() {
                break;
            }
            if chars[start..start + len] == chars[start + len..end] {
                return true;
            }
        }
    }
    false
}

#[cfg(test)]
mod degenerate_translation {
    use super::*;

    /// 正常：退化判据——连续 3 个以上同字、连续重复的 2-4 字片段判退化；标点重复不算。
    #[test]
    fn degenerate_translation_detects_runs_and_repeated_groups() {
        assert!(degenerate_translation("どうぞ", "请请请请请请"));
        assert!(degenerate_translation("柱", "柱柱柱的了"));
        assert!(degenerate_translation("設定変更", "设定设定变更"));
        assert!(!degenerate_translation("どうぞ", "请随意"));
        assert!(!degenerate_translation("再設定!", "重新设定！！！"), "标点重复不算退化");
        assert!(!degenerate_translation("がっつり", "好。"));
    }

    /// 正常：源文本自身重复（如「ほほほ」）时，译文复现同字不算退化。
    #[test]
    fn degenerate_translation_ignores_repeated_source() {
        assert!(!degenerate_translation("ほほほ!", "呵呵呵！"));
        assert!(!degenerate_translation("はははは", "哈哈哈哈"));
    }
}
