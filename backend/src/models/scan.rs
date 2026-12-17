// Copyright 2026 Arayuz
// SPDX-License-Identifier: AGPL-3.0-only

//! 扫描契约：扫描模式、扫描请求体与扫描结果。
//!
//! 能力：
//! - 扫描模式枚举（完整 / 快速）及其取值与默认模式
//! - 扫描请求体（模式字段缺省为完整扫描）
//! - 扫描结果摘要计数（新增 / 修改 / 删除）
//! - 扫描模式字典声明（域标识 `scan_mode`、条目取值与 [`ScanMode`] 同源、次序与 [`ScanMode::ALL`] 一致，均由单测锁定）

use serde::{Deserialize, Serialize};

use crate::models::dict::DictEntry;

/// 扫描模式；请求缺省时为完整扫描。
///
/// 序列化取值为变体名对应的小写形式（`Complete` → `"complete"`），字典域清单的取值与之一致
/// （由单测锁定）。
#[derive(Debug, Clone, Copy, PartialEq, Eq, Deserialize, Serialize, Default)]
#[serde(rename_all = "lowercase")]
pub enum ScanMode {
    /// 完整扫描：路径 diff + 指纹兜底与指纹判定文件是否变化。
    #[default]
    Complete,
    /// 快速扫描：纯文件系统路径 diff，不打开压缩包、不算指纹。
    Quick,
}

impl ScanMode {
    /// 全部扫描模式，按声明序排列（字典域清单与展示次序的唯一来源）。
    pub const ALL: [ScanMode; 2] = [ScanMode::Complete, ScanMode::Quick];

    /// 模式的取值字符串（与 serde 序列化取值一致，字典域清单引用它）。
    pub const fn as_str(self) -> &'static str {
        match self {
            ScanMode::Complete => "complete",
            ScanMode::Quick => "quick",
        }
    }
}

/// 扫描模式的字典域标识（写入 `dict.domain`）。
pub const DICT_DOMAIN: &str = "scan_mode";

/// 本模块域（`scan_mode`）的字典条目声明：含显示名与排序号。
///
/// 取值的唯一来源是 [`ScanMode::as_str`]，本声明不持有取值字面量；相对次序与 [`ScanMode::ALL`] 一致。
const DICT_ENTRIES: [DictEntry; 2] = [
    DictEntry {
        name: ScanMode::Complete.as_str(),
        label: "完整扫描",
        order: 10,
    },
    DictEntry {
        name: ScanMode::Quick.as_str(),
        label: "快速扫描",
        order: 20,
    },
];

/// 本模块域（`scan_mode`）的字典条目声明（返回声明常量）。
pub fn dict_entries() -> &'static [DictEntry] {
    &DICT_ENTRIES
}

/// 扫描请求体；`mode` 缺省为完整扫描。
#[derive(Deserialize)]
pub struct ScanRequest {
    #[serde(default)]
    pub mode: ScanMode,
}

/// 扫描摘要计数（API 响应面）。
///
/// `updated` 为**内容变更 ∪ 移动 ∪ 改名**所涉及的卷数——同一卷命中多个向量只计一次
/// （移动与改名是同一批被指纹匹配接续的卷的两个向量）；去重条目（同内容副本，不入库）不进任何计数，
/// 指纹未变（文件未变）的路径命中卷不产事件、同样不计入。快速扫描不做指纹判定与兜底匹配：
/// `updated` 恒为 0（移动 / 改名表现为删除 + 新增）。
///
/// 七项总结（总数 / 新增 / 删除 / 修改 / 移动 / 更名 / 无操作）只进后端 info 日志，不进响应。
#[derive(serde::Serialize, Default, Debug)]
pub struct ScanResult {
    pub added: u32,
    pub updated: u32,
    pub removed: u32,
}

#[cfg(test)]
mod tests {
    use super::*;

    /// 按被测函数归组：测试路径为 `models::scan::tests::dict_entries::<用例>`。
    mod dict_entries {
        use super::*;

        /// 扫描模式字典条目与序列化取值同源：`dict_entries` 的取值等于各模式经 serde 的序列化取值，
        /// 且次序与 [`ScanMode::ALL`] 一致。
        #[test]
        fn dict_entries_match_serialized_mode_values() {
            let serialized: Vec<String> = ScanMode::ALL
                .iter()
                .map(|m| serde_json::to_string(m).unwrap().trim_matches('"').to_string())
                .collect();
            let dict_names: Vec<String> =
                dict_entries().iter().map(|e| e.name.to_string()).collect();
            assert_eq!(
                dict_names, serialized,
                "字典条目取值应等于各模式的序列化取值且同序"
            );
            for mode in ScanMode::ALL {
                assert_eq!(
                    mode.as_str(),
                    serde_json::to_string(&mode).unwrap().trim_matches('"'),
                    "as_str 应与 serde 序列化取值一致"
                );
            }
        }
    }
}
