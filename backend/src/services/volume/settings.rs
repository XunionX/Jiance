// Copyright 2026 Arayuz
// SPDX-License-Identifier: AGPL-3.0-only

//! 卷设置的定义、注册与运行时应用。
//!
//! 能力：
//! - 声明卷模块的六个设置字段
//! - 注册卷设置定义与轻量运行时更新器
//! - 按出现字段应用原始设置，校验字段范围与组合约束并原子更新共享配置
//!
//! 目标：
//! - 缩略图、页缓存与句柄缓存共享同一份卷配置
//!
//! 契约：
//! - 字段键、默认值与接受范围由本模块的具名常量提供
//! - 更新器只共享卷设置与页缓存，不持有整个卷服务
//! - 未出现字段保持当前值；任一出现字段非法时当前设置与页缓存均保持不变

use std::collections::HashMap;
use std::sync::{Arc, Mutex};
use std::time::Duration;

use crate::models::settings::*;
use crate::util::settings::parse_bounded_integer;

use super::cache::PageCacheHandle;

const MIB: u64 = 1024 * 1024;

/// 卷设置模块标识（完整设置键的模块前缀，如 `volume.thumbnail_max_edge`）。
const MODULE_NAME: &str = "volume";

/// `thumbnail_max_edge` 字段键。
const KEY_THUMBNAIL_MAX_EDGE: &str = "thumbnail_max_edge";
/// `thumbnail_jpeg_quality` 字段键。
const KEY_THUMBNAIL_JPEG_QUALITY: &str = "thumbnail_jpeg_quality";
/// `page_cache_max_entries` 字段键。
const KEY_PAGE_CACHE_MAX_ENTRIES: &str = "page_cache_max_entries";
/// `page_cache_max_bytes` 字段键。
const KEY_PAGE_CACHE_MAX_BYTES: &str = "page_cache_max_bytes";
/// `io_handle_ttl_secs` 字段键。
const KEY_IO_HANDLE_TTL_SECS: &str = "io_handle_ttl_secs";
/// `io_sweep_interval_secs` 字段键。
const KEY_IO_SWEEP_INTERVAL_SECS: &str = "io_sweep_interval_secs";

/// `thumbnail_max_edge` 默认值（像素）。
const DEFAULT_THUMBNAIL_MAX_EDGE: u32 = 256;
/// `thumbnail_jpeg_quality` 默认值。
const DEFAULT_THUMBNAIL_JPEG_QUALITY: u8 = 85;
/// `page_cache_max_entries` 默认值（条目数）。
const DEFAULT_PAGE_CACHE_MAX_ENTRIES: usize = 128;
/// `page_cache_max_bytes` 默认值（字节）。
const DEFAULT_PAGE_CACHE_MAX_BYTES: u64 = 512 * MIB;
/// `io_handle_ttl_secs` 默认值（秒）。
const DEFAULT_IO_HANDLE_TTL_SECS: u64 = 30;
/// `io_sweep_interval_secs` 默认值（秒）。
const DEFAULT_IO_SWEEP_INTERVAL_SECS: u64 = 1;

const MIN_THUMBNAIL_MAX_EDGE: u32 = 64;
const MAX_THUMBNAIL_MAX_EDGE: u32 = 2048;
const MIN_THUMBNAIL_JPEG_QUALITY: u8 = 1;
const MAX_THUMBNAIL_JPEG_QUALITY: u8 = 100;
const MIN_PAGE_CACHE_MAX_ENTRIES: usize = 16;
const MAX_PAGE_CACHE_MAX_ENTRIES: usize = 4096;
const MIN_PAGE_CACHE_MAX_BYTES: u64 = 64 * MIB;
const MAX_PAGE_CACHE_MAX_BYTES: u64 = 2048 * MIB;
const MIN_IO_HANDLE_TTL_SECS: u64 = 1;
const MAX_IO_HANDLE_TTL_SECS: u64 = 3600;
const MIN_IO_SWEEP_INTERVAL_SECS: u64 = 1;
const MAX_IO_SWEEP_INTERVAL_SECS: u64 = 60;

