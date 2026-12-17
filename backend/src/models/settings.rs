// Copyright 2026 Arayuz
// SPDX-License-Identifier: AGPL-3.0-only

//! 设置契约的类型定义：schema 描述与运行时注册项。
//!
//! 能力：
//! - 声明设置字段的类型、单位、默认值与可见性
//! - 声明数值字段的取值范围
//! - 序列化为 JSON 供前端渲染设置表单
//! - 声明模块级设置更新处理器与模块登记项
//!
//! 目标：
//! - 设置字段的类型与范围由字段声明完整承载
//!
//! 契约：
//! - 数值范围供前端展示与输入约束，后端接受范围由各设置模块自行校验
//! - 更新处理器接收所属模块的全量原始设置，键不含模块前缀
//! - 全量设置包含隐藏字段，缺失字段由设置服务补 schema 默认值
//! - 更新处理器自行解析、校验并应用运行态，失败时返回具体原因

use std::collections::HashMap;
use std::fmt;
use std::sync::Arc;

use serde::Serialize;

/// 设置字段的类型标识。
///
/// 序列化取值为变体名对应的小写下划线形式（`Number` → `"number"`，`Text` → `"text"`）。
#[derive(Debug, Clone, Serialize)]
pub enum FieldType {
    /// 数值字段，取值范围由 `min` / `max` 界定。
    #[serde(rename = "number")]
    Number,
    /// 文本字段，可经 `unit_type` 声明 `SettingUnitType::Path` 语义。
    #[serde(rename = "text")]
    Text,
}

/// 设置字段特殊单位的语义类型。
///
/// 序列化取值为变体名对应的小写下划线形式（`ByteSize` → `"byte_size"`，`Path` → `"path"`）。
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum SettingUnitType {
    /// 字节大小，用于按字节存储的数值字段。
    ByteSize,
    /// 文件系统路径，用于路径选择字段。
    Path,
}

/// 单个设置字段的 schema 定义。完整键为 `"<module>.<key>"`。
///
/// - `field_type`：字段类型标识
/// - `unit`：存储值的实际单位（如 "B" / "px" / "s"）
/// - `default_value`：默认值，字符串存储（由各设置模块的默认值常量转出）
/// - `default_unit`：默认显示单位后缀（如 "MB" / "px" / "s"）
/// - `unit_type`：特殊单位语义，由 `SettingUnitType` 枚举声明字节大小或路径类型
/// - `min` / `max`：Number 类型的取值范围，供前端展示与输入约束；后端模块接受范围须与声明一致
#[derive(Clone, Serialize)]
pub struct SettingFieldDef {
    pub key: &'static str,
    pub label: &'static str,
    pub field_type: FieldType,
    pub default_value: String,
    pub visible: bool,
    pub unit: Option<&'static str>,
    pub default_unit: Option<&'static str>,
    pub unit_type: Option<SettingUnitType>,
    pub min: Option<i64>,
    pub max: Option<i64>,
}

impl fmt::Debug for SettingFieldDef {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("SettingFieldDef")
            .field("key", &self.key)
            .field("label", &self.label)
            .field("field_type", &self.field_type)
            .field("default_value", &self.default_value)
            .field("visible", &self.visible)
            .field("unit", &self.unit)
            .field("default_unit", &self.default_unit)
            .field("unit_type", &self.unit_type)
            .field("min", &self.min)
            .field("max", &self.max)
            .finish()
    }
}

/// 一个设置模块（如 "gallery"）的 schema 定义。
/// `module` 为模块标识，作为完整键 `"<module>.<key>"` 的前缀；
/// `title` 为前端显示标题；`order` 为排序权重，前端按升序排列。
#[derive(Debug, Clone, Serialize)]
pub struct SettingModuleDef {
    pub module: &'static str,
    pub title: &'static str,
    pub order: i32,
    pub fields: Vec<SettingFieldDef>,
}

/// 模块级设置更新处理器：接收本模块全量原始设置并应用运行态。
pub trait SettingsUpdateHandler: Send + Sync {
    /// 应用本模块全量原始设置；成功时运行态已更新，失败时实现须保持运行态不变。
    fn apply(&self, settings: &HashMap<String, String>) -> Result<(), String>;
}

impl<F> SettingsUpdateHandler for F
where
    F: Fn(&HashMap<String, String>) -> Result<(), String> + Send + Sync,
{
    fn apply(&self, settings: &HashMap<String, String>) -> Result<(), String> {
        self(settings)
    }
}

pub type SettingsApplyHandler = Arc<dyn SettingsUpdateHandler>;

/// 单个设置模块的 schema 与运行时能力登记。
pub struct SettingsModuleRegistration {
    pub definition: SettingModuleDef,
    pub update: SettingsApplyHandler,
}
