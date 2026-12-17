// Copyright 2026 Arayuz
// SPDX-License-Identifier: AGPL-3.0-only

//! 目录浏览契约：浏览查询参数与目录列表响应结构。
//!
//! 能力：
//! - 浏览查询参数（[`BrowseQuery`]：可选路径）
//! - 目录条目（[`DirEntry`]：显示名称与完整路径）
//! - 目录列表响应（[`BrowseResult`]：当前路径、父路径、子目录与根路径）

use serde::{Deserialize, Serialize};

/// 浏览查询参数；`path` 缺省时由目录浏览辅助取默认起始路径。
#[derive(Deserialize)]
pub struct BrowseQuery {
    /// 目标目录路径；缺省表示使用默认起始路径
    pub path: Option<String>,
}

/// 目录条目：显示名称与完整路径。
#[derive(Serialize)]
pub struct DirEntry {
    /// 目录显示名称
    pub name: String,
    /// 目录完整路径
    pub path: String,
}

/// 目录列表响应。
#[derive(Serialize)]
pub struct BrowseResult {
    /// 当前目录的规范化路径
    pub current_path: String,
    /// 父目录路径；无父目录时为 null
    pub parent_path: Option<String>,
    /// 当前目录下的非隐藏子目录（自然排序）
    pub entries: Vec<DirEntry>,
    /// 平台根路径列表（Unix 为空）
    pub roots: Vec<DirEntry>,
}
