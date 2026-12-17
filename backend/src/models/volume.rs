// Copyright 2026 Arayuz
// SPDX-License-Identifier: AGPL-3.0-only

//! 卷数据模型与 API 响应结构。
//!
//! 能力：
//! - volume 表 ORM 映射
//! - 失败位掩码操作
//! - API 查询/响应结构
//! - 卷列表查询的服务返回结构（卷记录 + 命中总数）
//! - 页数据、页访问结果与 IO / 页缓存统计结构
//! - 扫描期卷探测结果
//! - 全库重置请求体
//! - 图片扩展名清单与图片文件名判定

use serde::ser::{SerializeStruct, Serializer};
use serde::{Deserialize, Serialize};
use sqlx::sqlite::SqliteRow;
use sqlx::{FromRow, Row};

use crate::models::volume_kind::VolumeKind;

/// 图片扩展名清单：小写、含 `tif`/`tiff`。
pub const IMAGE_EXTENSIONS: &[&str] = &["jpg", "jpeg", "png", "gif", "webp", "bmp", "tif", "tiff"];

/// 图片文件名判定：小写化后按扩展名后缀匹配，不区分大小写（含 `tif`/`tiff`）。
pub fn is_image_filename(name: &str) -> bool {
    let lower = name.to_lowercase();
    IMAGE_EXTENSIONS.iter().any(|ext| lower.ends_with(ext))
}

/// 卷失败类型（`volume.failure_mask` 位掩码中的 bit 位）。
/// 位值语义：OPEN = 打开失败（zip/7z 打不开），THUMB = 缩略图失败（解码/编码失败）。
/// 可叠加（OR）：`set_failed` 按位累积，`is_failed` 判任意失败位。
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum VolumeFailureType {
    Open = 1 << 0,
    Thumb = 1 << 1,
}

impl VolumeFailureType {
    pub fn value(self) -> u32 {
        self as u32
    }
}

/// 卷数据模型，直接映射 `volume` 表。
///
/// 内部字段（library_root_id/path_under_library_root/disk_usage/mtime_ns/
/// volume_stat_sig/content_fingerprint/created_at/updated_at）不暴露给 API。
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct Volume {
    pub id: i64,
    pub source_path: String,
    pub library_root_id: Option<i64>,
    /// 卷所在父目录相对库根的路径（`/` 分隔、不含卷自身名字；卷直接在库根下为空串）。
    pub path_under_library_root: String,
    pub source_kind: VolumeKind,
    pub display_title: String,
    pub page_count: i32,
    pub disk_usage: i64,
    pub indexed: i32,
    pub failure_mask: i32,
    pub mtime_ns: Option<i64>,
    pub volume_stat_sig: Option<String>,
    /// 内容指纹（`<kind>:<hex>`），`source_path` 之外的第二种卷识别码。
    /// 构造规则与稳定性边界见 `docs/卷管理.md`；
    /// 存量卷可能为空，由完整扫描对变动卷、或打开层统一契约在打开卷时补算。
    pub content_fingerprint: Option<String>,
    pub created_at: String,
    pub updated_at: String,
}

impl Volume {
    /// 是否有任意失败位（failure_mask != 0）。
    pub fn is_failed(&self) -> bool {
        self.failure_mask != 0
    }

    /// 设置错误类型（mask |= kind 的 bit 位）。
    pub fn set_failed(&mut self, kind: VolumeFailureType) {
        self.failure_mask |= kind.value() as i32;
    }
}

impl<'r> FromRow<'r, SqliteRow> for Volume {
    fn from_row(row: &'r SqliteRow) -> Result<Self, sqlx::Error> {
        let kind_str: String = row.try_get("source_kind")?;
        let source_kind = VolumeKind::from_db(&kind_str).ok_or_else(|| {
            sqlx::Error::Protocol(format!("unknown source_kind in DB: {kind_str}"))
        })?;
        Ok(Self {
            id: row.try_get("id")?,
            source_path: row.try_get("source_path")?,
            library_root_id: row.try_get("library_root_id")?,
            path_under_library_root: row.try_get("path_under_library_root")?,
            source_kind,
            display_title: row.try_get("display_title")?,
            page_count: row.try_get("page_count")?,
            disk_usage: row.try_get("disk_usage")?,
            indexed: row.try_get("indexed")?,
            failure_mask: row.try_get("failure_mask")?,
            mtime_ns: row.try_get("mtime_ns")?,
            volume_stat_sig: row.try_get("volume_stat_sig")?,
            content_fingerprint: row.try_get("content_fingerprint")?,
            created_at: row.try_get("created_at")?,
            updated_at: row.try_get("updated_at")?,
        })
    }
}