/// 卷服务共享的运行时配置。
#[derive(Debug, Clone, Copy)]
pub(super) struct VolumeSettings {
    pub(super) thumbnail_max_edge: u32,
    pub(super) thumbnail_jpeg_quality: u8,
    pub(super) page_cache_max_entries: usize,
    pub(super) page_cache_max_bytes: u64,
    pub(super) io_handle_ttl: Duration,
    pub(super) io_sweep_interval: Duration,
}

impl Default for VolumeSettings {
    fn default() -> Self {
        Self {
            thumbnail_max_edge: DEFAULT_THUMBNAIL_MAX_EDGE,
            thumbnail_jpeg_quality: DEFAULT_THUMBNAIL_JPEG_QUALITY,
            page_cache_max_entries: DEFAULT_PAGE_CACHE_MAX_ENTRIES,
            page_cache_max_bytes: DEFAULT_PAGE_CACHE_MAX_BYTES,
            io_handle_ttl: Duration::from_secs(DEFAULT_IO_HANDLE_TTL_SECS),
            io_sweep_interval: Duration::from_secs(DEFAULT_IO_SWEEP_INTERVAL_SECS),
        }
    }
}

impl VolumeSettings {
    #[cfg(test)]
    /// 解析并校验测试用全量原始设置，任一字段非法时不产生候选配置。
    fn from_raw(settings: &HashMap<String, String>) -> Result<Self, String> {
        let candidate = Self {
            thumbnail_max_edge: parse_bounded_integer(
                settings
                    .get(KEY_THUMBNAIL_MAX_EDGE)
                    .ok_or_else(|| format!("缺少设置 {MODULE_NAME}.{KEY_THUMBNAIL_MAX_EDGE}"))?,
                MIN_THUMBNAIL_MAX_EDGE,
                MAX_THUMBNAIL_MAX_EDGE,
            )
            .map_err(|err| format!("设置 {MODULE_NAME}.{KEY_THUMBNAIL_MAX_EDGE} 的{err}"))?,
            thumbnail_jpeg_quality: parse_bounded_integer(
                settings
                    .get(KEY_THUMBNAIL_JPEG_QUALITY)
                    .ok_or_else(|| format!("缺少设置 {MODULE_NAME}.{KEY_THUMBNAIL_JPEG_QUALITY}"))?,
                MIN_THUMBNAIL_JPEG_QUALITY,
                MAX_THUMBNAIL_JPEG_QUALITY,
            )
            .map_err(|err| format!("设置 {MODULE_NAME}.{KEY_THUMBNAIL_JPEG_QUALITY} 的{err}"))?,
            page_cache_max_entries: parse_bounded_integer(
                settings
                    .get(KEY_PAGE_CACHE_MAX_ENTRIES)
                    .ok_or_else(|| format!("缺少设置 {MODULE_NAME}.{KEY_PAGE_CACHE_MAX_ENTRIES}"))?,
                MIN_PAGE_CACHE_MAX_ENTRIES,
                MAX_PAGE_CACHE_MAX_ENTRIES,
            )
            .map_err(|err| format!("设置 {MODULE_NAME}.{KEY_PAGE_CACHE_MAX_ENTRIES} 的{err}"))?,
            page_cache_max_bytes: parse_bounded_integer(
                settings
                    .get(KEY_PAGE_CACHE_MAX_BYTES)
                    .ok_or_else(|| format!("缺少设置 {MODULE_NAME}.{KEY_PAGE_CACHE_MAX_BYTES}"))?,
                MIN_PAGE_CACHE_MAX_BYTES,
                MAX_PAGE_CACHE_MAX_BYTES,
            )
            .map_err(|err| format!("设置 {MODULE_NAME}.{KEY_PAGE_CACHE_MAX_BYTES} 的{err}"))?,
            io_handle_ttl: Duration::from_secs(parse_bounded_integer(
                settings
                    .get(KEY_IO_HANDLE_TTL_SECS)
                    .ok_or_else(|| format!("缺少设置 {MODULE_NAME}.{KEY_IO_HANDLE_TTL_SECS}"))?,
                MIN_IO_HANDLE_TTL_SECS,
                MAX_IO_HANDLE_TTL_SECS,
            )
            .map_err(|err| format!("设置 {MODULE_NAME}.{KEY_IO_HANDLE_TTL_SECS} 的{err}"))?),
            io_sweep_interval: Duration::from_secs(parse_bounded_integer(
                settings
                    .get(KEY_IO_SWEEP_INTERVAL_SECS)
                    .ok_or_else(|| format!("缺少设置 {MODULE_NAME}.{KEY_IO_SWEEP_INTERVAL_SECS}"))?,
                MIN_IO_SWEEP_INTERVAL_SECS,
                MAX_IO_SWEEP_INTERVAL_SECS,
            )
            .map_err(|err| format!("设置 {MODULE_NAME}.{KEY_IO_SWEEP_INTERVAL_SECS} 的{err}"))?),
        };
        candidate.validate()?;
        Ok(candidate)
    }

