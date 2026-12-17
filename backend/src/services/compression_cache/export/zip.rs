// Copyright 2026 Arayuz
// SPDX-License-Identifier: AGPL-3.0-only

//! ZIP 归档的图片导出（构造时打开归档并复用句柄）。
//!
//! 能力：
//! - 解压后总大小读取
//! - 整包解压后删除非图片

use std::path::Path;
use std::sync::Mutex;

use zip::ZipArchive;

use crate::error::AppError;
use crate::models::volume::is_image_filename;

use super::VolumeIOExportHandle;

pub(crate) struct ZipExport {
    archive: Mutex<ZipArchive<std::fs::File>>,
}

impl ZipExport {
    /// 打开 ZIP 归档并持有句柄；打不开或解析失败返回 `AppError::Internal`。
    pub(crate) fn open(path: &Path) -> Result<Self, AppError> {
        let file = std::fs::File::open(path)
            .map_err(|e| AppError::Internal(format!("zip export open {:?} failed: {}", path, e)))?;
        let archive = ZipArchive::new(file)
            .map_err(|e| AppError::Internal(format!("zip export open {:?} failed: {}", path, e)))?;
        Ok(Self {
            archive: Mutex::new(archive),
        })
    }
}

impl VolumeIOExportHandle for ZipExport {
    /// 中央目录记录的全部文件条目解压后总大小，不遍历条目、不解压。
    /// 总量不可得（如条目使用数据描述符）或超出 `u64` 返回 `AppError::Internal`。
    fn decompressed_size(&self) -> Result<u64, AppError> {
        let archive = self.archive.lock().unwrap();
        let size = archive
            .decompressed_size()
            .ok_or_else(|| AppError::Internal("zip decompressed size unavailable".to_string()))?;
        u64::try_from(size).map_err(|_| {
            AppError::Internal(format!("zip decompressed size out of range: {}", size))
        })
    }

    /// 整包解压到 `target_root`，删除非图片文件。
    fn export_images(&self, target_root: &Path) -> Result<(), AppError> {
        let mut archive = self.archive.lock().unwrap();
        archive
            .extract(target_root)
            .map_err(|e| AppError::Internal(format!("zip export failed: {}", e)))?;

        // 一次遍历删除非图片文件。
        for entry in walkdir::WalkDir::new(target_root) {
            let entry = entry
                .map_err(|e| AppError::Internal(format!("zip export walk failed: {}", e)))?;
            if !entry.file_type().is_file() {
                continue;
            }
            let path = entry.path();
            if !is_image_filename(&entry.file_name().to_string_lossy()) {
                std::fs::remove_file(path).map_err(|e| {
                    AppError::Internal(format!("zip export remove {:?} failed: {}", path, e))
                })?;
            }
        }

        Ok(())
    }
}
