// Copyright 2026 Arayuz
// SPDX-License-Identifier: AGPL-3.0-only

//! 文件系统通用辅助。
//!
//! 能力：
//! - 目录树文件字节统计，可传入判定函数按文件过滤

use std::path::Path;

/// 目录树内满足判定函数的文件的字节总数；`include` 为 `None` 时统计全部文件，不展开目录符号链接。
pub fn directory_size(path: &Path, include: Option<&dyn Fn(&Path) -> bool>) -> std::io::Result<u64> {
    let mut total = 0_u64;
    for entry in walkdir::WalkDir::new(path) {
        let entry = entry.map_err(std::io::Error::other)?;
        if entry.file_type().is_file() && include.is_none_or(|include| include(entry.path())) {
            total = total.saturating_add(entry.metadata().map_err(std::io::Error::other)?.len());
        }
    }
    Ok(total)
}
