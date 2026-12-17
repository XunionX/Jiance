// Copyright 2026 Arayuz
// SPDX-License-Identifier: AGPL-3.0-only

//! 路径分段标签来源。
//!
//! 能力：
//! - 从卷的路径派生字段提取目录分段作为标签（类型固定为 `path`）
//! - 标签生成实现（`LabelGenerator`：来源元数据、标签类型声明、要注册的卷事件处理方列表与全库重算）
//! - 卷事件处理方（新增生成、移动重算、删卷清理、重置清空；与标签生成同为一个类的完整实现）
//!
//! 契约：
//! - 分段口径：`path_under_library_root`（卷所在父目录相对库根的路径，不含卷自身名字）
//!   按 `/` 切分、去空段并保序去重——`"A/B"` → `["A", "B"]`，`"A/A"` → `["A"]`，
//!   卷直接在库根下（空串）→ `[]`
//! - 移动重算按差集增删：比较该卷现有 path 关联与新路径分段列表，只删不再属于新路径的、
//!   只插新增的，交集段保留不动（`segment_order` 有变化才更新）；新增卷本无关联（差集退化为全插）
//! - 每次关联维护后清理本来源下已无引用的标签（删卷后、移动后旧标签变孤儿）；
//!   有引用（哪怕禁用中）的标签与 manual 类型一律保留
//! - 段顺序记录于关联表 `segment_order`
//! - 单类完整实现：`PathGenerator` 同时承载标签生成与本来源全部卷事件处理方，构造时注入
//!   卷服务与标签服务；全库重算经卷服务读取全库卷记录，按当前路径分段取值并经标签服务机制
//!   对齐本来源关联
//! - 每个卷事件处理方只读写本来源类型的标签与关联，manual 与其他来源不受影响；经标签服务
//!   机制方法维护关联与清理（新增 / 移动按快照路径差集同步后清孤儿，删卷清关联后清孤儿，
//!   重置仅事件带 `clear_labels` 时清空本来源全部标签与关联）
//! - 元数据只经 `LabelGenerator::metadata()` 返回（`SourceMetadata` 字面）；要注册的卷事件
//!   处理方由 `volume_event_handlers()` 方法内的局部处理方对象实现并返回

use std::collections::HashSet;
use std::sync::Arc;

use async_trait::async_trait;

use crate::error::AppError;
use crate::models::label::{
    LabelGenerator, LabelType, LabelVolumeEventHandler, RecomputeSourceResult, SourceMetadata,
};
use crate::models::volume::VolumeListQuery;
use crate::models::volume_event::{
    EventContext, VolumeAddedEvent, VolumeEventHandler, VolumeMovedEvent, VolumeRemovedEvent,
    VolumeResetEvent,
};
use crate::services::label::LabelService;
use crate::services::volume::VolumeService;

/// 本来源的类型标识（写入 / 查询该来源标签时的唯一取值来源）。
pub(super) const SOURCE_TYPE: &str = "path";

/// 路径分段来源的完整实现：标签生成（返回来源元数据与类型声明、经 `volume_event_handlers()`
/// 方法内的局部处理方对象返回要注册的卷事件处理方、按每卷的 `path_under_library_root` 目录
/// 分段对齐本来源关联）。
pub(in crate::services::label) struct PathGenerator {
    labels: LabelService,
    volumes: VolumeService,
}

impl PathGenerator {
    /// 构造 path 来源标签生成实现，注入卷服务与标签服务。
    pub(in crate::services::label) fn new(volumes: VolumeService, labels: LabelService) -> Self {
        Self { labels, volumes }
    }

    /// 提取卷路径派生字段的目录分段（口径见模块头注释）。
    ///
    /// 参数取自卷记录的路径派生字段；新增生成、移动重算与全库重算复用同一规则。分段去空、
    /// 保序去重（与 bracket 来源同口径）。
    ///
    /// 示例：`A/B` → `["A", "B"]`；`A/A` → `["A"]`
    fn path_segments(path_under_root: &str) -> Vec<String> {
        let mut seen: HashSet<&str> = HashSet::new();
        path_under_root
            .split('/')
            .filter(|s| !s.is_empty())
            .filter(|s| seen.insert(*s))
            .map(|s| s.to_string())
            .collect()
    }
}

