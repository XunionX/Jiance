// Copyright 2026 Arayuz
// SPDX-License-Identifier: AGPL-3.0-only

//! 设置服务：持有设置模块注册表与数据库连接，提供按需读取、批量更新与变更应用。
//!
//! 能力：
//! - 设置模块定义与全量原始设置更新处理器的登记
//! - 登记模块的持久化配置读取与完整应用
//! - 已登记模块可见字段的按需读取（缺省回填默认值）
//! - 批量更新（逐一应用候选全量配置，仅将成功模块变更以单事务原样写库）
//!
//! 目标：
//! - 持久化配置以数据库为唯一来源
//!
//! 契约：
//! - 模块定义与更新处理器由启动装配显式登记
//! - 设置值以字符串持久化，服务不解析、校验或转换字段值
//! - 模块登记时应用该模块完整配置，保存时逐一应用候选全量配置
//! - 仅应用成功模块的本次变更写库；写库失败不回滚模块运行态
//! - HTTP 读取与保存响应只返回已注册模块的可见字段
//!
//! 注意：`service` 承载 `SettingsService`，`registry` 仅本模块内部使用；本模块只导出服务与组装入口。

mod registry;
mod service;

use self::registry::SettingsRegistry;
use sqlx::SqlitePool;

pub use service::SettingsService;

/// 用启动装配提供的数据库连接构造设置服务。
pub fn init(pool: SqlitePool) -> SettingsService {
    SettingsService::new(pool, SettingsRegistry::default())
}
