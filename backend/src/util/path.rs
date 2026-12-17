// Copyright 2026 Arayuz
// SPDX-License-Identifier: AGPL-3.0-only

//! 路径派生辅助。
//!
//! 能力：
//! - 取某路径相对给定根目录的父目录（分隔符归一为 `/`）
//!
//! 契约：
//! - 返回值不含路径自身名字
//! - 不在根目录下时退化为相对整条路径取父目录
//! - 空父目录返回空串

use std::path::{Component, Path};

/// 某路径相对给定根目录的父目录：`/lib/A/B/x` → `A/B`，`/lib/x` → `""`。
///
/// 返回值不含路径自身名字；路径不在根目录下时以整条路径为基准取父目录
/// （前缀剥离失败不 panic，返回尽力而为的结果）。
pub fn relative_parent_dir(root: &Path, path: &Path) -> String {
    let rel = path.strip_prefix(root).unwrap_or(path);
    match rel.parent() {
        Some(parent) => parent
            .components()
            .filter_map(|c| match c {
                Component::Normal(seg) => Some(seg.to_string_lossy().to_string()),
                _ => None,
            })
            .collect::<Vec<_>>()
            .join("/"),
        None => String::new(),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    /// 按被测函数归组：测试路径为 `util::path::tests::relative_parent_dir::<用例>`。
    mod relative_parent_dir {
        use super::*;

        #[test]
        fn volume_at_library_root_has_empty_parent_path() {
            assert_eq!(
                relative_parent_dir(Path::new("/lib"), Path::new("/lib/x.zip")),
                ""
            );
        }

        #[test]
        fn nested_volume_returns_parent_dir_chain() {
            assert_eq!(
                relative_parent_dir(Path::new("/lib"), Path::new("/lib/A/B/x.zip")),
                "A/B"
            );
        }

        #[test]
        fn folder_volume_drops_its_own_dir_name() {
            assert_eq!(
                relative_parent_dir(Path::new("/lib"), Path::new("/lib/A/B")),
                "A"
            );
        }

        #[test]
        fn volume_outside_root_falls_back_to_whole_path_parent() {
            assert_eq!(
                relative_parent_dir(Path::new("/lib"), Path::new("/other/A/x.zip")),
                "other/A"
            );
        }
    }
}
