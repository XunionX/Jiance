// Copyright 2026 Arayuz
// SPDX-License-Identifier: AGPL-3.0-only

//! 缓存生成用的压缩包图片导出。
//!
//! 能力：
//! - 导出契约：解压后总大小读取与整卷图片导出
//! - 按卷类型构造 ZIP / 7Z / RAR 导出实现
//!
//! 边界：导出实现在构造时打开归档并持有句柄，方法复用句柄；整包解压到目标目录后只保留图片；folder 卷不提供导出。

mod rar;
mod sevenz;
mod zip;

use std::path::{Path, PathBuf};
use std::sync::Arc;

use crate::error::AppError;
use crate::models::volume_kind::VolumeKind;

/// 整卷图片导出与解压前大小读取。
pub(super) trait VolumeIOExportHandle: Send + Sync {
    /// 卷内全部文件条目的解压后总大小：未压缩大小合计，不筛选图片、不读取条目内容。
    /// 只读元数据，不解压；不可得返回 `AppError::Internal`。
    fn decompressed_size(&self) -> Result<u64, AppError>;

    /// 一次调用把包内图片导出到 `target_root`；过程中不回报中间进度。
    /// 解压 / 删除 / 写盘失败返回 `AppError::Internal`，已写内容由调用方清理。
    fn export_images(&self, target_root: &Path) -> Result<(), AppError>;
}

/// ZIP / 7Z / RAR 构造导出实现；构造时打开归档，其余卷类型（含 folder）不支持导出，统一返回错误。
pub(super) fn open(
    kind: VolumeKind,
    path: PathBuf,
) -> Result<Arc<dyn VolumeIOExportHandle>, AppError> {
    match kind {
        VolumeKind::Zip => Ok(Arc::new(zip::ZipExport::open(&path)?)),
        VolumeKind::SevenZ => Ok(Arc::new(sevenz::SevenZExport::open(&path)?)),
        VolumeKind::Rar => Ok(Arc::new(rar::RarExport::open(&path)?)),
        _ => Err(AppError::Internal(format!(
            "volume kind {:?} does not support export: {:?}",
            kind, path
        ))),
    }
}
