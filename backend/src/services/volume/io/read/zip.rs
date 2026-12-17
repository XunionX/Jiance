// Copyright 2026 Arayuz
// SPDX-License-Identifier: AGPL-3.0-only

//! ZIP 卷的读取：按页解压包内图片条目。

use std::fs::File;
use std::io::Read;
use std::path::Path;
use std::sync::Mutex;

use zip::ZipArchive;

use crate::error::AppError;
use crate::models::volume::PageData;

use super::{decode_page, VolumeIOReadHandle};

pub(crate) struct ZipReader {
    archive: Mutex<ZipArchive<File>>,
    pages: Vec<usize>,
}

impl ZipReader {
    /// 打开 ZIP 压缩包，按页解压到内存。
    ///
    /// 打开时解析中央目录，只取图片条目按文件名自然排序建立页索引，读取按索引取条目。
    /// 非有效 ZIP（打不开或解析失败）返回 `AppError::Internal`。
    pub(crate) fn open(path: &Path) -> Result<Self, AppError> {
        let open_error = || AppError::Internal(format!("Cannot open zip: {:?}", path));
        let file = File::open(path).map_err(|_| open_error())?;
        let archive = ZipArchive::new(file).map_err(|_| open_error())?;
        let mut entries: Vec<(usize, String)> = (0..archive.len())
            .filter_map(|index| {
                archive
                    .name_for_index(index)
                    .map(|name| (index, name.to_string()))
            })
            .filter(|(_, name)| super::super::is_image_filename(name))
            .collect();
        entries.sort_by(|(_, a), (_, b)| natord::compare(a, b));
        let pages = entries.into_iter().map(|(index, _)| index).collect();
        Ok(Self {
            archive: Mutex::new(archive),
            pages,
        })
    }

    /// 读取 ZIP 第 `idx` 个条目内容（解压到内存）。
    ///
    /// 条目损坏或加密时返回错误。
    fn read_entry(
        archive: &mut ZipArchive<File>,
        idx: usize,
    ) -> Result<Vec<u8>, Box<dyn std::error::Error + Send + Sync>> {
        let mut entry = archive.by_index(idx)?;
        let mut buf = Vec::new();
        entry.read_to_end(&mut buf)?;
        Ok(buf)
    }
}

impl VolumeIOReadHandle for ZipReader {
    fn read_page(&self, page: usize) -> Result<PageData, AppError> {
        let idx = *self
            .pages
            .get(page)
            .ok_or_else(|| AppError::BadRequest(format!("Page {} out of range", page)))?;
        let mut archive = self.archive.lock().unwrap();
        let bytes = Self::read_entry(&mut archive, idx)
            .map_err(|e| AppError::Internal(format!("zip read failed (page {}): {}", page, e)))?;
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
            let idx = self.pages[page];
            let bytes = Self::read_entry(&mut archive, idx).map_err(|e| {
                AppError::Internal(format!("zip read failed (page {}): {}", page, e))
            })?;
            result.push(decode_page(page, bytes)?);
        }
        Ok(result)
    }
}
