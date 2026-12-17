// Copyright 2026 Arayuz
// SPDX-License-Identifier: AGPL-3.0-only

//! 字典域读取。
//!
//! 能力：
//! - 按域读取该域的可选项（按排序权重升序，并列按取值）
//!
//! 契约：域为固定取值，不从请求参数透传——接口面固定，库表不外露。

use sqlx::SqlitePool;

use crate::error::AppError;
use crate::models::dict::OptionItem;

/// 按域读取该域可选项，按 `sort_order` 升序（并列时按取值）返回；域为空返回空列表。
pub async fn read_domain(pool: &SqlitePool, domain: &str) -> Result<Vec<OptionItem>, AppError> {
    let rows: Vec<(String, String)> = sqlx::query_as(
        "SELECT name, label FROM dict WHERE domain = ? ORDER BY sort_order, name",
    )
    .bind(domain)
    .fetch_all(pool)
    .await?;
    Ok(rows
        .into_iter()
        .map(|(value, label)| OptionItem { value, label })
        .collect())
}
