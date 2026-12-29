// Copyright 2026 Arayuz
// SPDX-License-Identifier: AGPL-3.0-only

//! 实例发现应答服务的实现。
//!
//! 注意：模块职责与对外契约见同模块入口 `mod.rs`。

use std::io;
use std::net::Ipv4Addr;
use std::path::PathBuf;
use std::thread;

use crate::models::instance::{InstanceAnswer, DISCOVERY_QUERY};
use crate::platform::{self, DiscoveryListener};

/// 实例发现服务：持有本实例数据目录，注册后应答实例发现查询。
pub struct InstanceService {
    data_dir: PathBuf,
}

impl InstanceService {
    /// 接收本实例数据目录；只持有依赖、不构造项目对象。
    pub(super) fn new(data_dir: PathBuf) -> Self {
        Self { data_dir }
    }

    /// 注册实例发现应答：生成本实例应答内容、绑定共享 UDP 端口并在后台线程循环应答。
    ///
    /// 失败（数据目录规范化失败或绑定失败）返回 `Err`；成功返回后后台线程持续应答
    /// 直至进程退出。
    pub fn register(&self, port: u16) -> Result<(), io::Error> {
        let data_dir = self
            .data_dir
            .canonicalize()?
            .into_os_string()
            .into_string()
            .map_err(|_| {
                io::Error::new(io::ErrorKind::InvalidData, "数据目录路径不是有效 UTF-8")
            })?;
        let answer = InstanceAnswer {
            addresses: build_addresses(&platform::local_ipv4_addresses(), port),
            data_dir,
        };
        let reply = serde_json::to_string(&answer).map_err(io::Error::other)?;
        let listener = platform::bind_discovery_listener()?;
        thread::spawn(move || answer_loop(&listener, &reply));
        Ok(())
    }
}

/// 本机地址组与 HTTP 端口拼成访问地址列表，每项 `ip:port`。
fn build_addresses(addresses: &[Ipv4Addr], port: u16) -> Vec<String> {
    addresses
        .iter()
        .map(|address| format!("{address}:{port}"))
        .collect()
}

/// 应答循环：收到等于固定查询包的报文即向来源地址单播应答，其余报文忽略。
fn answer_loop(listener: &DiscoveryListener, reply: &str) {
    loop {
        let Ok((packet, peer)) = listener.recv_from() else {
            continue;
        };
        if packet != DISCOVERY_QUERY.as_bytes() {
            continue;
        }
        let _ = listener.send_to(reply.as_bytes(), peer);
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    mod build_addresses {
        use super::*;

        #[test]
        fn joins_each_address_with_port() {
            let addresses = build_addresses(
                &[Ipv4Addr::LOCALHOST, Ipv4Addr::new(192, 168, 1, 10)],
                8080,
            );

            assert_eq!(addresses, vec!["127.0.0.1:8080", "192.168.1.10:8080"]);
        }

        #[test]
        fn empty_addresses_give_empty_list() {
            assert!(build_addresses(&[], 8080).is_empty());
        }
    }
}
