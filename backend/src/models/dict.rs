// Copyright 2026 Arayuz
// SPDX-License-Identifier: AGPL-3.0-only

//! 字典域声明的公共形态。
//!
//! 能力：
//! - `DictEntry`：单个字典条目（取值 + 显示名 + 排序号）的声明形态
//! - `OptionItem`：字典域可选项的对外结构（取值 + 显示名）
//!
//! 契约：
//! - 每个「清单所有者模块」导出自身域的条目声明（`dict_entries()` / 单条目常量），
//!   由启动装配逐域汇总同步进 `dict` 表；条目携带排序号 `order`，写入 `dict.sort_order`，
//!   `label` 为显示名
//! - 清单不焊进表结构（`dict` 表无 `CHECK`、无外键），合法性由应用层保证

use serde::Serialize;

/// 单个字典条目：取值、显示名与排序号（写入 `dict.sort_order`）。
///
/// 声明为 `Copy`，供各域以 `&'static [DictEntry]` 常量或 `Vec` 形式导出。
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct DictEntry {
    /// 取值（写入业务表的值）
    pub name: &'static str,
    /// 显示名
    pub label: &'static str,
    /// 排序号（写入 `dict.sort_order`；同域内以 10 为步进声明，便于插值）
    pub order: i64,
}

/// 某字典域的可选项（对外结构）：`value` 为取值，`label` 为显示名。
#[derive(Debug, Clone, Serialize)]
pub struct OptionItem {
    /// 取值（写入业务表的值）
    pub value: String,
    /// 显示名
    pub label: String,
}
