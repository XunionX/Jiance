// Copyright 2026 Arayuz
// SPDX-License-Identifier: AGPL-3.0-only

//! 目录浏览公共辅助：读取指定路径下的非隐藏子目录并规范化。
//!
//! 能力：
//! - 读取非隐藏子目录并规范化
//! - 隐藏项过滤（经平台抽象 `is_hidden`）+ natord 自然排序
//! - 根路径列表（Windows 枚举存在的盘符，Unix 为空）
//! - 默认起始路径解析（当前工作目录，取不到时回落平台默认路径）

use std::path::Path;

use crate::error::AppError;
use crate::models::browse::{BrowseResult, DirEntry};
use crate::platform;

/// 列出指定路径下所有非隐藏子目录。
///
/// - `path` 缺省时使用默认起始路径
/// - 路径不存在 / 权限不足 / 规范化失败 → `AppError::BadRequest`
/// - 单个条目无法读取元数据时跳过（不中断整体）
/// - 返回结果为自然排序
pub async fn list_directory(path: Option<&str>) -> Result<BrowseResult, AppError> {
    let raw = path.map(str::to_string).unwrap_or_else(default_path);
    let canonical = Path::new(&raw)
        .canonicalize()
        .map_err(|e| AppError::BadRequest(format!("无法访问路径: {}", e)))?;

    let parent_path = canonical.parent().map(|p| {
        p.to_string_lossy().to_string()
    });

    let mut read_dir = tokio::fs::read_dir(&canonical)
        .await
        .map_err(|e| AppError::BadRequest(format!("无法读取目录: {}", e)))?;

    let mut entries = Vec::new();
    while let Some(entry) = read_dir.next_entry().await.map_err(AppError::Io)? {
        match collect_entry(entry).await {
            Ok(Some(e)) => entries.push(e),
            Ok(None) => {}
            Err(e) => log::warn!("browse: skip entry: {}", e),
        }
    }

    entries.sort_by(|a, b| natord::compare(&a.name, &b.name));

    // 获取平台根路径列表，转换为 DirEntry
    let roots: Vec<DirEntry> = platform::list_roots()
        .into_iter()
        .map(|root| DirEntry {
            name: root.name,
            path: root.path,
        })
        .collect();

    Ok(BrowseResult {
        current_path: canonical.to_string_lossy().to_string(),
        parent_path,
        entries,
        roots,
    })
}

/// 默认起始路径：当前进程工作目录，取不到时回落平台默认起始路径。
fn default_path() -> String {
    std::env::current_dir()
        .map(|p| p.to_string_lossy().to_string())
        .unwrap_or_else(|_| platform::default_start_path().to_string())
}

/// 读取单个目录条目并判定是否展示，返回 None 表示该条目不展示。
async fn collect_entry(entry: tokio::fs::DirEntry) -> Result<Option<DirEntry>, AppError> {
    let metadata = entry.metadata().await?;
    if !metadata.is_dir() {
        return Ok(None);
    }
    let path = entry.path();
    if platform::is_hidden(&path) {
        return Ok(None);
    }
    Ok(Some(DirEntry {
        name: entry.file_name().to_string_lossy().to_string(),
        path: path.to_string_lossy().to_string(),
    }))
}
