// Copyright 2026 Arayuz
// SPDX-License-Identifier: AGPL-3.0-only

//! Windows 平台实现（`#[cfg(windows)]` 目标编译）。
//!
//! 能力：
//! - 默认起始路径 `C:\`
//! - 根路径枚举（A:\~Z:\ 中存在的盘符）
//! - 隐藏文件判定（调用 `GetFileAttributes` 检查 `FILE_ATTRIBUTE_HIDDEN`）

use std::os::windows::fs::MetadataExt;
use std::path::Path;

use super::RootEntry;

/// 目录浏览的默认起始路径：Windows 为 `C:\`。
pub fn default_start_path() -> &'static str {
    "C:\\"
}

/// 枚举 Windows 所有可用驱动器号（A:\ ~ Z:\）。
///
/// 仅返回实际存在（盘符可访问）的根路径，`name` 为去尾反斜杠的 `C:` 格式，
/// `path` 为 `C:\` 格式。
pub fn list_roots() -> Vec<RootEntry> {
    let mut roots = Vec::new();
    for letter in 'A'..='Z' {
        let path = format!("{}:\\", letter);
        if Path::new(&path).exists() {
            roots.push(RootEntry {
                name: format!("{}:", letter),
                path,
            });
        }
    }
    roots
}

/// 判定文件是否隐藏：通过文件属性检查 `FILE_ATTRIBUTE_HIDDEN` 标志。
pub fn is_hidden(path: &Path) -> bool {
    path.metadata()
        .map(|m| m.file_attributes() & 0x2 != 0)
        .unwrap_or(false)
}
