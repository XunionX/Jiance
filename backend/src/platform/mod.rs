// Copyright 2026 Arayuz
// SPDX-License-Identifier: AGPL-3.0-only

//! 跨平台抽象：屏蔽 Unix / Windows 差异，按目标平台编译对应实现（unix.rs /
//! windows.rs）。
//!
//! 能力：
//! - 目录浏览的默认起始路径
//! - 可用根路径枚举
//! - 隐藏文件判定
//! - 本机 IPv4 地址枚举
//! - 实例发现 UDP 监听与回环广播查询

#[cfg_attr(target_os = "windows", path = "windows.rs")]
#[cfg_attr(not(target_os = "windows"), path = "unix.rs")]
mod platform_impl;

pub use platform_impl::{
    bind_discovery_listener, broadcast_loopback_query, default_start_path, is_hidden, list_roots,
    local_ipv4_addresses, DiscoveryListener,
};

/// 根路径条目，包含显示名称和完整路径
#[derive(Debug)]
pub struct RootEntry {
    pub name: String,
    pub path: String,
}
