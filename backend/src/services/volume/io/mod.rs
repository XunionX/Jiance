// Copyright 2026 Arayuz
// SPDX-License-Identifier: AGPL-3.0-only

//! 卷 IO 契约与实现。
//!
//! 能力：
//! - 元数据 / 读取契约与格式实现
//! - 卷类型分发
//!
//! 契约：
//! - 清单（`VolumeIOHandle::listing`）口径为「卷内全部文件（文件名 + 大小），不区分图片」：
//!   容器卷取包内全部文件条目的（条目名，未压缩大小），目录条目不计；folder 取卷目录直属
//!   全部文件的（文件名，大小），不递归子目录、目录本身不计——卷识别规则保证合法 folder
//!   卷内不存在子目录（直属含图且无子目录才成卷），直属层级即「卷内」。页集合（阅读内容）
//!   按目录树取图片、按相对路径自然排序，与清单口径分离
//! - 类型分发收敛在实现模块各自的 `open`：`meta::open` / `read::open` 各一处 `match`
//!   覆盖全部 `VolumeKind`，分支穷尽由编译器强制（新增类型漏接即编译失败）

pub(super) mod meta;
pub(super) mod read;

pub(super) use crate::models::volume::is_image_filename;

#[cfg(test)]
mod tests {
    use super::*;

    /// 图片扩展名判定：页集合口径（不区分大小写，含 `tif`/`tiff`）。
    mod is_image_filename {
        use super::*;

        /// 常见图片扩展名计入页集合，大小写不敏感。
        #[test]
        fn image_extensions_are_recognized_case_insensitively() {
            for name in ["1.jpg", "2.jpeg", "3.png", "4.gif", "5.webp", "6.bmp"] {
                assert!(is_image_filename(name), "{} 应计入页集合", name);
            }
            assert!(is_image_filename("1.tif"));
            assert!(is_image_filename("2.TIFF"), "扩展名判定不区分大小写");
        }

        /// 非图片扩展名不计入页集合。
        #[test]
        fn non_image_extensions_are_rejected() {
            for name in ["notes.txt", "archive.zip", "noext", "a.jpg.txt"] {
                assert!(!is_image_filename(name), "{} 不应计入页集合", name);
            }
        }
    }
}
