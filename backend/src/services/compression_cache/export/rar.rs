// Copyright 2026 Arayuz
// SPDX-License-Identifier: AGPL-3.0-only

//! RAR 归档的图片导出（构造时打开归档并复用句柄）。
//!
//! 能力：
//! - 解压后总大小读取
//! - 图片条目过滤解压
//!
//! 边界：多卷归档与加密 header 在打开时拒绝。

use std::io::Seek;
use std::path::Path;
use std::sync::Mutex;

use unrar_rs::{probe_volume, RarArchive};

use crate::error::AppError;
use crate::models::volume::is_image_filename;

use super::VolumeIOExportHandle;

pub(crate) struct RarExport {
    archive: Mutex<RarArchive>,
}

impl RarExport {
    /// 打开 RAR 归档并持有句柄；多卷归档、加密 header、打不开或解析失败返回 `AppError::Internal`。
    pub(crate) fn open(path: &Path) -> Result<Self, AppError> {
        let open_error =
            |e: String| AppError::Internal(format!("rar export open {:?} failed: {}", path, e));
        let mut file = std::fs::File::open(path).map_err(|e| open_error(e.to_string()))?;
        let probe = probe_volume(&mut file).map_err(|e| open_error(e.to_string()))?;
        if probe.is_multi_volume || probe.is_header_encrypted {
            return Err(AppError::Internal(format!(
                "rar export unsupported (multi-volume or encrypted header): {:?}",
                path
            )));
        }
        file.rewind().map_err(|e| open_error(e.to_string()))?;
        let archive = RarArchive::open(file).map_err(|e| open_error(e.to_string()))?;
        Ok(Self {
            archive: Mutex::new(archive),
        })
    }
}

impl VolumeIOExportHandle for RarExport {
    /// 归档全部非目录条目的未压缩大小合计，只读条目头、不解码成员；
    /// 任一条目大小不可得或合计溢出 `u64` 返回 `AppError::Internal`。
    fn decompressed_size(&self) -> Result<u64, AppError> {
        let archive = self.archive.lock().unwrap();
        let total = archive
            .entries()
            .filter(|member| !member.is_directory)
            .try_fold(0u64, |total, member| {
                total.checked_add(member.unpacked_size?)
            });
        total.ok_or_else(|| AppError::Internal("rar decompressed size unavailable".to_string()))
    }

    /// 复用构造时的归档句柄，按成员索引升序只解压图片成员，条目经 `unpack_in` 落到包内相对路径；
    /// 非图片成员不解压。
    ///
    /// solid 归档的升序消费约束在同一次导出内满足。
    fn export_images(&self, target_root: &Path) -> Result<(), AppError> {
        let mut archive = self.archive.lock().unwrap();
        let images: Vec<usize> = archive
            .entries()
            .enumerate()
            .filter(|(_, member)| is_image_filename(&member.raw_name))
            .map(|(index, _)| index)
            .collect();

        for index in images {
            archive
                .by_index(index)
                .map_err(|e| {
                    AppError::Internal(format!("rar export open entry {} failed: {}", index, e))
                })?
                .unpack_in(target_root)
                .map_err(|e| {
                    AppError::Internal(format!("rar export entry {} failed: {}", index, e))
                })?;
        }

        Ok(())
    }
}
