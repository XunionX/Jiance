// Copyright 2026 Arayuz
// SPDX-License-Identifier: AGPL-3.0-only

use axum::body::Bytes;
use axum::extract::State;
use axum::Json;

use crate::error::AppError;
use crate::models::scan::{ScanMode, ScanRequest, ScanResult};
use crate::services::library::LibraryService;

pub async fn trigger_scan(
    State(library): State<LibraryService>,
    body: Bytes,
) -> Result<Json<ScanResult>, AppError> {
    let mode = parse_scan_mode(&body)?;
    let result = library.scan_all_roots(mode).await?;
    Ok(Json(result))
}

/// 解析扫描模式：空请求体视为缺省（完整扫描），取值非法返回 400。
fn parse_scan_mode(body: &[u8]) -> Result<ScanMode, AppError> {
    if body.is_empty() {
        return Ok(ScanMode::default());
    }
    let req: ScanRequest = serde_json::from_slice(body)
        .map_err(|e| AppError::BadRequest(format!("无效的扫描参数: {}", e)))?;
    Ok(req.mode)
}

#[cfg(test)]
mod parse_scan_mode {
    use super::*;

    #[test]
    fn empty_body_defaults_to_complete_scan() {
        assert_eq!(parse_scan_mode(b"").unwrap(), ScanMode::Complete);
    }

    #[test]
    fn body_without_mode_defaults_to_complete_scan() {
        assert_eq!(parse_scan_mode(b"{}").unwrap(), ScanMode::Complete);
    }

    #[test]
    fn explicit_modes_are_parsed() {
        assert_eq!(parse_scan_mode(br#"{"mode":"complete"}"#).unwrap(), ScanMode::Complete);
        assert_eq!(parse_scan_mode(br#"{"mode":"quick"}"#).unwrap(), ScanMode::Quick);
    }

    #[test]
    fn invalid_mode_is_rejected() {
        assert!(parse_scan_mode(br#"{"mode":"turbo"}"#).is_err());
        assert!(parse_scan_mode(b"not json").is_err());
    }
}
