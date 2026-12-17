// Copyright 2026 Arayuz
// SPDX-License-Identifier: AGPL-3.0-only

//! 标签数据模型。
//!
//! 能力：
//! - 标签数据结构定义（`label` 表行映射）
//! - 对外标签行结构定义（附按类型属性判定的可禁用标志）
//! - 标签来源元数据定义（来源类型与显示名称）
//! - 标签类型声明（类型标识、显示名与排序号）与字典域标识
//! - 标签接口的请求结构定义（列表查询参数与创建、重命名、禁用状态、重算请求体）
//! - 可重算来源清单与重算结果摘要结构
//! - 标签生成服务接口（含标签类型声明与全库重算）
//! - 要注册的卷事件处理方条目
//!
//! 契约：标签类型（`label_type`）语义
//! - `path`：目录路径分段（已注册的自动来源），不可删除/改名，可切换禁用状态
//! - `bracket`：显示标题括号内容（已注册的自动来源），不可删除/改名，可切换禁用状态
//! - `manual`：手动创建，可删除/改名，禁止禁用
//!
//! 类型取值的唯一来源在本文件的 `TYPE_MANUAL` 常量与各来源模块的 `SOURCE_TYPE` 常量，标签类型
//! 声明由各实现经 `label_type()` 返回、手动类型由本文件的 `MANUAL_LABEL_TYPE` 声明，字典域标识
//! 由本文件的 `DICT_DOMAIN` 声明；`label` 表不约束取值（无 `CHECK` / 外键），合法性由应用层
//! 保证，类型清单由启动装配同步进 `dict` 表的 `label_type` 域。
//!
//! 契约：类型权限
//! - 仅 `manual` 可删除 / 改名（`LabelService` 的 `create`/`rename`/`delete`）
//! - 仅已登记的来源类型可切换禁用（`set_disabled` 按标签域内部记录的类型属性判定）

use std::sync::Arc;

use async_trait::async_trait;
use serde::{Deserialize, Serialize};
use sqlx::FromRow;

use crate::error::AppError;
use crate::models::volume_event::{
    VolumeAddedEvent, VolumeEventHandler, VolumeMovedEvent, VolumeRemovedEvent, VolumeRenamedEvent,
    VolumeResetEvent,
};

/// 标签类型的字典域标识（写入 `dict.domain`）。
pub const DICT_DOMAIN: &str = "label_type";

/// 手动创建的标签类型标识（写入路径与权限判定的唯一来源）。
pub const TYPE_MANUAL: &str = "manual";

/// 标签类型声明：类型标识、显示名与排序号（写入 `dict.sort_order`）。
///
/// 纯声明不含权限属性；类型的完整属性（可编辑 / 可禁用）由标签域内部记录定义。
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct LabelType {
    /// 类型标识（写入 `label.type` 与字典域 `name`）
    pub name: &'static str,
    /// 显示名
    pub display_name: &'static str,
    /// 排序号（写入 `dict.sort_order`）
    pub order: i64,
}

/// 手动标签类型声明（显示名「手动」，排序号 99）。
pub const MANUAL_LABEL_TYPE: LabelType = LabelType {
    name: TYPE_MANUAL,
    display_name: "手动",
    order: 99,
};

/// 标签来源元数据：来源类型与显示名称。
///
/// 后端内部类型，供标签服务登记与启动日志使用，不经 API 外露。
#[derive(Debug, Clone)]
pub struct SourceMetadata {
    /// 来源类型标识（如 `path`）
    pub source_type: &'static str,
    /// 显示名称（如 "路径目录"）
    pub display_name: &'static str,
}

/// `label` 表的一行，仅后端内部使用，不对外序列化。
///
/// 包含标签的元数据：ID、类型、名称、禁用状态、创建/更新时间。
/// 类型字段标识标签的生成来源，决定标签的操作权限（删除、改名、禁用）。
#[derive(Debug, Clone, FromRow)]
pub struct Label {
    /// 标签 ID（主键）
    pub id: i64,
    /// 标签类型（DB 列 `type`），标识生成来源：`path`/`bracket`/`manual`
    pub label_type: String,
    /// 标签名称
    pub name: String,
    /// 是否禁用（仅已登记的自动来源类型可切换，`manual` 类型禁止禁用）
    pub disabled: bool,
    /// 创建时间（ISO 8601 格式）
    pub created_at: String,
    /// 更新时间（ISO 8601 格式）
    pub updated_at: String,
}

