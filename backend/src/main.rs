// Copyright 2026 Arayuz
// SPDX-License-Identifier: AGPL-3.0-only

//! 后端进程入口薄壳。
//!
//! 能力：
//! - 薄壳入口：全部启动装配位于 lib 侧 `bootstrap` 模块
//! - 启动逻辑置于 lib 侧：bin 目标名（`jiance`）派生的记录 target 不匹配共享日志配置的
//!   `jiance_backend` 命名空间路由，故启动逻辑不得写在本文件内

#[tokio::main]
async fn main() {
    jiance_backend::bootstrap::run().await;
}
