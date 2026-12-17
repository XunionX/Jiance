// Copyright 2026 Arayuz
// SPDX-License-Identifier: AGPL-3.0-only

//! ZIP 卷的元数据：包内文件清单与图片条目数量。

use std::path::Path;
use std::sync::Mutex;

use zip::ZipArchive;

use super::VolumeIOHandle;

pub(crate) struct ZipMeta {
    archive: Mutex<ZipArchive<std::fs::File>>,
}

impl ZipMeta {
    /// 打开 ZIP 压缩包并持有中央目录句柄；文件打开失败或 ZIP 归档解析失败返回可读原因文本。
    pub(crate) fn open(path: &Path) -> Result<Self, String> {
        let file = std::fs::File::open(path)
            .map_err(|e| format!("打开 zip 文件失败（{}）：{}", path.display(), e))?;
        let archive = ZipArchive::new(file)
            .map_err(|e| format!("解析 zip 归档失败（{}）：{}", path.display(), e))?;
        Ok(Self {
            archive: Mutex::new(archive),
        })
    }
}

impl VolumeIOHandle for ZipMeta {
    /// 图片条目数量：按条目名扩展名判定，不排页序；单条目元数据不可读时跳过该条目。
    fn page_count(&self) -> i32 {
        let mut archive = self.archive.lock().unwrap();
        let mut count = 0;
        for index in 0..archive.len() {
            let Ok(entry) = archive.by_index_raw(index) else {
                continue;
            };
            if super::super::is_image_filename(entry.name()) {
                count += 1;
            }
        }
        count
    }

    /// 文件条目清单：全部文件条目的（条目名，未压缩大小），目录占位条目不计，
    /// 条目名原样保留（不归一化分隔符）；单条目元数据不可读时跳过该条目。
    fn listing(&self) -> Result<Vec<(String, u64)>, String> {
        let mut archive = self.archive.lock().unwrap();
        let mut listing = Vec::new();
        for index in 0..archive.len() {
            let Ok(entry) = archive.by_index_raw(index) else {
                continue;
            };
            if !entry.is_dir() {
                listing.push((entry.name().to_string(), entry.size()));
            }
        }
        Ok(listing)
    }
}
