// Copyright 2026 Arayuz
// SPDX-License-Identifier: AGPL-3.0-only

//! Unix 平台实现（非 Windows 目标编译）。
//!
//! 能力：
//! - 默认起始路径 `/`
//! - 根路径枚举（Unix 无盘符切换，返回空列表）
//! - 隐藏文件判定（文件名以 `.` 开头）

use std::path::Path;

use super::RootEntry;

/// 目录浏览的默认起始路径：Unix 为 `/`。
pub fn default_start_path() -> &'static str {
    "/"
}

/// Unix 只有单一根路径 `/`，无需盘符切换，返回空列表。
pub fn list_roots() -> Vec<RootEntry> {
    vec![]
}

/// 判定文件是否隐藏：文件名以 `.` 开头即视为隐藏。
pub fn is_hidden(path: &Path) -> bool {
    path.file_name()
        .map(|n| n.to_string_lossy().starts_with('.'))
        .unwrap_or(false)
}

#[cfg(test)]
mod is_hidden {
    use super::*;

    #[test]
    fn dot_prefix_is_hidden() {
        assert!(is_hidden(Path::new("/tmp/.hidden")));
    }

    #[test]
    fn normal_not_hidden() {
        assert!(!is_hidden(Path::new("/tmp/visible")));
    }

    #[test]
    fn root_not_hidden() {
        assert!(!is_hidden(Path::new("/")));
    }
}
