// Copyright 2026 Arayuz
// SPDX-License-Identifier: AGPL-3.0-only

//! SQL 字面量拼接辅助：为 `format!()` 动态拼接的 SQL 提供字面量转义与
//! Option → SQL 字面量转换。
//!
//! 能力：
//! - 字面量转义（单引号转义并加引号）
//! - Option → SQL 字面量转换（Some → 值，None → NULL）
//!
//! 注意：仅处理单引号转义，不覆盖其他 SQL 注入向量。

/// 单引号转义并加引号。输入 `it's` → `'it''s'`
pub fn esc(s: &str) -> String {
    format!("'{}'", s.replace('\'', "''"))
}

/// `Option<i64>` 转 SQL 字面量：Some(42) → "42"，None → "NULL"
pub fn opt_int(v: Option<i64>) -> String {
    match v {
        Some(n) => n.to_string(),
        None => "NULL".into(),
    }
}

/// Option<&str> 转 SQL 字面量：Some("it's") → "'it''s'"，None → "NULL"
pub fn opt_str(v: Option<&str>) -> String {
    match v {
        Some(s) => esc(s),
        None => "NULL".into(),
    }
}

/// 仅转义单引号（不加外层引号），用于 LIKE 子句等需要嵌入的上下文。
pub fn esc_literal(s: &str) -> String {
    s.replace('\'', "''")
}
