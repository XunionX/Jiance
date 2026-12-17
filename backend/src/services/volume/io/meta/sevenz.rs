// Copyright 2026 Arayuz
// SPDX-License-Identifier: AGPL-3.0-only

//! 7z 卷的元数据：包内文件清单与图片条目数量。

use std::path::Path;

use sevenz_rust::Archive;

use super::VolumeIOHandle;

pub(crate) struct SevenZMeta {
    archive: Archive,
}

impl SevenZMeta {
    /// 打开 7z 压缩包并解析归档条目；文件打开 / 元数据读取失败、7z 归档解析失败返回可读原因文本。
    pub(crate) fn open(path: &Path) -> Result<Self, String> {
        let mut file = std::fs::File::open(path)
            .map_err(|e| format!("打开 7z 文件失败（{}）：{}", path.display(), e))?;
        let len = file
            .metadata()
            .map_err(|e| format!("读取 7z 文件元数据失败（{}）：{}", path.display(), e))?
            .len();
        let archive = Archive::read(&mut file, len, &[])
            .map_err(|e| format!("解析 7z 归档失败（{}）：{}", path.display(), e))?;
        Ok(Self { archive })
    }
}

impl VolumeIOHandle for SevenZMeta {
    fn page_count(&self) -> i32 {
        self.archive
            .files
            .iter()
            .filter(|entry| super::super::is_image_filename(&entry.name))
            .count() as i32
    }

    /// 文件条目清单：全部文件条目的（条目名，大小），目录条目不计，
    /// 条目名原样保留（不归一化分隔符）。
    fn listing(&self) -> Result<Vec<(String, u64)>, String> {
        Ok(
            self.archive
                .files
                .iter()
                .filter(|entry| !entry.is_directory)
                .map(|entry| (entry.name.clone(), entry.size))
                .collect(),
        )
    }
}
