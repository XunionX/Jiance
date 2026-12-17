// Copyright 2026 Arayuz
// SPDX-License-Identifier: AGPL-3.0-only

//! 卷元数据实现：提供卷的页数与内容清单。
//!
//! 能力：
//! - 页数
//! - 内容清单
//!
//! 契约：
//! - 只读，不修改卷内容
//! - 不建页索引
//! - 不提供页面字节
//! - 打开 / 清单读取失败返回可读原因文本

use std::path::Path;
use std::sync::Arc;

use crate::models::volume_kind::VolumeKind;

/// 元数据，只读。
#[cfg_attr(test, mockall::automock)]
pub(crate) trait VolumeIOHandle: Send + Sync {
    /// 卷的页数，即卷内图片条目数量。
    fn page_count(&self) -> i32;

    /// 卷内容清单：全部文件的（名称，大小），不区分图片（清单口径见 `io` 模块注释）。
    /// 复用已打开的句柄读取，压缩包不重新打开；清单读取失败（如目录已不可读）返回可读原因文本。
    fn listing(&self) -> Result<Vec<(String, u64)>, String>;
}

/// 按卷类型构造元数据实现，失败返回可读原因文本；分支穷尽由编译器强制。
pub(crate) fn open(kind: VolumeKind, path: &Path) -> Result<Arc<dyn VolumeIOHandle>, String> {
    match kind {
        VolumeKind::Folder => {
            Ok(Arc::new(folder::FolderMeta::open(path)) as Arc<dyn VolumeIOHandle>)
        }
        VolumeKind::Zip => zip::ZipMeta::open(path).map(|m| Arc::new(m) as Arc<dyn VolumeIOHandle>),
        VolumeKind::SevenZ => {
            sevenz::SevenZMeta::open(path).map(|m| Arc::new(m) as Arc<dyn VolumeIOHandle>)
        }
        VolumeKind::Rar => rar::RarMeta::open(path).map(|m| Arc::new(m) as Arc<dyn VolumeIOHandle>),
    }
}

pub(super) mod folder;
pub(super) mod rar;
pub(super) mod sevenz;
pub(super) mod zip;
