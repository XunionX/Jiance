// Copyright 2026 Arayuz
// SPDX-License-Identifier: AGPL-3.0-only

//! RAR 卷的元数据：归档内文件清单与图片条目数量。

use std::io::Seek;
use std::path::Path;
use std::sync::Mutex;

use unrar_rs::{probe_volume, RarArchive};

use super::VolumeIOHandle;

pub(crate) struct RarMeta {
    archive: Mutex<RarArchive>,
}

impl RarMeta {
    /// 打开 RAR 归档并持有句柄；文件打开失败、探测失败、多卷归档、加密 header、
    /// 归档解析打开失败均返回可读原因文本。
    pub(crate) fn open(path: &Path) -> Result<Self, String> {
        let mut file = std::fs::File::open(path)
            .map_err(|e| format!("打开 rar 文件失败（{}）：{}", path.display(), e))?;
        // 多卷判定取探测的卷标志：集合的每个分卷（含末卷）都带该标志，单卷归档不带
        let probe = probe_volume(&mut file)
            .map_err(|e| format!("探测 rar 归档失败（{}）：{}", path.display(), e))?;
        if probe.is_multi_volume {
            return Err(format!("不支持多卷 rar 归档（{}）", path.display()));
        }
        if probe.is_header_encrypted {
            return Err(format!("不支持加密 header 的 rar 归档（{}）", path.display()));
        }
        file.rewind()
            .map_err(|e| format!("重置 rar 文件读取位置失败（{}）：{}", path.display(), e))?;
        let archive = RarArchive::open(file)
            .map_err(|e| format!("打开 rar 归档失败（{}）：{}", path.display(), e))?;

        Ok(Self {
            archive: Mutex::new(archive),
        })
    }
}

impl VolumeIOHandle for RarMeta {
    fn page_count(&self) -> i32 {
        self.archive
            .lock()
            .unwrap()
            .entries()
            .filter(|member| super::super::is_image_filename(&member.raw_name))
            .count() as i32
    }

    fn listing(&self) -> Result<Vec<(String, u64)>, String> {
        Ok(
            self.archive
                .lock()
                .unwrap()
                .entries()
                .filter(|member| !member.is_directory)
                .map(|member| (member.raw_name, member.unpacked_size.unwrap_or(0)))
                .collect(),
        )
    }
}
