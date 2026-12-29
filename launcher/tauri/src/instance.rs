// Copyright 2026 Arayuz
// SPDX-License-Identifier: AGPL-3.0-only

//! 桌面壳实例发现的纯逻辑模块：发现接口常量、应答结构、应答解析与回环端口提取。
//! 不依赖平台专属设施，可在任意平台编译与单元测试。
//!
//! 能力：
//! - 实例应答解析：单行 JSON 应答解析为 [`InstanceAnswer`]
//! - 回环端口提取：解析应答地址列表，取回环地址的端口
//!
//! 契约：应答字段名即 JSON 键名 `addresses` / `data_dir`；发现接口设计见
//! `docs/后端启动.md`，桌面壳启动复用行为见 `docs/桌面特殊功能.md`。

/// 实例发现接口的 UDP 端口。
pub const DISCOVERY_PORT: u16 = 40777;

/// 实例发现接口的固定查询包文本。
pub const DISCOVERY_QUERY: &str = "jiance-instance-query";

/// 单个后端实例对发现查询的应答。
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct InstanceAnswer {
    /// 本实例可访问地址的完整列表，每项为 `ip:port`
    pub addresses: Vec<String>,
    /// 本实例所属数据目录的规范化绝对路径
    pub data_dir: String,
}

/// 解析单条应答报文：单行 JSON 解析为 [`InstanceAnswer`]；非 JSON、缺字段或字段类型不符
/// 返回 `None`。
pub fn parse_answer(line: &str) -> Option<InstanceAnswer> {
    let value: serde_json::Value = serde_json::from_str(line).ok()?;
    let addresses = value
        .get("addresses")?
        .as_array()?
        .iter()
        .map(|addr| addr.as_str().map(str::to_owned))
        .collect::<Option<Vec<String>>>()?;
    let data_dir = value.get("data_dir")?.as_str()?.to_owned();
    Some(InstanceAnswer {
        addresses,
        data_dir,
    })
}

/// 在应答地址列表中取回环地址的端口；无回环地址或端口非法
/// （地址不可解析、端口为 0）返回 `None`。
pub fn loopback_port(addresses: &[String]) -> Option<u16> {
    addresses.iter().find_map(|addr| {
        let addr = addr.parse::<std::net::SocketAddr>().ok()?;
        let port = addr.port();
        (addr.ip().is_loopback() && port != 0).then_some(port)
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    mod parse_answer {
        use super::*;

        #[test]
        fn valid_answer_parses() {
            let line = r#"{"addresses":["127.0.0.1:28100","192.168.1.10:28100"],"data_dir":"C:\\data\\jiance"}"#;

            let answer = parse_answer(line).unwrap();

            assert_eq!(
                answer.addresses,
                vec![
                    "127.0.0.1:28100".to_owned(),
                    "192.168.1.10:28100".to_owned()
                ]
            );
            assert_eq!(answer.data_dir, r"C:\data\jiance");
        }

        #[test]
        fn non_json_gives_none() {
            assert_eq!(parse_answer("jiance-instance-query"), None);
            assert_eq!(parse_answer(""), None);
        }

        #[test]
        fn missing_field_gives_none() {
            assert_eq!(
                parse_answer(r#"{"addresses":["127.0.0.1:28100"]}"#),
                None
            );
            assert_eq!(parse_answer(r#"{"data_dir":"C:\\data\\jiance"}"#), None);
        }

        #[test]
        fn wrong_field_type_gives_none() {
            assert_eq!(
                parse_answer(r#"{"addresses":"127.0.0.1:28100","data_dir":"C:\\data\\jiance"}"#),
                None
            );
            assert_eq!(
                parse_answer(r#"{"addresses":[28100],"data_dir":"C:\\data\\jiance"}"#),
                None
            );
            assert_eq!(
                parse_answer(r#"{"addresses":["127.0.0.1:28100"],"data_dir":1}"#),
                None
            );
        }
    }

    mod loopback_port {
        use super::*;

        #[test]
        fn picks_loopback_port() {
            let addresses = vec![
                "192.168.1.10:28100".to_owned(),
                "127.0.0.1:28100".to_owned(),
            ];
            let other_loopback = vec![
                "192.168.1.10:28100".to_owned(),
                "127.0.0.2:28100".to_owned(),
            ];

            assert_eq!(loopback_port(&addresses), Some(28100));
            assert_eq!(loopback_port(&other_loopback), Some(28100));
        }

        #[test]
        fn no_loopback_entry_gives_none() {
            let addresses = vec![
                "192.168.1.10:28100".to_owned(),
                "10.0.0.5:28100".to_owned(),
            ];

            assert_eq!(loopback_port(&addresses), None);
            assert_eq!(loopback_port(&[]), None);
        }

        #[test]
        fn invalid_port_gives_none() {
            for addr in [
                "127.0.0.1:abc",
                "127.0.0.1:",
                "127.0.0.1:70000",
                "127.0.0.1:0",
                "127.0.0.1",
            ] {
                assert_eq!(
                    loopback_port(&[addr.to_owned()]),
                    None,
                    "应拒绝非法回环端口 {addr}"
                );
            }
        }
    }
}
