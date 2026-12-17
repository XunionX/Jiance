// Copyright 2026 Arayuz
// SPDX-License-Identifier: AGPL-3.0-only

//! 压缩包缓存的设置声明与读取决策类型。
//!
//! 能力：
//! - 导出压缩包缓存设置模块定义（缓存目录、读取阈值与磁盘容量字段）
//! - 定义读取缓存决策（读原包 / 读缓存目录 / 发起解压）
//!
//! 目标：
//! - 压缩包缓存策略可经设置系统配置
//!
//! 契约：字段键与默认值的唯一来源是本模块的具名常量。
//!
//! 注意：本模块只声明设置与数据类型，不持有注册表。

use std::path::PathBuf;

use crate::models::settings::*;

const MIB: u64 = 1024 * 1024;
const GIB: u64 = 1024 * MIB;
const TIB: u64 = 1024 * GIB;

/// 压缩包缓存设置模块标识（完整设置键的模块前缀，如 `compression_cache.cache_dir`）。
pub const MODULE_NAME: &str = "compression_cache";

/// `cache_dir` 字段键。
pub const KEY_CACHE_DIR: &str = "cache_dir";
/// `threshold` 字段键。
pub const KEY_THRESHOLD: &str = "threshold";
/// `capacity` 字段键。
pub const KEY_CAPACITY: &str = "capacity";

/// `cache_dir` 默认值：未指定持久缓存根目录。
pub const DEFAULT_CACHE_DIR: &str = "";
/// `threshold` 默认值（字节）：压缩包大小达到 2 GiB 时进入缓存。
pub const DEFAULT_THRESHOLD_BYTES: u64 = 2048 * MIB;
/// `capacity` 默认值（字节）：缓存容量上限为 100 GiB。
pub const DEFAULT_CAPACITY_BYTES: u64 = 100 * GIB;

/// 一次读取请求的缓存决策。
pub enum CacheDecision {
    /// 不适用缓存：功能停用或未达读取阈值。
    ReadOriginal,
    /// 缓存已就绪：使用该目录读取。
    UseCache(PathBuf),
    /// 需要发起解压任务。
    StartTask,
}

/// 声明压缩包缓存设置的缓存目录、读取阈值与磁盘容量字段。
pub fn module_def() -> SettingModuleDef {
    SettingModuleDef {
        module: MODULE_NAME,
        title: "压缩包缓存",
        order: 40,
        fields: vec![
            SettingFieldDef {
                key: KEY_CACHE_DIR,
                label: "缓存目录",
                field_type: FieldType::Text,
                default_value: DEFAULT_CACHE_DIR.to_string(),
                visible: true,
                unit: None,
                default_unit: None,
                unit_type: Some(SettingUnitType::Path),
                min: None,
                max: None,
            },
            SettingFieldDef {
                key: KEY_THRESHOLD,
                label: "缓存阈值",
                field_type: FieldType::Number,
                default_value: DEFAULT_THRESHOLD_BYTES.to_string(),
                visible: true,
                unit: Some("B"),
                default_unit: Some("MB"),
                unit_type: Some(SettingUnitType::ByteSize),
                min: Some(MIB as i64),
                max: Some(TIB as i64),
            },
            SettingFieldDef {
                key: KEY_CAPACITY,
                label: "缓存容量",
                field_type: FieldType::Number,
                default_value: DEFAULT_CAPACITY_BYTES.to_string(),
                visible: true,
                unit: Some("B"),
                default_unit: Some("GB"),
                unit_type: Some(SettingUnitType::ByteSize),
                min: Some(GIB as i64),
                max: Some((1048576 * GIB) as i64),
            },
        ],
    }
}
