// Copyright 2026 Arayuz
// SPDX-License-Identifier: AGPL-3.0-only

//! 库根的数据模型与响应结构。
//!
//! 能力：
//! - 库根响应结构（[`LibraryRoot`]：仅 id 与 path）
//! - 创建请求体类型（[`CreateLibraryRoot`]：path）
//!
//! 契约：`library_root` 表结构
//! - `id`（主键自增）、`path`（NOT NULL UNIQUE，库根目录绝对路径）
//! - `sort_order`（排序权重）、`created_at` / `updated_at`

use serde::{Deserialize, Serialize};
use sqlx::FromRow;

/// 库根的对外响应结构：仅 id 与 path。
#[derive(Debug, Clone, FromRow, Serialize)]
pub struct LibraryRoot {
    /// 库根 ID（主键）
    pub id: i64,
    /// 库根目录绝对路径
    pub path: String,
}

/// 创建库根的请求体：库根目录绝对路径。
#[derive(Debug, Deserialize)]
pub struct CreateLibraryRoot {
    pub path: String,
}

