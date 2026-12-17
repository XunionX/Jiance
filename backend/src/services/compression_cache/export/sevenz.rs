// Copyright 2026 Arayuz
// SPDX-License-Identifier: AGPL-3.0-only

//! 7z 归档的图片导出（构造时打开归档并复用句柄）。
//!
//! 能力：
//! - 解压后总大小读取
//! - 带回调的整包解压并只写图片

use std::fs::File;
use std::io::{Seek, SeekFrom};
use std::path::Path;
use std::sync::Mutex;

use sevenz_rust::{decompress_with_extract_fn, Archive};

use crate::error::AppError;
use crate::models::volume::is_image_filename;

use super::VolumeIOExportHandle;

pub(crate) struct SevenZExport {
    file: Mutex<File>,
    archive: Archive,
}

impl SevenZExport {
    /// 打开 7z 归档并解析归档信息；打不开或解析失败返回 `AppError::Internal`。
    pub(crate) fn open(path: &Path) -> Result<Self, AppError> {
        let open_error =
            |e: String| AppError::Internal(format!("7z export open {:?} failed: {}", path, e));
        let mut file = File::open(path).map_err(|e| open_error(e.to_string()))?;
        let len = file
            .metadata()
            .map_err(|e| open_error(e.to_string()))?
            .len();
        let archive = Archive::read(&mut file, len, &[]).map_err(|e| open_error(e.to_string()))?;
        Ok(Self {
            file: Mutex::new(file),
            archive,
        })
    }
}

impl VolumeIOExportHandle for SevenZExport {
    /// 遍历构造时解析的归档条目，按全部文件条目的未压缩大小合计，不解压；
    /// 溢出返回 `AppError::Internal`。
    fn decompressed_size(&self) -> Result<u64, AppError> {
        self.archive
            .files
            .iter()
            .filter(|entry| !entry.is_directory)
            .try_fold(0u64, |total, entry| total.checked_add(entry.size))
            .ok_or_else(|| AppError::Internal("7z decompressed size overflow".to_string()))
    }

    /// 整包解压到 `target_root`，只写图片条目；非图片条目不落盘，读完即丢弃。
    fn export_images(&self, target_root: &Path) -> Result<(), AppError> {
        let mut file = self.file.lock().unwrap();
        file.seek(SeekFrom::Start(0))
            .map_err(|e| AppError::Internal(format!("7z export failed: {}", e)))?;

        let mut extract_error: Option<AppError> = None;
        let result = decompress_with_extract_fn(&mut *file, target_root, |entry, reader, dest| {
            if entry.is_directory() || !is_image_filename(entry.name()) {
                // 读空该条目并丢弃，不写盘；同一 solid 流内后续条目依赖当前位置连续。
                std::io::copy(reader, &mut std::io::sink())?;
                return Ok(true);
            }
            if let Some(parent) = dest.parent() {
                if let Err(e) = std::fs::create_dir_all(parent) {
                    extract_error = Some(AppError::Internal(format!(
                        "7z export create dir {:?} failed: {}",
                        parent, e
                    )));
                    return Ok(false);
                }
            }
            let mut out = match std::fs::File::create(dest) {
                Ok(out) => out,
                Err(e) => {
                    extract_error = Some(AppError::Internal(format!(
                        "7z export write {:?} failed: {}",
                        dest, e
                    )));
                    return Ok(false);
                }
            };
            match std::io::copy(reader, &mut out) {
                Ok(_) => Ok(true),
                Err(e) => {
                    extract_error = Some(AppError::Internal(format!(
                        "7z export write {:?} failed: {}",
                        dest, e
                    )));
                    Ok(false)
                }
            }
        });

        if let Some(err) = extract_error {
            return Err(err);
        }
        result.map_err(|e| AppError::Internal(format!("7z export failed: {}", e)))?;

        Ok(())
    }
}
