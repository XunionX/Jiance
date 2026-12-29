// Copyright 2026 Arayuz
// SPDX-License-Identifier: AGPL-3.0-only

//! Unix 平台实现（非 Windows 目标编译）。
//!
//! 能力：
//! - 默认起始路径 `/`
//! - 根路径枚举（Unix 无盘符切换，返回空列表）
//! - 隐藏文件判定（文件名以 `.` 开头）
//! - 本机 IPv4 地址枚举（`getifaddrs`）
//! - 实例发现 UDP 监听（地址复用绑定共享端口）与回环广播查询

use std::io;
use std::net::{Ipv4Addr, SocketAddr, SocketAddrV4, UdpSocket};
use std::path::Path;
use std::time::{Duration, Instant};

use socket2::{Domain, Protocol, Socket, Type};

use super::RootEntry;
use crate::models::instance::DISCOVERY_PORT;

/// 目录浏览的默认起始路径：Unix 为 `/`。
pub fn default_start_path() -> &'static str {
    "/"
}

/// Unix 只有单一根路径 `/`，无需盘符切换，返回空列表。
pub fn list_roots() -> Vec<RootEntry> {
    vec![]
}

/// 判定文件是否隐藏：文件名以 `.` 开头即视为隐藏。
pub fn is_hidden(path: &Path) -> bool {
    path.file_name()
        .map(|n| n.to_string_lossy().starts_with('.'))
        .unwrap_or(false)
}

/// 实例发现 UDP 监听 socket。
///
/// 绑定共享端口并开启地址复用：同机多个后端实例共用该端口，广播报文送达每个实例。
pub struct DiscoveryListener {
    socket: UdpSocket,
}

impl DiscoveryListener {
    fn new(socket: UdpSocket) -> Self {
        Self { socket }
    }

    /// 阻塞接收一个 UDP 报文，返回报文字节与来源地址。
    pub fn recv_from(&self) -> io::Result<(Vec<u8>, SocketAddr)> {
        let mut buffer = vec![0u8; 2048];
        let (len, peer) = self.socket.recv_from(&mut buffer)?;
        buffer.truncate(len);
        Ok((buffer, peer))
    }

    /// 向 `peer` 单播发送报文，返回发送的字节数。
    pub fn send_to(&self, data: &[u8], peer: SocketAddr) -> io::Result<usize> {
        self.socket.send_to(data, peer)
    }
}

/// 绑定实例发现监听：UDP `0.0.0.0:40777`，开启地址复用（`SO_REUSEADDR`），
/// 允许同机多个后端实例同时绑定该端口。
pub fn bind_discovery_listener() -> io::Result<DiscoveryListener> {
    let socket = Socket::new(Domain::IPV4, Type::DGRAM, Some(Protocol::UDP))?;
    socket.set_reuse_address(true)?;
    socket.bind(&SocketAddrV4::new(Ipv4Addr::UNSPECIFIED, DISCOVERY_PORT).into())?;
    let socket: UdpSocket = socket.into();
    Ok(DiscoveryListener::new(socket))
}

/// 向回环广播地址 `127.255.255.255:40777` 发送一次查询包，并在 `timeout` 内收集
/// 所有到达的应答报文。
///
/// 返回（报文字节，来源地址）列表；发送失败或无应答返回空列表。
pub fn broadcast_loopback_query(payload: &[u8], timeout: Duration) -> Vec<(Vec<u8>, SocketAddr)> {
    let Ok(socket) = UdpSocket::bind(SocketAddrV4::new(Ipv4Addr::UNSPECIFIED, 0)) else {
        return Vec::new();
    };
    if socket.set_broadcast(true).is_err() {
        return Vec::new();
    }
    let target = SocketAddrV4::new(Ipv4Addr::new(127, 255, 255, 255), DISCOVERY_PORT);
    if socket.send_to(payload, target).is_err() {
        return Vec::new();
    }

    let deadline = Instant::now() + timeout;
    let mut replies = Vec::new();
    let mut buffer = vec![0u8; 2048];
    while let Some(remaining) = deadline.checked_duration_since(Instant::now()) {
        if remaining.is_zero() {
            break;
        }
        if socket.set_read_timeout(Some(remaining)).is_err() {
            break;
        }
        match socket.recv_from(&mut buffer) {
            Ok((len, peer)) => replies.push((buffer[..len].to_vec(), peer)),
            Err(_) => break,
        }
    }
    replies
}

/// 本机 IPv4 地址组：回环 `127.0.0.1` 与各网卡的 IPv4 地址，去重。
///
/// 枚举失败时返回已得到的部分，不 panic。
pub fn local_ipv4_addresses() -> Vec<Ipv4Addr> {
    let mut addresses = vec![Ipv4Addr::LOCALHOST];
    // SAFETY: `getifaddrs` 成功时 `list` 指向由 `freeifaddrs` 释放的链表，失败时不解引用；
    // 链表节点仅在调用 `freeifaddrs` 前访问。
    unsafe {
        let mut list: *mut libc::ifaddrs = std::ptr::null_mut();
        if libc::getifaddrs(&mut list) != 0 {
            return addresses;
        }
        let mut cursor = list;
        while !cursor.is_null() {
            let interface = &*cursor;
            if !interface.ifa_addr.is_null() {
                let sockaddr = &*interface.ifa_addr;
                if sockaddr.sa_family == libc::AF_INET as libc::sa_family_t {
                    let sockaddr_in = &*(interface.ifa_addr as *const libc::sockaddr_in);
                    let ip = Ipv4Addr::from(u32::from_be(sockaddr_in.sin_addr.s_addr));
                    if !addresses.contains(&ip) {
                        addresses.push(ip);
                    }
                }
            }
            cursor = interface.ifa_next;
        }
        libc::freeifaddrs(list);
    }
    addresses
}

#[cfg(test)]
mod is_hidden {
    use super::*;

    #[test]
    fn dot_prefix_is_hidden() {
        assert!(is_hidden(Path::new("/tmp/.hidden")));
    }

    #[test]
    fn normal_not_hidden() {
        assert!(!is_hidden(Path::new("/tmp/visible")));
    }

    #[test]
    fn root_not_hidden() {
        assert!(!is_hidden(Path::new("/")));
    }
}
