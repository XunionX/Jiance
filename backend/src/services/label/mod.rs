// Copyright 2026 Arayuz
// SPDX-License-Identifier: AGPL-3.0-only

//! 标签域服务：标签实体的管理、卷关联的维护、来源实现与启动组装。
//!
//! 能力：
//! - 标签实体与卷关联的取得、写入与用户管理（创建 / 重命名 / 删除 / 软禁用）
//! - 自动来源标签的关联维护（差集增删、按来源清理、全库重置清空）
//! - 标签来源登记清单（可禁用判定与启动日志）
//! - 标签类型清单（按已注册实现声明的类型 + 手动类型）
//! - 全库重算调度（校验与按实现清单逐来源执行）
//!
//! 契约：标签类型语义
//! - `manual`：手动创建，可删除 / 改名，禁止禁用
//! - 自动标签（已登记的来源类型，如 `path` / `bracket`）：不可删除 / 改名，可切换禁用状态；
//!   未登记的类型既非手动也不可切换禁用
//!
//! 契约：来源与关联维护
//! - 每个来源自带卷事件处理方（见 `source`），关联维护只作用于自身类型；manual 不是任何来源
//!   生成的，不在任何来源的清理范围内
//! - 无引用标签清理保留有引用（哪怕禁用中）的标签；重置清空则连有引用者一并删除
//! - 标签类型域清单由标签服务维护：首项为手动类型，其后按注册顺序为各已注册实现声明的类型，本模块只做装配

use std::sync::Arc;

use sqlx::SqlitePool;

use crate::services::volume::VolumeService;

mod service;
mod source;

pub use service::LabelService;

/// 构造标签服务并逐个注册各来源实现（path → bracket，顺序即注册顺序）。
///
/// 组装顺序：先创建标签服务 → 创建各来源的标签生成实现（构造时注入卷服务与标签服务）→
/// 逐个注册到标签服务。
pub fn init(pool: SqlitePool, volumes: VolumeService) -> LabelService {
    let mut labels = LabelService::new(pool);
    let path_generator = Arc::new(source::PathGenerator::new(volumes.clone(), labels.clone()));
    let bracket_generator = Arc::new(source::BracketGenerator::new(volumes, labels.clone()));
    labels.register_generator(path_generator);
    labels.register_generator(bracket_generator);
    labels
}