/// 对外标签行结构。
///
/// 标签基础字段（`id`/`type`/`name`/`disabled`）加 `can_disable`（按标签域内部记录的类型属性判定该标签类型能否切换禁用状态）。
/// 来源的能力标志（能否生成/关联、是否随扫描自动运行）为后端内部信息，不经此结构外露。
#[derive(Debug, Clone, Serialize)]
pub struct LabelInfo {
    /// 标签 ID（主键）
    pub id: i64,
    /// 标签类型（JSON 键名为 `type`）
    #[serde(rename = "type")]
    pub label_type: String,
    /// 标签名称
    pub name: String,
    /// 是否禁用
    pub disabled: bool,
    /// 是否可切换禁用状态：按类型属性判定，自动来源类型（如 `path`/`bracket`）为 true，`manual` 与未知类型为 false
    pub can_disable: bool,
}

impl LabelInfo {
    /// 由标签数据与可禁用判定组装对外行结构。
    pub fn new(label: Label, can_disable: bool) -> Self {
        Self {
            id: label.id,
            label_type: label.label_type,
            name: label.name,
            disabled: label.disabled,
            can_disable,
        }
    }
}

/// 标签列表查询参数。
#[derive(Deserialize)]
pub struct ListParams {
    /// 按名称搜索（LIKE 匹配）
    pub q: Option<String>,
    /// 按类型过滤（`path`/`bracket`/`manual`）
    #[serde(rename = "type")]
    pub type_filter: Option<String>,
    /// 禁用状态过滤：`0` 只取未禁用，`1` 只取已禁用；缺省不过滤
    pub disabled: Option<i32>,
}

/// 创建标签请求体。
#[derive(Deserialize)]
pub struct CreateBody {
    /// 标签名称（不能为空）
    pub name: String,
}

/// 重命名标签请求体。
#[derive(Deserialize)]
pub struct RenameBody {
    /// 新标签名称（不能为空）
    pub name: String,
}

/// 设置禁用状态请求体。
#[derive(Deserialize)]
pub struct DisabledBody {
    pub disabled: bool,
}

/// 重新计算请求体：要重算的来源（已登记自动来源类型）列表。
#[derive(Deserialize)]
pub struct RecomputeRequest {
    pub sources: Vec<String>,
}

/// 可重算来源条目：已登记自动来源的类型与显示名。
#[derive(Debug, Clone, Serialize)]
pub struct RecomputeSource {
    /// 来源类型（JSON 键为 `type`）
    #[serde(rename = "type")]
    pub source_type: String,
    /// 来源显示名
    pub display_name: String,
}

/// 单条来源的重算结果摘要。
#[derive(Debug, Clone, Serialize)]
pub struct RecomputeSourceResult {
    /// 来源类型（JSON 键为 `type`）
    #[serde(rename = "type")]
    pub source_type: String,
    /// 重算卷数
    pub volume_count: i64,
    /// 新增关联数
    pub added_count: i64,
    /// 移除关联数
    pub removed_count: i64,
    /// 顺序更新数
    pub order_updated_count: i64,
}

/// 标签来源要注册的卷事件处理方条目：按事件载荷类型区分对应的卷事件处理方对象。
pub enum LabelVolumeEventHandler {
    /// `VolumeAdded` 处理方
    Added(Arc<dyn VolumeEventHandler<VolumeAddedEvent>>),
    /// `VolumeMoved` 处理方
    Moved(Arc<dyn VolumeEventHandler<VolumeMovedEvent>>),
    /// `VolumeRenamed` 处理方
    Renamed(Arc<dyn VolumeEventHandler<VolumeRenamedEvent>>),
    /// `VolumeRemoved` 处理方
    Removed(Arc<dyn VolumeEventHandler<VolumeRemovedEvent>>),
    /// `VolumeReset` 处理方
    Reset(Arc<dyn VolumeEventHandler<VolumeResetEvent>>),
}

/// 标签生成服务：一个标签来源的完整实现——来源元数据、类型声明、要注册的卷事件处理方列表与全库重算。
#[async_trait]
pub trait LabelGenerator: Send + Sync {
    /// 来源元数据（来源类型与显示名）。
    fn metadata(&self) -> SourceMetadata;

    /// 本实现声明的标签类型；不定义自己的标签类型时返回 None。
    fn label_type(&self) -> Option<LabelType>;

    /// 本来源要注册到卷事件管理器的卷事件处理方列表（按登记次序）。
    fn volume_event_handlers(&self) -> Vec<LabelVolumeEventHandler>;

    /// 全库重算本来源的标签与关联，返回本次结果摘要。
    async fn recompute(&self) -> Result<RecomputeSourceResult, AppError>;
}