/// 标签项，JSON 键名 `"type"`（serde rename）。
///
/// `type`: `"path"`（自动，目录路径段）/ `"bracket"`（自动，显示标题括号）/ `"manual"`（用户手动创建）。
/// `disabled`: 软禁用标志；仅影响读路径可见性（读路径仅返回 disabled = 0 的标签），关联记录原样保留。
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct LabelItem {
    pub id: i64,
    #[serde(rename = "type")]
    pub label_type: String,
    pub name: String,
    pub disabled: bool,
}

/// 卷 API 响应结构体。
///
/// 通过 `impl From<&Volume> for VolumeInfo` 转换：`indexed`/`failed` 由位掩码映射为 bool，
/// `labels` 恒为空 Vec（仅单卷查询才通过 `get_labels` 加载）。
#[derive(Debug, Clone, Serialize)]
pub struct VolumeInfo {
    pub id: i64,
    pub source_path: String,
    pub source_kind: VolumeKind,
    pub display_title: String,
    pub page_count: i32,
    pub indexed: bool,
    pub failed: bool,
    pub labels: Vec<LabelItem>,
}

impl From<&Volume> for VolumeInfo {
    fn from(v: &Volume) -> Self {
        Self {
            id: v.id,
            source_path: v.source_path.clone(),
            source_kind: v.source_kind,
            display_title: v.display_title.clone(),
            page_count: v.page_count,
            indexed: v.indexed != 0,
            failed: v.is_failed(),
            labels: Vec::new(),
        }
    }
}

/// 卷列表查询参数。
///
/// 过滤为四条件交集、缺一即不限：库根、搜索词、标签、失败状态。
/// `failed` 三态：`Some(true)` 仅失败卷、`Some(false)` 仅非失败卷、`None` 不限。
/// `page` 从 0 开始；`per_page` 未设置表示不分页（返回全部命中记录），设置时配合 `page`
/// 分页。
/// `q` 仅做单引号转义，`sort`/`root` 通过 `format!()` 拼接——**注意 SQL 注入风险**。
#[derive(Debug, Deserialize)]
pub struct VolumeListQuery {
    pub root: Option<i64>,
    pub q: Option<String>,
    pub sort: Option<String>,
    pub page: Option<u32>,
    pub per_page: Option<u32>,
    pub label: Option<Vec<i64>>,
    /// 失败状态过滤：`Some(true)` 仅失败卷、`Some(false)` 仅非失败卷、`None` 不限。
    pub failed: Option<bool>,
}

/// 卷列表查询的服务返回结构：命中的卷记录与总条数。
pub struct VolumeRecordList {
    /// 本次查询命中的卷记录（按查询排序）
    pub records: Vec<Volume>,
    /// 符合条件的总条数
    pub total: i64,
}

/// 卷列表响应。
#[derive(Debug, Serialize)]
pub struct VolumeListResponse {
    pub items: Vec<VolumeInfo>,
    pub total: i64,
    pub page: u32,
    pub per_page: u32,
}

/// 单卷重新索引的响应：成功与失败以 `ok` 区分，两类形状互斥，不输出另一类的占位字段。
///
/// 成功 `{"ok": true, "volume": <卷条目>}`；失败 `{"ok": false, "error": "<原因文本>"}`。
#[derive(Debug)]
pub enum VolumeReindexResponse {
    /// 探测成功：携带更新后的卷条目（`labels` 为空）。
    Success { volume: VolumeInfo },
    /// 重新索引失败（探测失败或第一张图片读取失败）：携带本次失败原因文本（不落库、不持久化）。
    Failure { error: String },
}

impl Serialize for VolumeReindexResponse {
    fn serialize<S>(&self, serializer: S) -> Result<S::Ok, S::Error>
    where
        S: Serializer,
    {
        match self {
            Self::Success { volume } => {
                let mut state = serializer.serialize_struct("VolumeReindexResponse", 2)?;
                state.serialize_field("ok", &true)?;
                state.serialize_field("volume", volume)?;
                state.end()
            }
            Self::Failure { error } => {
                let mut state = serializer.serialize_struct("VolumeReindexResponse", 2)?;
                state.serialize_field("ok", &false)?;
                state.serialize_field("error", error)?;
                state.end()
            }
        }
    }
}

/// 单邻居查询响应（prev/next）。
///
/// `id`: 邻居卷 ID；无可用邻居/当前卷不存在/被过滤排除 → null。
#[derive(Debug, Serialize)]
pub struct NeighborResponse {
    pub id: Option<i64>,
}

/// 页索引查询响应。
#[derive(Debug, Serialize)]
pub struct VolumePageIndexResponse {
    pub page: u32,
}