#[async_trait]
impl LabelGenerator for PathGenerator {
    fn metadata(&self) -> SourceMetadata {
        SourceMetadata {
            source_type: SOURCE_TYPE,
            display_name: "路径目录",
        }
    }

    fn label_type(&self) -> Option<LabelType> {
        Some(LabelType {
            name: SOURCE_TYPE,
            display_name: "路径目录",
            order: 10,
        })
    }

    fn volume_event_handlers(&self) -> Vec<LabelVolumeEventHandler> {
        struct Handler {
            labels: LabelService,
        }

        // `VolumeAdded` 联动：为新入库卷按路径分段生成并关联 path 标签。
        #[async_trait]
        impl VolumeEventHandler<VolumeAddedEvent> for Handler {
            fn name(&self) -> &'static str {
                "path 标签生成"
            }

            async fn handle(
                &self,
                ctx: &mut EventContext<'_>,
                events: &[VolumeAddedEvent],
            ) -> Result<(), AppError> {
                let added_ids = ctx.added_ids().to_vec();
                let pairs: Vec<(i64, Vec<String>)> = events
                    .iter()
                    .enumerate()
                    .filter_map(|(i, e)| {
                        added_ids.get(i).copied().flatten().map(|id| {
                            (
                                id,
                                PathGenerator::path_segments(&e.snapshot.path_under_library_root),
                            )
                        })
                    })
                    .collect();
                self.labels
                    .associate_source_tags(ctx.tx(), SOURCE_TYPE, &pairs)
                    .await?;
                self.labels
                    .cleanup_orphan_source_labels(ctx.tx(), SOURCE_TYPE)
                    .await
            }
        }

        // `VolumeMoved` 联动：按移动后的路径重算该批卷的 path 标签，manual 映射不动。
        //
        // 重算语义：比较该批卷现有的 path 关联与新路径分段列表后差集增删——只删不再属于新路径的、
        // 只插新增的，交集段保留不动（`segment_order` 为路径层级序，位置有变化的交集行只更新序、不删不插），
        // 缺失标签照常补建；禁用中的标签同样纳入关联（软禁用只由读路径的 `disabled = 0` 过滤承担）。
        // 新路径取自事件载荷的快照（`path_under_library_root`），不重读库——处理方只依赖事件载荷，
        // 不必先由卷域改绑写好库。
        #[async_trait]
        impl VolumeEventHandler<VolumeMovedEvent> for Handler {
            fn name(&self) -> &'static str {
                "path 标签重算"
            }

