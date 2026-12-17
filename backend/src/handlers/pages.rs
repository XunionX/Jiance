// Copyright 2026 Arayuz
// SPDX-License-Identifier: AGPL-3.0-only

use axum::extract::{Path, State};
use axum::http::{header, StatusCode};
use axum::response::{IntoResponse, Response};
use axum::Json;

use crate::error::AppError;
use crate::models::volume::{Access, PageBatchRequest, PageData};
use crate::services::volume::VolumeService;

pub async fn get_page(
    State(volumes): State<VolumeService>,
    Path((id, page)): Path<(i64, usize)>,
) -> Result<Response, AppError> {
    match volumes.get_page(id, page).await? {
        Access::Ready(data) => Ok((
            StatusCode::OK,
            [
                (header::CONTENT_TYPE, data.mime.to_string()),
                (header::CACHE_CONTROL, "max-age=86400".to_string()),
            ],
            data.bytes,
        )
            .into_response()),
        Access::Accepted { task_id } => Ok((
            StatusCode::ACCEPTED,
            Json(serde_json::json!({ "task_id": task_id })),
        )
            .into_response()),
    }
}

/// 200 响应为二进制分帧正文（帧格式见 `encode_page_batch`）；202 表示正在解压，
/// 任务成功后重试原请求。
pub async fn get_pages(
    State(volumes): State<VolumeService>,
    Path(id): Path<i64>,
    Json(req): Json<PageBatchRequest>,
) -> Result<Response, AppError> {
    if req.start > req.end {
        return Err(AppError::BadRequest(
            "start must not be greater than end".into(),
        ));
    }

    match volumes.get_pages(id, req.start, req.end).await? {
        Access::Ready(pages) => Ok((
            StatusCode::OK,
            [(header::CONTENT_TYPE, "application/octet-stream")],
            encode_page_batch(&pages),
        )
            .into_response()),
        Access::Accepted { task_id } => Ok((
            StatusCode::ACCEPTED,
            Json(serde_json::json!({ "task_id": task_id })),
        )
            .into_response()),
    }
}

pub async fn get_thumbnail(
    State(volumes): State<VolumeService>,
    Path((id, num)): Path<(i64, usize)>,
) -> Result<impl IntoResponse, AppError> {
    let bytes = volumes.get_thumbnail(id, num).await?;
    Ok((
        StatusCode::OK,
        [
            (header::CONTENT_TYPE, "image/jpeg"),
            (header::CACHE_CONTROL, "max-age=86400"),
        ],
        bytes,
    ))
}

/// 把一段页数据编码为二进制分帧：小端 u32 页数，随后逐页写小端 u32 页号、
/// 小端 u32 字节长度与原始字节。
///
/// 按入参顺序原样编码，不排序、不筛选；输出长度恰好为 `4 + Σ(8 + 每页字节长度)`。
fn encode_page_batch(pages: &[PageData]) -> Vec<u8> {
    let mut out = Vec::new();
    out.extend_from_slice(&(pages.len() as u32).to_le_bytes());
    for page in pages {
        out.extend_from_slice(&(page.page_index as u32).to_le_bytes());
        out.extend_from_slice(&(page.bytes.len() as u32).to_le_bytes());
        out.extend_from_slice(&page.bytes);
    }
    out
}

#[cfg(test)]
mod encode_page_batch {
    use super::*;

    #[test]
    fn empty_pages_encode_to_page_count_zero() {
        let encoded = encode_page_batch(&[]);
        assert_eq!(encoded.len(), 4);
        assert_eq!(encoded, 0u32.to_le_bytes());
    }

    #[test]
    fn pages_encode_in_input_order_with_le_headers() {
        let pages = vec![
            PageData {
                page_index: 3,
                bytes: vec![0xaa, 0xbb],
                mime: "image/png",
                width: 1,
                height: 1,
            },
            PageData {
                page_index: 1,
                bytes: vec![0xcc],
                mime: "image/jpeg",
                width: 1,
                height: 1,
            },
        ];
        let encoded = encode_page_batch(&pages);

        let mut expected = Vec::new();
        expected.extend_from_slice(&2u32.to_le_bytes());
        expected.extend_from_slice(&3u32.to_le_bytes());
        expected.extend_from_slice(&2u32.to_le_bytes());
        expected.extend_from_slice(&[0xaa, 0xbb]);
        expected.extend_from_slice(&1u32.to_le_bytes());
        expected.extend_from_slice(&1u32.to_le_bytes());
        expected.extend_from_slice(&[0xcc]);

        assert_eq!(encoded, expected);
    }
}
