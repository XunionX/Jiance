// Copyright 2026 Arayuz
// SPDX-License-Identifier: AGPL-3.0-only

//! RAR 卷的读取：按页解压归档内图片条目。
//!
//! 多卷归档与加密 header 在打开时拒绝；solid 归档的读取顺序由归档库维护，顺序违规时重置解码状态后重试一次。

use std::io::Seek;
use std::path::Path;
use std::sync::Mutex;

use unrar_rs::{probe_volume, RarArchive, RarError};

use crate::error::AppError;
use crate::models::volume::PageData;

use super::{decode_page, VolumeIOReadHandle};

pub(crate) struct RarReader {
    archive: Mutex<RarArchive>,
    pages: Vec<usize>,
}

impl RarReader {
    /// 打开 RAR 归档，按页解压到内存。
    ///
    /// 打开时解析归档，只取图片成员按文件名自然排序建立页索引，读取按索引取成员。
    /// 非有效 RAR（打不开或解析失败）、多卷归档、加密 header 返回 `AppError::Internal`。
    pub(crate) fn open(path: &Path) -> Result<Self, AppError> {
        let open_error = || AppError::Internal(format!("Cannot open rar: {:?}", path));
        let mut file = std::fs::File::open(path).map_err(|_| open_error())?;
        // 多卷判定取探测的卷标志：集合的每个分卷（含末卷）都带该标志，单卷归档不带
        let probe = probe_volume(&mut file).map_err(|_| open_error())?;
        if probe.is_multi_volume || probe.is_header_encrypted {
            return Err(open_error());
        }
        file.rewind().map_err(|_| open_error())?;
        let archive = RarArchive::open(file).map_err(|_| open_error())?;
        let mut entries: Vec<(usize, String)> = archive
            .entries()
            .enumerate()
            .map(|(index, member)| (index, member.raw_name.clone()))
            .filter(|(_, name)| super::super::is_image_filename(name))
            .collect();
        entries.sort_by(|(_, a), (_, b)| natord::compare(a, b));
        let pages = entries.into_iter().map(|(index, _)| index).collect();
        Ok(Self {
            archive: Mutex::new(archive),
            pages,
        })
    }

    /// 读取归档第 `index` 个条目内容（解压到内存）。
    ///
    /// solid 归档的顺序违规与状态毒化由归档库报错：重置 solid 解码状态后重试一次，
    /// 仍失败则原样返回。条目损坏或加密（未提供密码）时返回错误。
    fn read_member(archive: &mut RarArchive, index: usize) -> Result<Vec<u8>, RarError> {
        let read = |archive: &mut RarArchive| -> Result<Vec<u8>, RarError> {
            let mut buf = Vec::new();
            archive.by_index(index)?.copy_to(&mut buf)?;
            Ok(buf)
        };
        match read(archive) {
            Err(RarError::SolidOrderViolation { .. })
            | Err(RarError::SolidStatePoisoned { .. }) => {
                archive.reset_solid_state();
                read(archive)
            }
            outcome => outcome,
        }
    }
}

impl VolumeIOReadHandle for RarReader {
    fn read_page(&self, page: usize) -> Result<PageData, AppError> {
        let index = *self
            .pages
            .get(page)
            .ok_or_else(|| AppError::BadRequest(format!("Page {} out of range", page)))?;
        let mut archive = self.archive.lock().unwrap();
        let bytes = Self::read_member(&mut archive, index)
            .map_err(|e| AppError::Internal(format!("rar read failed (page {}): {}", page, e)))?;
        decode_page(page, bytes)
    }

    fn read_pages(&self, start: usize, end: usize) -> Result<Vec<PageData>, AppError> {
        if start >= self.pages.len() {
            return Ok(Vec::new());
        }
        let end = end.min(self.pages.len() - 1);
        let mut archive = self.archive.lock().unwrap();
        let mut result = Vec::with_capacity(end - start + 1);
        for page in start..=end {
            let index = self.pages[page];
            let bytes = Self::read_member(&mut archive, index)
                .map_err(|e| AppError::Internal(format!("rar read failed (page {}): {}", page, e)))?;
            result.push(decode_page(page, bytes)?);
        }
        Ok(result)
    }
}
