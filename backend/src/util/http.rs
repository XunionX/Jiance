// Copyright 2026 Arayuz
// SPDX-License-Identifier: AGPL-3.0-only

//! HTTP 传输：发起 GET 与 `Content-Range` 解析。
//!
//! 能力：
//! - 发起 GET 请求，按已写入字节数请求续传（`Range`）
//! - 从 `Content-Range` 响应头解析文件总字节数

/// 发起一次 GET。
///
/// `resume_from` 为已写入字节数：`Some(n)` 时请求带 `Range: bytes=<n>-`，`None` 时从头取。
pub async fn get(
    client: &reqwest::Client,
    url: &str,
    resume_from: Option<u64>,
) -> Result<reqwest::Response, reqwest::Error> {
    let mut request = client.get(url);
    if let Some(resume_from) = resume_from {
        request = request.header(reqwest::header::RANGE, format!("bytes={resume_from}-"));
    }
    request.send().await
}

/// 从 `Content-Range` 响应头值（形如 `bytes 100-999/1000`）解析文件总字节数。
pub fn content_range_total(header_value: &str) -> Option<u64> {
    header_value.rsplit('/').next()?.trim().parse::<u64>().ok()
}

#[cfg(test)]
mod tests {
    use super::*;

    mod content_range {
        use super::*;

        /// 正常：从 `Content-Range` 头值解析文件总字节数。
        #[test]
        fn content_range_total_parsed_from_header_value() {
            assert_eq!(content_range_total("bytes 100-999/1000"), Some(1000));
            assert_eq!(content_range_total("bytes 0-0/1"), Some(1));
        }

        /// 异常：缺总长或格式非法 → 解析不出。
        #[test]
        fn content_range_total_none_for_malformed_value() {
            assert_eq!(content_range_total("bytes 0-99/*"), None);
            assert_eq!(content_range_total("garbage"), None);
        }
    }
}