    /// 校验清扫间隔不超过句柄 TTL。
    pub(super) fn validate(&self) -> Result<(), String> {
        if self.io_sweep_interval > self.io_handle_ttl {
            return Err(format!(
                "{}.{} ({:?}) must be <= {}.{} ({:?})",
                MODULE_NAME,
                KEY_IO_SWEEP_INTERVAL_SECS,
                self.io_sweep_interval,
                MODULE_NAME,
                KEY_IO_HANDLE_TTL_SECS,
                self.io_handle_ttl
            ));
        }
        Ok(())
    }
}

/// 声明卷设置模块的六个字段；句柄生命周期两项不在设置界面展示。
pub(super) fn module_def() -> SettingModuleDef {
    SettingModuleDef {
        module: MODULE_NAME,
        title: "卷",
        order: 10,
        fields: vec![
            SettingFieldDef {
                key: KEY_THUMBNAIL_MAX_EDGE,
                label: "缩略图最大边长",
                field_type: FieldType::Number,
                default_value: DEFAULT_THUMBNAIL_MAX_EDGE.to_string(),
                visible: true,
                unit: Some("px"),
                default_unit: None,
                unit_type: None,
                min: Some(MIN_THUMBNAIL_MAX_EDGE as i64),
                max: Some(MAX_THUMBNAIL_MAX_EDGE as i64),
            },
            SettingFieldDef {
                key: KEY_THUMBNAIL_JPEG_QUALITY,
                label: "缩略图 JPEG 质量",
                field_type: FieldType::Number,
                default_value: DEFAULT_THUMBNAIL_JPEG_QUALITY.to_string(),
                visible: true,
                unit: None,
                default_unit: None,
                unit_type: None,
                min: Some(MIN_THUMBNAIL_JPEG_QUALITY as i64),
                max: Some(MAX_THUMBNAIL_JPEG_QUALITY as i64),
            },
            SettingFieldDef {
                key: KEY_PAGE_CACHE_MAX_ENTRIES,
                label: "页面缓存上限（条目数）",
                field_type: FieldType::Number,
                default_value: DEFAULT_PAGE_CACHE_MAX_ENTRIES.to_string(),
                visible: true,
                unit: None,
                default_unit: None,
                unit_type: None,
                min: Some(MIN_PAGE_CACHE_MAX_ENTRIES as i64),
                max: Some(MAX_PAGE_CACHE_MAX_ENTRIES as i64),
            },
            SettingFieldDef {
                key: KEY_PAGE_CACHE_MAX_BYTES,
                label: "页面缓存上限（内存大小）",
                field_type: FieldType::Number,
                default_value: DEFAULT_PAGE_CACHE_MAX_BYTES.to_string(),
                visible: true,
                unit: Some("B"),
                default_unit: Some("MB"),
                unit_type: Some(SettingUnitType::ByteSize),
                min: Some(MIN_PAGE_CACHE_MAX_BYTES as i64),
                max: Some(MAX_PAGE_CACHE_MAX_BYTES as i64),
            },
            SettingFieldDef {
                key: KEY_IO_HANDLE_TTL_SECS,
                label: "句柄 TTL",
                field_type: FieldType::Number,
                default_value: DEFAULT_IO_HANDLE_TTL_SECS.to_string(),
                visible: false,
                unit: Some("s"),
                default_unit: None,
                unit_type: None,
                min: Some(MIN_IO_HANDLE_TTL_SECS as i64),
                max: Some(MAX_IO_HANDLE_TTL_SECS as i64),
            },
            SettingFieldDef {
                key: KEY_IO_SWEEP_INTERVAL_SECS,
                label: "清扫间隔",
                field_type: FieldType::Number,
                default_value: DEFAULT_IO_SWEEP_INTERVAL_SECS.to_string(),
                visible: false,
                unit: Some("s"),
                default_unit: None,
                unit_type: None,
                min: Some(MIN_IO_SWEEP_INTERVAL_SECS as i64),
                max: Some(MAX_IO_SWEEP_INTERVAL_SECS as i64),
            },
        ],
    }
}

