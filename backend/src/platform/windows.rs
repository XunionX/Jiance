// Copyright 2026 Arayuz
// SPDX-License-Identifier: AGPL-3.0-only

//! Windows 平台实现（`#[cfg(windows)]` 目标编译）。
//!
//! 能力：
//! - 默认起始路径 `C:\`
//! - 根路径枚举（A:\~Z:\ 中存在的盘符）
//! - 隐藏文件判定（调用 `GetFileAttributes` 检查 `FILE_ATTRIBUTE_HIDDEN`）
//! - 本机 IPv4 地址枚举（`GetAdaptersAddresses`）
//! - 实例发现 UDP 监听（地址复用绑定共享端口）与回环广播查询

use std::io;
use std::net::{Ipv4Addr, SocketAddr, SocketAddrV4, UdpSocket};
use std::os::windows::fs::MetadataExt;
use std::path::Path;
use std::time::{Duration, Instant};

use socket2::{Domain, Protocol, Socket, Type};
use windows_sys::Win32::Foundation::{ERROR_BUFFER_OVERFLOW, NO_ERROR};
use windows_sys::Win32::NetworkManagement::IpHelper::{
    GetAdaptersAddresses, IP_ADAPTER_ADDRESSES_LH,
};
use windows_sys::Win32::Networking::WinSock::{AF_INET, SOCKADDR_IN};

use super::RootEntry;
use crate::models::instance::DISCOVERY_PORT;

/// 目录浏览的默认起始路径：Windows 为 `C:\`。
pub fn default_start_path() -> &'static str {
    "C:\\"
}

/// 枚举 Windows 所有可用驱动器号（A:\ ~ Z:\）。
///
/// 仅返回实际存在（盘符可访问）的根路径，`name` 为去尾反斜杠的 `C:` 格式，
/// `path` 为 `C:\` 格式。
pub fn list_roots() -> Vec<RootEntry> {
    let mut roots = Vec::new();
    for letter in 'A'..='Z' {
        let path = format!("{}:\\", letter);
        if Path::new(&path).exists() {
            roots.push(RootEntry {
                name: format!("{}:", letter),
                path,
            });
        }
    }
    roots
}

/// 判定文件是否隐藏：通过文件属性检查 `FILE_ATTRIBUTE_HIDDEN` 标志。
pub fn is_hidden(path: &Path) -> bool {
    path.metadata()
        .map(|m| m.file_attributes() & 0x2 != 0)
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
    let mut buffer_len: u32 = 16 * 1024;
    loop {
        let mut buffer = vec![0u8; buffer_len as usize];
        // SAFETY: `buffer` 可写长度即传入的 `buffer_len`；长度不足时系统返回
        // `ERROR_BUFFER_OVERFLOW` 并回填所需长度，不写入越界。
        let result = unsafe {
            GetAdaptersAddresses(
                AF_INET as u32,
                0,
                std::ptr::null(),
                buffer.as_mut_ptr() as *mut IP_ADAPTER_ADDRESSES_LH,
                &mut buffer_len,
            )
        };
        if result == ERROR_BUFFER_OVERFLOW {
            continue;
        }
        if result != NO_ERROR {
            return addresses;
        }
        // SAFETY: `GetAdaptersAddresses` 成功时 `buffer` 内是以 `Next` 相连的适配器表，
        // 指针均指向 `buffer` 内的有效数据。
        unsafe {
            let mut adapter = buffer.as_ptr() as *const IP_ADAPTER_ADDRESSES_LH;
            while !adapter.is_null() {
                let mut unicast = (*adapter).FirstUnicastAddress;
                while !unicast.is_null() {
                    let sockaddr = (*unicast).Address.lpSockaddr;
                    if !sockaddr.is_null() && (*sockaddr).sa_family == AF_INET {
                        let sockaddr_in = &*(sockaddr as *const SOCKADDR_IN);
                        let octets = sockaddr_in.sin_addr.S_un.S_addr.to_ne_bytes();
                        let ip = Ipv4Addr::new(octets[0], octets[1], octets[2], octets[3]);
                        if !addresses.contains(&ip) {
                            addresses.push(ip);
                        }
                    }
                    unicast = (*unicast).Next;
                }
                adapter = (*adapter).Next;
            }
        }
        return addresses;
    }
}
