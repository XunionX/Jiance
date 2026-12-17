// Copyright 2026 Arayuz
// SPDX-License-Identifier: AGPL-3.0-only

//! 目录卷的读取：按页读取目录树中的图片文件。

use std::path::{Path, PathBuf};

use crate::error::AppError;
use crate::models::volume::PageData;

use super::{decode_page, VolumeIOReadHandle};

/// 目录卷读取句柄：页索引在构造时建立，读取按索引取文件。
pub(crate) struct FolderReader {
    pages: Vec<PathBuf>,
}

impl FolderReader {
    /// 打开目录卷：遍历一次目录树，按图片文件建立页索引。
    ///
    /// 图片判定按文件名后缀匹配（不区分大小写，含 `tif`/`tiff`）。页索引保存文件相对
    /// 卷根的路径、按相对路径自然排序，子目录中的页随目录层级参与排序；不展开目录
    /// 符号链接（防环），指向普通文件的符号链接按目标算页。建立后目录变化不影响已建立
    /// 的页集合；目录不可读时页索引为空、构造不失败，读取任何页都按越界返回参数错误。
    pub(crate) fn open(root: &Path) -> Self {
        let mut entries: Vec<(String, PathBuf)> = walkdir::WalkDir::new(root)
            .into_iter()
            .filter_map(|entry| entry.ok())
            .filter(|entry| entry.path().is_file())
            .filter(|entry| super::super::is_image_filename(&entry.file_name().to_string_lossy()))
            .filter_map(|entry| {
                let relative = entry
                    .path()
                    .strip_prefix(root)
                    .ok()?
                    .to_string_lossy()
                    .into_owned();
                Some((relative, entry.into_path()))
            })
            .collect();
        entries.sort_by(|(a, _), (b, _)| natord::compare(a, b));
        let pages = entries.into_iter().map(|(_, path)| path).collect();
        Self { pages }
    }
}

impl VolumeIOReadHandle for FolderReader {
    fn read_page(&self, page: usize) -> Result<PageData, AppError> {
        let path = self
            .pages
            .get(page)
            .ok_or_else(|| AppError::BadRequest(format!("Page {} out of range", page)))?;
        let bytes = std::fs::read(path).map_err(|e| {
            AppError::Internal(format!("folder read failed (page {}): {}", page, e))
        })?;
        decode_page(page, bytes)
    }

    fn read_pages(&self, start: usize, end: usize) -> Result<Vec<PageData>, AppError> {
        if start >= self.pages.len() {
            return Ok(Vec::new());
        }
        let end = end.min(self.pages.len() - 1);
        let mut result = Vec::with_capacity(end - start + 1);
        for (offset, path) in self.pages[start..=end].iter().enumerate() {
            let page = start + offset;
            let bytes = std::fs::read(path).map_err(|e| {
                AppError::Internal(format!("folder read failed (page {}): {}", page, e))
            })?;
            result.push(decode_page(page, bytes)?);
        }
        Ok(result)
    }
}