/// 卷设置共享句柄：字段经 getter 锁内读取，锁与配置对象不外露。
///
/// 状态所有者：句柄自身持有共享设置锁。只读 getter 锁内返回对应字段值，
/// `validate` 校验当前共享设置并返回校验失败原因，`replace` 整体替换当前共享设置。锁毒化沿用 `unwrap`。
#[derive(Clone)]
pub(super) struct VolumeSettingsHandle {
    settings: Arc<Mutex<VolumeSettings>>,
}

impl VolumeSettingsHandle {
    pub(super) fn new(settings: VolumeSettings) -> Self {
        Self {
            settings: Arc::new(Mutex::new(settings)),
        }
    }

    pub(super) fn thumbnail_max_edge(&self) -> u32 {
        self.settings.lock().unwrap().thumbnail_max_edge
    }

    pub(super) fn thumbnail_jpeg_quality(&self) -> u8 {
        self.settings.lock().unwrap().thumbnail_jpeg_quality
    }

    pub(super) fn page_cache_max_entries(&self) -> usize {
        self.settings.lock().unwrap().page_cache_max_entries
    }

    pub(super) fn page_cache_max_bytes(&self) -> u64 {
        self.settings.lock().unwrap().page_cache_max_bytes
    }

    pub(super) fn io_handle_ttl(&self) -> Duration {
        self.settings.lock().unwrap().io_handle_ttl
    }

    pub(super) fn io_sweep_interval(&self) -> Duration {
        self.settings.lock().unwrap().io_sweep_interval
    }

    /// 校验当前共享设置（清扫间隔不超过句柄 TTL），返回校验失败原因。
    pub(super) fn validate(&self) -> Result<(), String> {
        self.settings.lock().unwrap().validate()
    }

    pub(super) fn replace(&self, settings: VolumeSettings) {
        *self.settings.lock().unwrap() = settings;
    }
}

/// 卷设置运行时更新器，只共享设置与页缓存。
pub(super) struct VolumeSettingsUpdateHandler {
    settings: VolumeSettingsHandle,
    page_cache: PageCacheHandle,
}

impl VolumeSettingsUpdateHandler {
    pub(super) fn new(settings: VolumeSettingsHandle, page_cache: PageCacheHandle) -> Self {
        Self {
            settings,
            page_cache,
        }
    }
}

