// Copyright 2026 Arayuz
// SPDX-License-Identifier: AGPL-3.0-only

//! 实例发现查询工具。
//!
//! 能力：
//! - 本机实例发现查询：向回环广播地址发送固定查询包并收集、解析应答
//!
//! 边界：只返回解析成功的应答列表，不比较 `data_dir`、不做判定。

use std::time::Duration;

use crate::models::instance::{InstanceAnswer, DISCOVERY_QUERY};
use crate::platform;

/// 本机查询的应答收集窗口。
const COLLECT_WINDOW: Duration = Duration::from_millis(300);

/// 向本机所有在跑后端实例发起实例发现查询，返回收集窗口内解析成功的应答列表。
///
/// 无应答、超时或应答解析失败视为没有应答。
pub fn query() -> Vec<InstanceAnswer> {
    platform::broadcast_loopback_query(DISCOVERY_QUERY.as_bytes(), COLLECT_WINDOW)
        .iter()
        .filter_map(|(packet, _)| parse_answer(packet))
        .collect()
}

/// 解析单条应答报文：UTF-8 单行 JSON 解析为 [`InstanceAnswer`]，失败返回 `None`。
fn parse_answer(packet: &[u8]) -> Option<InstanceAnswer> {
    let line = std::str::from_utf8(packet).ok()?;
    serde_json::from_str(line).ok()
}

#[cfg(test)]
mod tests {
    use super::*;

    mod parse_answer {
        use super::*;

        #[test]
        fn valid_answer_parses() {
            let packet =
                br#"{"addresses":["127.0.0.1:8080"],"data_dir":"/data/jiance","pid":12345}"#;

            let answer = parse_answer(packet).unwrap();

            assert_eq!(answer.addresses, vec!["127.0.0.1:8080"]);
            assert_eq!(answer.data_dir, "/data/jiance");
            assert_eq!(answer.pid, 12345);
        }

        #[test]
        fn invalid_json_gives_none() {
            assert_eq!(parse_answer(b"jiance-instance-query"), None);
        }

        #[test]
        fn missing_field_gives_none() {
            assert_eq!(parse_answer(br#"{"addresses":["127.0.0.1:8080"]}"#), None);
        }

        #[test]
        fn non_utf8_gives_none() {
            assert_eq!(parse_answer(&[0xff, 0xfe]), None);
        }
    }
}
