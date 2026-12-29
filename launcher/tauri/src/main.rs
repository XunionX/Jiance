// Copyright 2026 Arayuz
// SPDX-License-Identifier: AGPL-3.0-only

//! 简册桌面壳（Windows 单 exe）：内嵌后端与前端产物，经 tauri 自定义 URI 协议承载
//! WebView 访问（壳进程零监听，不绑定任何 TCP 服务端口）、接管前端 localStorage
//! 落盘到数据目录、以全局键盘钩子实现音量转轮翻页。
//!
//! 能力：
//! - 平台门控入口：Windows 平台挂载 win_impl 运行桌面运行时（tauri 壳 / 后端子进程 /
//!   自定义协议处理器 / LL 钩子）
//! - 非 Windows 平台无桌面运行时（WebView2、LL 钩子均为 Windows 专属设施），仅编译
//!   纯逻辑模块（storage / logging / instance）供单元测试
#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

mod storage;

/// 桌面壳文件日志（纯逻辑，见 logging.rs；运行时接线在 win_impl）
#[cfg_attr(not(windows), allow(dead_code))]
mod logging;

/// 桌面壳实例发现（纯逻辑，见 instance.rs；运行时查询接线在 win_impl）
#[cfg_attr(not(windows), allow(dead_code))]
mod instance;

#[cfg(windows)]
mod win_impl;

fn main() {
    #[cfg(windows)]
    win_impl::run();

    // 非 Windows 平台无桌面运行时（WebView2 / LL 钩子均为 Windows 专属）；
    // 本平台仅为纯逻辑模块（storage.rs）提供编译与单元测试入口
    #[cfg(not(windows))]
    eprintln!("jiance-desktop: 桌面壳仅支持 Windows 运行，当前平台仅提供纯逻辑单元测试");
}
