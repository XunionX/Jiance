// Copyright 2026 Arayuz
// SPDX-License-Identifier: AGPL-3.0-only

//! 7z 卷的读取：按页解压包内图片条目。

use std::fs::File;
use std::io::{Seek, SeekFrom};
use std::path::Path;
use std::sync::Mutex;

use sevenz_rust::{Password, SevenZReader as SevenZArchiveReader};

use crate::error::AppError;
use crate::models::volume::PageData;

use super::{decode_page, VolumeIOReadHandle};

pub(crate) struct SevenZReader {
    file: Mutex<File>,
    len: u64,
    /// 页号 → 有流条目序号；页序按文件名自然排序确定。
    pages: Vec<usize>,
}

impl SevenZReader {
    /// 打开 7z 压缩包，按页解压到内存。
    ///
    /// 打开时解析归档一次，页索引记录图片条目在「有流条目」中的序号，按文件名自然排序；
    /// 不持有归档，每次读取从文件头重新解析。文件打不开或归档解析失败返回 `AppError::Internal`。
    pub(crate) fn open(path: &Path) -> Result<Self, AppError> {
        let mut file = File::open(path)
            .map_err(|e| AppError::Internal(format!("Cannot open 7z {:?}: {}", path, e)))?;
        let len = file
            .metadata()
            .map_err(|e| AppError::Internal(format!("Cannot open 7z {:?}: {}", path, e)))?
            .len();
        let archive = sevenz_rust::Archive::read(&mut file, len, &[])
            .map_err(|e| AppError::Internal(format!("Cannot parse 7z {:?}: {}", path, e)))?;
        let mut entries: Vec<(usize, &str)> = Vec::new();
        let mut ordinal = 0;
        for entry in &archive.files {
            if !entry.has_stream() {
                continue;
            }
            if super::super::is_image_filename(&entry.name) {
                entries.push((ordinal, entry.name.as_str()));
            }
            ordinal += 1;
        }
        entries.sort_by(|(_, a), (_, b)| natord::compare(a, b));
        let pages = entries.into_iter().map(|(ordinal, _)| ordinal).collect();
        Ok(Self {
            file: Mutex::new(file),
            len,
            pages,
        })
    }
}

impl VolumeIOReadHandle for SevenZReader {
    fn read_page(&self, page: usize) -> Result<PageData, AppError> {
        let target = *self
            .pages
            .get(page)
            .ok_or_else(|| AppError::BadRequest(format!("Page {} out of range", page)))?;
        let mut file = self.file.lock().unwrap();
        file.seek(SeekFrom::Start(0))
            .map_err(|e| AppError::Internal(format!("7z read failed (page {}): {}", page, e)))?;
        let mut reader = SevenZArchiveReader::new(&mut *file, self.len, Password::from(""))
            .map_err(|e| AppError::Internal(format!("7z read failed (page {}): {}", page, e)))?;

        // 页索引记录的是有流条目序号：遍历到该序号即读出，之前的有流条目读空丢弃
        let mut seen = 0;
        let mut captured: Option<Vec<u8>> = None;
        reader
            .for_each_entries(|entry, stream| {
                if !entry.has_stream() {
                    return Ok(true);
                }
                if seen == target {
                    let mut bytes = Vec::new();
                    stream
                        .read_to_end(&mut bytes)
                        .map_err(sevenz_rust::Error::io)?;
                    captured = Some(bytes);
                    return Ok(false);
                }
                // 非目标条目读空丢弃；同一 solid 流内后续条目依赖当前位置连续
                std::io::copy(stream, &mut std::io::sink()).map_err(sevenz_rust::Error::io)?;
                seen += 1;
                Ok(true)
            })
            .map_err(|e| AppError::Internal(format!("7z read failed (page {}): {}", page, e)))?;

        let bytes = captured.ok_or_else(|| {
            AppError::Internal(format!(
                "7z read failed (page {}): 7z entry not found",
                page
            ))
        })?;
        decode_page(page, bytes)
    }

    fn read_pages(&self, start: usize, end: usize) -> Result<Vec<PageData>, AppError> {
        if start >= self.pages.len() {
            return Ok(Vec::new());
        }
        let end = end.min(self.pages.len() - 1);
        let mut file = self.file.lock().unwrap();
        file.seek(SeekFrom::Start(0)).map_err(|e| {
            AppError::Internal(format!("7z read failed (pages {}-{}): {}", start, end, e))
        })?;
        let mut reader = SevenZArchiveReader::new(&mut *file, self.len, Password::from(""))
            .map_err(|e| {
                AppError::Internal(format!("7z read failed (pages {}-{}): {}", start, end, e))
            })?;

        // 目标为（有流条目序号，页号），按序号升序后遍历中指针前移匹配；输出仍按页序
        let mut targets: Vec<(usize, usize)> = (start..=end)
            .map(|page| (self.pages[page], page))
            .collect();
        targets.sort_by_key(|&(ordinal, _)| ordinal);

        let mut captured: Vec<Option<Vec<u8>>> = (start..=end).map(|_| None).collect();
        let mut next = 0;
        let mut seen = 0;
        reader
            .for_each_entries(|entry, stream| {
                if !entry.has_stream() {
                    return Ok(true);
                }
                if next < targets.len() && seen == targets[next].0 {
                    let page = targets[next].1;
                    let mut bytes = Vec::new();
                    stream
                        .read_to_end(&mut bytes)
                        .map_err(sevenz_rust::Error::io)?;
                    captured[page - start] = Some(bytes);
                    next += 1;
                } else {
                    // 非目标条目读空丢弃；同一 solid 流内后续条目依赖当前位置连续
                    std::io::copy(stream, &mut std::io::sink()).map_err(sevenz_rust::Error::io)?;
                }
                seen += 1;
                Ok(next < targets.len())
            })
            .map_err(|e| {
                AppError::Internal(format!("7z read failed (pages {}-{}): {}", start, end, e))
            })?;

        captured
            .into_iter()
            .enumerate()
            .map(|(offset, bytes)| {
                let page = start + offset;
                let bytes = bytes.ok_or_else(|| {
                    AppError::Internal(format!(
                        "7z read failed (pages {}-{}): 7z entry not found",
                        start, end
                    ))
                })?;
                decode_page(page, bytes)
            })
            .collect()
    }
}
