// Copyright 2026 Arayuz
// SPDX-License-Identifier: AGPL-3.0-only

//! 目录卷的元数据：直属文件清单与图片页数。

use std::path::{Path, PathBuf};

use super::VolumeIOHandle;

pub(crate) struct FolderMeta {
    root: PathBuf,
}

impl FolderMeta {
    /// 目录无需打开，构造只记录路径；页数与清单调用时现读。
    pub(crate) fn open(root: &Path) -> Self {
        Self {
            root: root.to_path_buf(),
        }
    }
}

impl VolumeIOHandle for FolderMeta {
    /// 图片条目数量：跟随符号链接判定（指向普通文件的符号链接算图片条目），只取图片
    /// 扩展名，不排页序；目录不可读按 0 页。
    fn page_count(&self) -> i32 {
        let Ok(dir) = std::fs::read_dir(&self.root) else {
            return 0;
        };
        dir.filter_map(|entry| entry.ok())
            .filter(|entry| {
                let name = entry.file_name().to_string_lossy().into_owned();
                std::fs::metadata(entry.path()).is_ok_and(|meta| meta.is_file())
                    && Path::new(&name)
                        .extension()
                        .and_then(|ext| ext.to_str())
                        .is_some_and(super::super::is_image_filename)
            })
            .count() as i32
    }

    /// 文件清单：直属全部普通文件的（文件名，大小），不递归子目录、目录本身不计，
    /// 不区分图片与非图片；文件名分隔符归一为 `/`；目录读取失败返回可读原因文本。
    ///
    /// 是否文件不跟随符号链接判定，符号链接（含指向普通文件的符号链接）不进清单。
    fn listing(&self) -> Result<Vec<(String, u64)>, String> {
        let dir = std::fs::read_dir(&self.root)
            .map_err(|e| format!("读取目录失败（{}）：{}", self.root.display(), e))?;
        Ok(
            dir.filter_map(|entry| entry.ok())
                .filter_map(|entry| {
                    let meta = std::fs::symlink_metadata(entry.path()).ok()?;
                    if !meta.is_file() {
                        return None;
                    }
                    let name = entry.file_name().to_string_lossy().replace('\\', "/");
                    Some((name, meta.len()))
                })
                .collect(),
        )
    }
}