            async fn handle(
                &self,
                ctx: &mut EventContext<'_>,
                events: &[VolumeMovedEvent],
            ) -> Result<(), AppError> {
                let pairs: Vec<(i64, Vec<String>)> = events
                    .iter()
                    .map(|event| {
                        (
                            event.id,
                            PathGenerator::path_segments(&event.snapshot.path_under_library_root),
                        )
                    })
                    .collect();
                self.labels
                    .associate_source_tags(ctx.tx(), SOURCE_TYPE, &pairs)
                    .await?;
                self.labels
                    .cleanup_orphan_source_labels(ctx.tx(), SOURCE_TYPE)
                    .await
            }
        }

        // `VolumeRemoved` 联动：清理被删卷在本来源下的关联，并删除因此失去引用的 `path` 标签。
        //
        // 只清本来源类型——manual 与其他来源的关联不由本处理方触碰（manual 与 volume 事件无关）。
        #[async_trait]
        impl VolumeEventHandler<VolumeRemovedEvent> for Handler {
            fn name(&self) -> &'static str {
                "path 标签关联清理"
            }

            async fn handle(
                &self,
                ctx: &mut EventContext<'_>,
                events: &[VolumeRemovedEvent],
            ) -> Result<(), AppError> {
                let ids: Vec<i64> = events.iter().map(|e| e.id).collect();
                self.labels
                    .delete_source_mappings(ctx.tx(), SOURCE_TYPE, &ids)
                    .await?;
                self.labels
                    .cleanup_orphan_source_labels(ctx.tx(), SOURCE_TYPE)
                    .await
            }
        }

        // `VolumeReset` 联动：仅当事件带 `clear_labels` 时清空本来源在全库的全部标签与关联。
        //
        // 全库重置的清标签是「清空本来源数据」而非按卷批清理：删除本来源类型的全部关联行与全部
        // 标签实体（含禁用中、有引用者一并删除），不表达为「对该批卷清关联 + 孤儿清理」。归属理由：
        // path 标签由本来源生成，重置时由本来源连标签带关联一并清理；manual 不是任何来源生成的，
        // 不在任何来源的清理范围内，其他来源各自清自身类型。
        #[async_trait]
        impl VolumeEventHandler<VolumeResetEvent> for Handler {
            fn name(&self) -> &'static str {
                "path 标签重置"
            }

            async fn handle(
                &self,
                ctx: &mut EventContext<'_>,
                events: &[VolumeResetEvent],
            ) -> Result<(), AppError> {
                if !events.iter().any(|e| e.clear_labels) {
                    return Ok(());
                }
                self.labels.clear_source_labels(ctx.tx(), SOURCE_TYPE).await
            }
        }

        let added: Arc<dyn VolumeEventHandler<VolumeAddedEvent>> = Arc::new(Handler {
            labels: self.labels.clone(),
        });
        let moved: Arc<dyn VolumeEventHandler<VolumeMovedEvent>> = Arc::new(Handler {
            labels: self.labels.clone(),
        });
        let removed: Arc<dyn VolumeEventHandler<VolumeRemovedEvent>> = Arc::new(Handler {
            labels: self.labels.clone(),
        });
        let reset: Arc<dyn VolumeEventHandler<VolumeResetEvent>> = Arc::new(Handler {
            labels: self.labels.clone(),
        });
        vec![
            LabelVolumeEventHandler::Added(added),
            LabelVolumeEventHandler::Moved(moved),
            LabelVolumeEventHandler::Removed(removed),
            LabelVolumeEventHandler::Reset(reset),
        ]
    }

    async fn recompute(&self) -> Result<RecomputeSourceResult, AppError> {
        let result = self
            .volumes
            .list_volumes(VolumeListQuery {
                root: None,
                q: None,
                sort: None,
                page: None,
                per_page: None,
                label: None,
                failed: None,
            })
            .await?;
        let pairs: Vec<(i64, Vec<String>)> = result
            .records
            .iter()
            .map(|volume| {
                (
                    volume.id,
                    PathGenerator::path_segments(&volume.path_under_library_root),
                )
            })
            .collect();
        let stats = self
            .labels
            .recompute_source_tags(SOURCE_TYPE, &pairs)
            .await?;
        Ok(RecomputeSourceResult {
            source_type: SOURCE_TYPE.to_string(),
            volume_count: result.records.len() as i64,
            added_count: stats.inserted,
            removed_count: stats.deleted,
            order_updated_count: stats.reordered,
        })
    }
}

#[cfg(test)]
mod path_segments {
    use super::*;

    #[test]
    fn path_segments_single_dir() {
        assert_eq!(PathGenerator::path_segments("A"), vec!["A"]);
    }

    #[test]
    fn path_segments_deep() {
        assert_eq!(
            PathGenerator::path_segments("系列/作者/作品"),
            vec!["系列", "作者", "作品"]
        );
    }

    #[test]
    fn path_segments_at_library_root_is_empty() {
        assert_eq!(
            PathGenerator::path_segments(""),
            Vec::<String>::new(),
            "卷直接在库根下（父目录路径空串）→ 无标签"
        );
    }

    #[test]
    fn path_segments_ignores_empty_segments() {
        assert_eq!(PathGenerator::path_segments("/A//B/"), vec!["A", "B"]);
    }

    /// 同层重复目录名保序去重（与 bracket 来源同口径，避免同一标签重复关联）。
    #[test]
    fn path_segments_dedups_preserving_order() {
        assert_eq!(
            PathGenerator::path_segments("A/A/B"),
            vec!["A", "B"],
            "重复段只保留首次出现位置"
        );
    }
}
