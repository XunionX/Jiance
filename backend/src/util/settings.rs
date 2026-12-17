// Copyright 2026 Arayuz
// SPDX-License-Identifier: AGPL-3.0-only

//! 设置值通用校验。
//!
//! 能力：
//! - 有界整数的整数解析与范围校验
//!
//! 契约：
//! - 接受范围由调用方提供，校验不读写运行态或外部数据

use std::fmt::Display;
use std::str::FromStr;

/// 解析原始整数并检查接受范围。
///
/// 缺值由调用方处理；非整数与越界错误只包含值和范围。
pub fn parse_bounded_integer<T>(raw: &str, min: T, max: T) -> Result<T, String>
where
    T: FromStr + Display + PartialOrd + Copy,
{
    let value = raw
        .parse::<T>()
        .map_err(|_| format!("值「{raw}」必须是整数"))?;
    if value < min || value > max {
        return Err(format!("值 {value} 超出接受范围 [{min}, {max}]"));
    }
    Ok(value)
}
