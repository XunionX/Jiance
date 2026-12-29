// Copyright 2026 Arayuz
// SPDX-License-Identifier: AGPL-3.0-only

//! 实例发现的共享数据结构与常量。
//!
//! 能力：
//! - 发现接口端口与查询包常量
//! - 实例应答数据结构（[`InstanceAnswer`]）
//!
//! 契约：应答以单行 JSON 发送，字段名即 JSON 键名 `addresses` / `data_dir` / `pid`；行为设计见
//! `docs/后端启动.md`。

use serde::{Deserialize, Serialize};

/// 实例发现接口的 UDP 端口。
pub const DISCOVERY_PORT: u16 = 40777;

/// 实例发现接口的固定查询包文本。
pub const DISCOVERY_QUERY: &str = "jiance-instance-query";

/// 单个后端实例对发现查询的应答。
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct InstanceAnswer {
    /// 本实例可访问地址的完整列表，每项为 `ip:port`；含本机回环地址与各网卡地址
    pub addresses: Vec<String>,
    /// 本实例所属数据目录的规范化绝对路径
    pub data_dir: String,
    /// 本实例进程号
    pub pid: u32,
}

#[cfg(test)]
mod tests {
    use super::*;

    mod instance_answer {
        use super::*;

        #[test]
        fn json_keys_and_round_trip() {
            let answer = InstanceAnswer {
                addresses: vec!["127.0.0.1:8080".to_owned(), "192.168.1.10:8080".to_owned()],
                data_dir: "/data/jiance".to_owned(),
                pid: 12345,
            };

            let line = serde_json::to_string(&answer).unwrap();
            let value: serde_json::Value = serde_json::from_str(&line).unwrap();
            assert_eq!(value["addresses"][0], "127.0.0.1:8080");
            assert_eq!(value["addresses"][1], "192.168.1.10:8080");
            assert_eq!(value["data_dir"], "/data/jiance");
            assert_eq!(value["pid"], 12345);

            let back: InstanceAnswer = serde_json::from_str(&line).unwrap();
            assert_eq!(back, answer);
        }
    }
}
