// Copyright 2026 Arayuz
// SPDX-License-Identifier: AGPL-3.0-only

//! 卷读取实现：按页号读取卷内图片并解码。
//!
//! 能力：
//! - 单页读取
//! - 闭区间范围读取
//!
//! 契约：
//! - 页集合取图片：folder 按目录树取图片、按相对路径自然排序；容器卷按条目名自然排序
//! - 构造时建立页索引，读取按索引取页
//! - 单页读取的页号越界为参数错误；区间读取由调用方保证起止有序，起始页越界返回空列表、
//!   超出卷末按可用页截断；调用方无需预先取得页数

use std::io::Cursor;
use std::path::Path;
use std::sync::Arc;

use image::{ImageFormat, ImageReader};

use crate::error::AppError;
use crate::models::volume::PageData;
use crate::models::volume_kind::VolumeKind;

/// 有界内存读取：只接受单页或闭区间页范围，内存中不持有整卷页数据。
#[cfg_attr(test, mockall::automock)]
pub(crate) trait VolumeIOReadHandle: Send + Sync {
    /// 读取单页；`page` 为卷内 0 基页号。页号越界（按实现自身页索引判定）返回
    /// `AppError::BadRequest`。
    fn read_page(&self, page: usize) -> Result<PageData, AppError>;

    /// 按闭区间读取一段页范围，按页号升序返回。
    ///
    /// 调用方保证 `start <= end`；起始页越界返回空列表；`end` 超出卷末时按可用页截断，
    /// 返回页数少于请求页数即到达末尾。
    fn read_pages(&self, start: usize, end: usize) -> Result<Vec<PageData>, AppError>;
}

/// 解码单页图片字节为 [`PageData`]；`page_index` 为该页在卷内的 0 基页序，随数据一并返回。
///
/// 解码 / 取尺寸失败返回 `AppError::Internal`，错误信息带页号以便定位。
pub(super) fn decode_page(page_index: usize, bytes: Vec<u8>) -> Result<PageData, AppError> {
    let reader = ImageReader::new(Cursor::new(&bytes))
        .with_guessed_format()
        .map_err(|e| AppError::Internal(format!("decode failed (page {}): {}", page_index, e)))?;
    let mime = match reader.format() {
        Some(ImageFormat::Png) => "image/png",
        Some(ImageFormat::Jpeg) => "image/jpeg",
        Some(ImageFormat::Gif) => "image/gif",
        Some(ImageFormat::WebP) => "image/webp",
        _ => "image/jpeg",
    };
    let (width, height) = reader.into_dimensions().map_err(|e| {
        AppError::Internal(format!("dimensions failed (page {}): {}", page_index, e))
    })?;
    Ok(PageData {
        page_index,
        bytes,
        mime,
        width,
        height,
    })
}

/// 按卷类型构造读取实现。分支穷尽由编译器强制。
pub(crate) fn open(kind: VolumeKind, path: &Path) -> Result<Arc<dyn VolumeIOReadHandle>, AppError> {
    let reader: Arc<dyn VolumeIOReadHandle> = match kind {
        VolumeKind::Folder => Arc::new(folder::FolderReader::open(path)),
        VolumeKind::Zip => Arc::new(zip::ZipReader::open(path)?),
        VolumeKind::SevenZ => Arc::new(sevenz::SevenZReader::open(path)?),
        VolumeKind::Rar => Arc::new(rar::RarReader::open(path)?),
    };
    Ok(reader)
}

pub(super) mod folder;
pub(super) mod rar;
pub(super) mod sevenz;
pub(super) mod zip;
