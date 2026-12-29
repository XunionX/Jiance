// Copyright 2026 Arayuz
// SPDX-License-Identifier: AGPL-3.0-only

//! 实例发现服务——应答实例发现查询的入口。
//!
//! 能力：
//! - 注册实例发现应答（绑定共享 UDP 端口并在后台循环应答查询）
//!
//! 边界：应答随进程存在，不落盘、无清理；服务只应答查询，不发起查询、不做数据目录判定。

mod service;

use std::path::PathBuf;

pub use service::InstanceService;

/// 构造实例发现服务：接收本实例的数据目录。
pub fn init(data_dir: PathBuf) -> InstanceService {
    InstanceService::new(data_dir)
}
