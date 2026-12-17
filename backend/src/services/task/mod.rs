// Copyright 2026 Arayuz
// SPDX-License-Identifier: AGPL-3.0-only

//! 进程内任务运行时。
//!
//! 能力：
//! - 创建任务并保存执行 future
//! - 按任务标识执行启动、停止与进度更新
//! - 维护任务状态、进度与错误
//! - 提供停止信号，执行闭包可查询是否已请求停止
//! - 提供实时只读视图与任务结束通知订阅
//!
//! 契约：服务列表持有唯一任务状态；TaskView 是唯一实时只读视图，底层 Task 不直接对外暴露；行为定义见 docs/任务系统.md。

mod service;

pub use service::TaskService;

/// 构造任务服务。
pub fn init() -> TaskService {
    TaskService::new()
}