impl SettingsUpdateHandler for VolumeSettingsUpdateHandler {
    /// 应用卷模块中出现的原始设置，并同步页缓存容量上限。
    ///
    /// 未出现字段保持当前值；解析、范围校验与组合约束全部通过后才替换共享配置。
    /// 任一出现字段非法时配置与页缓存均保持当前值。
    fn apply(&self, settings: &HashMap<String, String>) -> Result<(), String> {
        let mut candidate = VolumeSettings {
            thumbnail_max_edge: self.settings.thumbnail_max_edge(),
            thumbnail_jpeg_quality: self.settings.thumbnail_jpeg_quality(),
            page_cache_max_entries: self.settings.page_cache_max_entries(),
            page_cache_max_bytes: self.settings.page_cache_max_bytes(),
            io_handle_ttl: self.settings.io_handle_ttl(),
            io_sweep_interval: self.settings.io_sweep_interval(),
        };

        if let Some(raw) = settings.get(KEY_THUMBNAIL_MAX_EDGE) {
            candidate.thumbnail_max_edge =
                parse_bounded_integer(raw, MIN_THUMBNAIL_MAX_EDGE, MAX_THUMBNAIL_MAX_EDGE)
                    .map_err(|err| {
                        format!("设置 {MODULE_NAME}.{KEY_THUMBNAIL_MAX_EDGE} 的{err}")
                    })?;
        }
        if let Some(raw) = settings.get(KEY_THUMBNAIL_JPEG_QUALITY) {
            candidate.thumbnail_jpeg_quality =
                parse_bounded_integer(raw, MIN_THUMBNAIL_JPEG_QUALITY, MAX_THUMBNAIL_JPEG_QUALITY)
                    .map_err(|err| {
                        format!("设置 {MODULE_NAME}.{KEY_THUMBNAIL_JPEG_QUALITY} 的{err}")
                    })?;
        }
        if let Some(raw) = settings.get(KEY_PAGE_CACHE_MAX_ENTRIES) {
            candidate.page_cache_max_entries =
                parse_bounded_integer(raw, MIN_PAGE_CACHE_MAX_ENTRIES, MAX_PAGE_CACHE_MAX_ENTRIES)
                    .map_err(|err| {
                        format!("设置 {MODULE_NAME}.{KEY_PAGE_CACHE_MAX_ENTRIES} 的{err}")
                    })?;
        }
        if let Some(raw) = settings.get(KEY_PAGE_CACHE_MAX_BYTES) {
            candidate.page_cache_max_bytes =
                parse_bounded_integer(raw, MIN_PAGE_CACHE_MAX_BYTES, MAX_PAGE_CACHE_MAX_BYTES)
                    .map_err(|err| {
                        format!("设置 {MODULE_NAME}.{KEY_PAGE_CACHE_MAX_BYTES} 的{err}")
                    })?;
        }
        if let Some(raw) = settings.get(KEY_IO_HANDLE_TTL_SECS) {
            candidate.io_handle_ttl = Duration::from_secs(
                parse_bounded_integer(raw, MIN_IO_HANDLE_TTL_SECS, MAX_IO_HANDLE_TTL_SECS)
                    .map_err(|err| format!("设置 {MODULE_NAME}.{KEY_IO_HANDLE_TTL_SECS} 的{err}"))?,
            );
        }
        if let Some(raw) = settings.get(KEY_IO_SWEEP_INTERVAL_SECS) {
            candidate.io_sweep_interval = Duration::from_secs(
                parse_bounded_integer(
                    raw,
                    MIN_IO_SWEEP_INTERVAL_SECS,
                    MAX_IO_SWEEP_INTERVAL_SECS,
                )
                .map_err(|err| format!("设置 {MODULE_NAME}.{KEY_IO_SWEEP_INTERVAL_SECS} 的{err}"))?,
            );
        }

        candidate.validate()?;

        self.settings.replace(candidate);
        self.page_cache.apply_limits(
            candidate.page_cache_max_entries,
            candidate.page_cache_max_bytes,
        );
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::super::cache::PageCache;
    use super::*;

    fn valid_raw() -> HashMap<String, String> {
        HashMap::from([
            (KEY_THUMBNAIL_MAX_EDGE.to_string(), "512".to_string()),
            (KEY_THUMBNAIL_JPEG_QUALITY.to_string(), "73".to_string()),
            (KEY_PAGE_CACHE_MAX_ENTRIES.to_string(), "256".to_string()),
            (
                KEY_PAGE_CACHE_MAX_BYTES.to_string(),
                (128 * MIB).to_string(),
            ),
            (KEY_IO_HANDLE_TTL_SECS.to_string(), "45".to_string()),
            (KEY_IO_SWEEP_INTERVAL_SECS.to_string(), "5".to_string()),
        ])
    }

    fn snapshot(settings: VolumeSettings) -> (u32, u8, usize, u64, Duration, Duration) {
        (
            settings.thumbnail_max_edge,
            settings.thumbnail_jpeg_quality,
            settings.page_cache_max_entries,
            settings.page_cache_max_bytes,
            settings.io_handle_ttl,
            settings.io_sweep_interval,
        )
    }

    fn current_settings(handle: &VolumeSettingsHandle) -> (u32, u8, usize, u64, Duration, Duration) {
        (
            handle.thumbnail_max_edge(),
            handle.thumbnail_jpeg_quality(),
            handle.page_cache_max_entries(),
            handle.page_cache_max_bytes(),
            handle.io_handle_ttl(),
            handle.io_sweep_interval(),
        )
    }

    fn cache_snapshot(cache: &PageCacheHandle) -> (usize, u64, usize, u64) {
        let stats = cache.stats();
        (
            stats.entries,
            stats.total_bytes,
            stats.max_entries,
            stats.max_bytes,
        )
    }

    mod from_raw {
        use super::*;

        #[test]
        fn parses_all_six_valid_fields() {
            let settings = VolumeSettings::from_raw(&valid_raw()).unwrap();

            assert_eq!(
                snapshot(settings),
                (
                    512,
                    73,
                    256,
                    128 * MIB,
                    Duration::from_secs(45),
                    Duration::from_secs(5),
                )
            );
        }

        #[test]
        fn rejects_non_integer_values_for_every_field() {
            for key in [
                KEY_THUMBNAIL_MAX_EDGE,
                KEY_THUMBNAIL_JPEG_QUALITY,
                KEY_PAGE_CACHE_MAX_ENTRIES,
                KEY_PAGE_CACHE_MAX_BYTES,
                KEY_IO_HANDLE_TTL_SECS,
                KEY_IO_SWEEP_INTERVAL_SECS,
            ] {
                let mut raw = valid_raw();
                raw.insert(key.to_string(), "1.5".to_string());

                let error = VolumeSettings::from_raw(&raw).unwrap_err();

                assert!(error.contains(key), "错误应指出字段：{}", error);
                assert!(
                    error.contains("必须是整数"),
                    "错误应指出整数约束：{}",
                    error
                );
            }
        }

        #[test]
        fn rejects_out_of_range_values_for_every_field() {
            let cases = [
                (
                    KEY_THUMBNAIL_MAX_EDGE,
                    (MIN_THUMBNAIL_MAX_EDGE - 1).to_string(),
                ),
                (
                    KEY_THUMBNAIL_JPEG_QUALITY,
                    (MIN_THUMBNAIL_JPEG_QUALITY - 1).to_string(),
                ),
                (
                    KEY_PAGE_CACHE_MAX_ENTRIES,
                    (MIN_PAGE_CACHE_MAX_ENTRIES - 1).to_string(),
                ),
                (
                    KEY_PAGE_CACHE_MAX_BYTES,
                    (MIN_PAGE_CACHE_MAX_BYTES - 1).to_string(),
                ),
                (
                    KEY_IO_HANDLE_TTL_SECS,
                    (MIN_IO_HANDLE_TTL_SECS - 1).to_string(),
                ),
                (
                    KEY_IO_SWEEP_INTERVAL_SECS,
                    (MIN_IO_SWEEP_INTERVAL_SECS - 1).to_string(),
                ),
            ];

            for (key, value) in cases {
                let mut raw = valid_raw();
                raw.insert(key.to_string(), value);

                let error = VolumeSettings::from_raw(&raw).unwrap_err();

                assert!(error.contains(key), "错误应指出字段：{}", error);
                assert!(
                    error.contains("超出接受范围"),
                    "错误应指出范围约束：{}",
                    error
                );
            }
        }

        #[test]
        fn rejects_sweep_interval_greater_than_ttl() {
            let mut raw = valid_raw();
            raw.insert(KEY_IO_HANDLE_TTL_SECS.to_string(), "5".to_string());
            raw.insert(KEY_IO_SWEEP_INTERVAL_SECS.to_string(), "6".to_string());

            let error = VolumeSettings::from_raw(&raw).unwrap_err();

            assert!(error.contains(KEY_IO_SWEEP_INTERVAL_SECS));
            assert!(error.contains(KEY_IO_HANDLE_TTL_SECS));
            assert!(error.contains("must be <="));
        }
    }

    mod apply {
        use super::*;
        use crate::models::settings::SettingsUpdateHandler;

        #[test]
        fn updates_shared_settings_and_page_cache_limits_for_valid_full_settings() {
            let settings = VolumeSettingsHandle::new(VolumeSettings::default());
            let page_cache = PageCacheHandle::new(PageCache::new(
                DEFAULT_PAGE_CACHE_MAX_ENTRIES,
                DEFAULT_PAGE_CACHE_MAX_BYTES,
            ));
            let handler =
                VolumeSettingsUpdateHandler::new(settings.clone(), page_cache.clone());

            handler.apply(&valid_raw()).unwrap();

            assert_eq!(
                current_settings(&settings),
                (
                    512,
                    73,
                    256,
                    128 * MIB,
                    Duration::from_secs(45),
                    Duration::from_secs(5),
                )
            );
            assert_eq!(cache_snapshot(&page_cache), (0, 0, 256, 128 * MIB));
        }

        #[test]
        fn keeps_shared_settings_and_page_cache_stats_unchanged_for_invalid_settings() {
            let settings = VolumeSettingsHandle::new(VolumeSettings::default());
            let page_cache = PageCacheHandle::new(PageCache::new(
                DEFAULT_PAGE_CACHE_MAX_ENTRIES,
                DEFAULT_PAGE_CACHE_MAX_BYTES,
            ));
            let handler =
                VolumeSettingsUpdateHandler::new(settings.clone(), page_cache.clone());
            handler.apply(&valid_raw()).unwrap();
            let settings_before = current_settings(&settings);
            let cache_before = cache_snapshot(&page_cache);

            let mut non_integer = valid_raw();
            non_integer.insert(KEY_PAGE_CACHE_MAX_ENTRIES.to_string(), "many".to_string());
            assert!(handler.apply(&non_integer).is_err());
            assert_eq!(current_settings(&settings), settings_before);
            assert_eq!(cache_snapshot(&page_cache), cache_before);

            let mut invalid_combination = valid_raw();
            invalid_combination.insert(KEY_IO_HANDLE_TTL_SECS.to_string(), "2".to_string());
            invalid_combination.insert(KEY_IO_SWEEP_INTERVAL_SECS.to_string(), "3".to_string());
            assert!(handler.apply(&invalid_combination).is_err());
            assert_eq!(current_settings(&settings), settings_before);
            assert_eq!(cache_snapshot(&page_cache), cache_before);
        }
    }
}