/// 多邻居查询参数。
///
/// `direction`: "around" / "prev" / "next"；`count`: 返回条目总数（含当前卷）。
#[derive(Debug, Deserialize)]
pub struct VolumeNeighborsQuery {
    pub count: i64,
    pub direction: String, // "around" | "prev" | "next"
    pub root: Option<i64>,
    pub q: Option<String>,
    pub sort: Option<String>,
    pub label: Option<Vec<i64>>,
}

/// 多邻居查询响应。
///
/// `has_prev`/`has_next`: 当前卷非首/末卷时为 true。
#[derive(Debug, Serialize)]
pub struct VolumeNeighborsResponse {
    pub items: Vec<VolumeInfo>,
    pub has_prev: bool,
    pub has_next: bool,
}

/// 批量取页请求体：闭区间起止页号（0 起）。
#[derive(Debug, Deserialize)]
pub struct PageBatchRequest {
    pub start: usize,
    pub end: usize,
}

#[derive(Debug, Clone)]
pub struct PageData {
    /// 该页在卷内的 0 基页序，随数据返回以便自证页身份（诊断、将来批量 / 并发解码的排序与查回）。
    pub page_index: usize,
    pub bytes: Vec<u8>,
    pub mime: &'static str,
    pub width: u32,
    pub height: u32,
}

/// 读取结果：数据已就绪，或正在解压、待任务结束后重试。
pub enum Access<T> {
    /// 已就绪的数据。
    Ready(T),
    /// 正在解压的任务 id：请求方在任务成功后重试原请求。
    Accepted { task_id: String },
}

/// 扫描期按路径探测卷的结果：一次打开得到的「内容指纹 + 页数」。
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct VolumeProbe {
    /// 内容指纹（`<kind>:<hex64>`）。
    pub fingerprint: String,
    /// 页集合大小（卷内图片条目数）。
    pub page_count: i32,
}

#[derive(Debug, Clone, Serialize)]
pub struct PageCacheStats {
    pub entries: usize,
    pub total_bytes: u64,
    pub max_entries: usize,
    pub max_bytes: u64,
}

#[derive(Debug, Clone, Serialize)]
pub struct IOCacheStats {
    pub open_handles: usize,
    pub handle_ttl_secs: u64,
    pub sweep_interval_secs: u64,
}

fn default_true() -> bool {
    true
}

/// 重置请求体：三个开关缺省均为 true。
#[derive(Deserialize)]
pub struct ResetRequest {
    #[serde(default = "default_true")]
    pub clear_index: bool,
    #[serde(default = "default_true")]
    pub clear_labels: bool,
    #[serde(default = "default_true")]
    pub clear_thumbnails: bool,
}

#[cfg(test)]
mod tests {
    use super::*;

    fn sample_volume_info() -> VolumeInfo {
        VolumeInfo {
            id: 7,
            source_path: "/library/demo.zip".into(),
            source_kind: VolumeKind::Zip,
            display_title: "demo".into(),
            page_count: 3,
            indexed: true,
            failed: false,
            labels: Vec::new(),
        }
    }

    /// 按被测函数归组：测试路径为 `models::volume::tests::volume_reindex_response_serialize::<用例>`。
    mod volume_reindex_response_serialize {
        use super::*;

        #[test]
        fn success_serializes_only_ok_and_volume() {
            let json = serde_json::to_value(VolumeReindexResponse::Success {
                volume: sample_volume_info(),
            })
            .expect("成功响应应可序列化");
            let object = json.as_object().expect("成功响应应为 JSON 对象");
            assert_eq!(object.len(), 2, "成功响应只含 ok 与 volume：{json}");
            assert_eq!(object.get("ok"), Some(&serde_json::json!(true)));
            let volume = object
                .get("volume")
                .and_then(|v| v.as_object())
                .expect("成功响应应携带卷条目");
            assert_eq!(volume.get("id"), Some(&serde_json::json!(7)));
            assert_eq!(volume.get("failed"), Some(&serde_json::json!(false)));
            assert!(!object.contains_key("error"), "成功响应不应出现 error 字段");
        }

        #[test]
        fn failure_serializes_only_ok_and_error() {
            let json = serde_json::to_value(VolumeReindexResponse::Failure {
                error: "读取第一页失败".into(),
            })
            .expect("失败响应应可序列化");
            let object = json.as_object().expect("失败响应应为 JSON 对象");
            assert_eq!(object.len(), 2, "失败响应只含 ok 与 error：{json}");
            assert_eq!(object.get("ok"), Some(&serde_json::json!(false)));
            assert_eq!(
                object.get("error"),
                Some(&serde_json::json!("读取第一页失败"))
            );
            assert!(!object.contains_key("volume"), "失败响应不应出现 volume 字段");
        }
    }
}
