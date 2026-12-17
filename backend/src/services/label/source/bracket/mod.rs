// Copyright 2026 Arayuz
// SPDX-License-Identifier: AGPL-3.0-only

//! 显示标题括号标签来源。
//!
//! 能力：
//! - 从卷显示标题开头的括号组提取内容作为标签（类型固定为 `bracket`）
//! - 标签生成实现（`LabelGenerator`：来源元数据、标签类型声明、要注册的卷事件处理方列表与全库重算）
//! - 卷事件处理方（新增生成、改名重算、删卷清理、重置清空；与标签生成同为一个类的完整实现）
//!
//! 契约：
//! - 括号字符集为精确十对：`[]`、`()`、`（）`、`【】`、`{}`、`《》`、`〈〉`、`「」`、`『』`、`〔〕`
//! - 仅从标题开头提取连续括号组（组间空白不打断，遇正文即停），同型成对按嵌套深度闭合
//! - 纯数字括号组不产出标签
//! - 改名重算按差集增删：比较该卷现有 bracket 关联与新标题提取列表，只删不再属于新列表的、
//!   只插新增的，交集标签保留不动（`segment_order` 有变化才更新）；新增卷本无关联（差集退化为全插）；
//!   关联范围含禁用标签，组在标题中的出现序记录于关联表 `segment_order`
//! - 每次关联维护后清理本来源下已无引用的标签（删卷后、改名后旧标签变孤儿）；
//!   有引用（哪怕禁用中）的标签与 manual 类型一律保留
//! - 单类完整实现：`BracketGenerator` 同时承载标签生成与本来源全部卷事件处理方，构造时注入
//!   卷服务与标签服务；全库重算经卷服务读取全库卷记录，按当前显示标题括号组取值并经标签服务
//!   机制对齐本来源关联
//! - 每个卷事件处理方只读写本来源类型的标签与关联，manual 与其他来源不受影响；经标签服务
//!   机制方法维护关联与清理（新增 / 改名按载荷标题差集同步后清孤儿，删卷清关联后清孤儿，
//!   重置仅事件带 `clear_labels` 时清空本来源全部标签与关联）
//! - 元数据只经 `LabelGenerator::metadata()` 返回（`SourceMetadata` 字面）；要注册的卷事件
//!   处理方由 `volume_event_handlers()` 方法内的局部处理方对象实现并返回

use std::sync::Arc;

use async_trait::async_trait;

use crate::error::AppError;
use crate::models::label::{
    LabelGenerator, LabelType, LabelVolumeEventHandler, RecomputeSourceResult, SourceMetadata,
};
use crate::models::volume::VolumeListQuery;
use crate::models::volume_event::{
    EventContext, VolumeAddedEvent, VolumeEventHandler, VolumeRemovedEvent, VolumeRenamedEvent,
    VolumeResetEvent,
};
use crate::services::label::LabelService;
use crate::services::volume::VolumeService;

/// 本来源的类型标识（写入 / 查询该来源标签时的唯一取值来源）。
pub(super) const SOURCE_TYPE: &str = "bracket";

/// 精确十对括号（开、闭）。
const BRACKET_PAIRS: [(char, char); 10] = [
    ('[', ']'),
    ('(', ')'),
    ('（', '）'),
    ('【', '】'),
    ('{', '}'),
    ('《', '》'),
    ('〈', '〉'),
    ('「', '」'),
    ('『', '』'),
    ('〔', '〕'),
];

/// 若字符为某一对括号的开符号，返回该对的（开、闭）字符。
fn opening_pair(c: char) -> Option<(char, char)> {
    BRACKET_PAIRS.iter().copied().find(|(open, _)| *open == c)
}

/// 字符是否为十对括号中任一开 / 闭符号。
fn is_bracket_symbol(c: char) -> bool {
    BRACKET_PAIRS.iter().any(|(open, close)| *open == c || *close == c)
}

/// 显示标题括号来源的完整实现：标签生成（返回来源元数据与类型声明、经 `volume_event_handlers()`
/// 方法内的局部处理方对象返回要注册的卷事件处理方、按每卷的 `display_title` 开头括号组对齐
/// 本来源关联）。
pub(in crate::services::label) struct BracketGenerator {
    labels: LabelService,
    volumes: VolumeService,
}

impl BracketGenerator {
    /// 构造 bracket 来源标签生成实现，注入卷服务与标签服务。
    pub(in crate::services::label) fn new(volumes: VolumeService, labels: LabelService) -> Self {
        Self { labels, volumes }
    }

    /// 从显示标题开头提取括号组内容。
    ///
    /// 提取规则（本函数为唯一来源）：
    /// - 仅从标题开头提取：开头连续多个括号组全部提取，组间空白字符（半角与全角）不打断；
    ///   遇第一段正文（非空白且非开括号字符）即停止；标题中部与末尾的括号不匹配。
    /// - 括号同型成对（如 `]` 只闭合 `[`）、按嵌套深度寻找对应闭合符；未闭合即停止扫描
    ///   （此前已提取的保留）。
    /// - 某组内容含任一括号符号时整组跳过，从其闭合符之后继续检查后续组。
    /// - 组内容去首尾空白，为空或半角纯数字（`0-9`）不提取；内容原样保留（不做大小写 / 全半角归一）；
    ///   同一标题内保序去重。
    ///
    /// 示例：`[作者A] [作品B] 标题` → `["作者A", "作品B"]`；`[A[B]C][D]` → `["D"]`；
    /// `[A][B[A]` → `["A"]`（第二组未闭合即停）。
    fn extract_bracket_tags(title: &str) -> Vec<String> {
        let chars: Vec<char> = title.chars().collect();
        let mut result: Vec<String> = Vec::new();
        let mut i = 0;
        while i < chars.len() {
            let c = chars[i];
            if c.is_whitespace() {
                i += 1;
                continue;
            }
            let Some((open, close)) = opening_pair(c) else {
                break; // 遇到正文，停止扫描
            };

            // 同型成对、按嵌套深度寻找对应闭合符
            let mut depth = 1usize;
            let mut j = i + 1;
            let mut close_idx = None;
            while j < chars.len() {
                let cj = chars[j];
                if cj == open {
                    depth += 1;
                } else if cj == close {
                    depth -= 1;
                    if depth == 0 {
                        close_idx = Some(j);
                        break;
                    }
                }
                j += 1;
            }
            let Some(end) = close_idx else {
                break; // 未闭合，停止扫描（保留此前已提取）
            };

            let content: String = chars[i + 1..end].iter().collect();
            // 内容含任一括号符号 → 整组跳过，从其闭合符之后继续
            if !content.chars().any(is_bracket_symbol) {
                let trimmed = content.trim();
                let is_pure_numeric = trimmed.chars().all(|c| c.is_ascii_digit());
                if !trimmed.is_empty()
                    && !is_pure_numeric
                    && !result.iter().any(|t| t == trimmed)
                {
                    result.push(trimmed.to_string());
                }
            }
            i = end + 1;
        }
        result
    }
}

#[async_trait]
impl LabelGenerator for BracketGenerator {
    fn metadata(&self) -> SourceMetadata {
        SourceMetadata {
            source_type: SOURCE_TYPE,
            display_name: "括号识别",
        }
    }

    fn label_type(&self) -> Option<LabelType> {
        Some(LabelType {
            name: SOURCE_TYPE,
            display_name: "括号识别",
            order: 20,
        })
    }

    fn volume_event_handlers(&self) -> Vec<LabelVolumeEventHandler> {
        struct Handler {
            labels: LabelService,
        }

        // `VolumeAdded` 联动：为新入库卷按标题括号组生成并关联 bracket 标签。
        #[async_trait]
        impl VolumeEventHandler<VolumeAddedEvent> for Handler {
            fn name(&self) -> &'static str {
                "bracket 标签生成"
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
                                BracketGenerator::extract_bracket_tags(&e.snapshot.display_title),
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

        // `VolumeRenamed` 联动：按改名后的显示标题重算该批卷的 bracket 标签关联，
        // manual 与 path 映射不动。
        //
        // 重算语义：比较该批卷现有的 bracket 关联与新标题提取列表后差集增删——只删不再属于新标题的、
        // 只插新增的，交集标签保留不动（`segment_order` 为组在标题中的出现序，位置有变化的交集行只更新序、
        // 不删不插），缺失标签照常补建；禁用中的标签同样纳入关联（软禁用只由读路径的 `disabled = 0` 过滤承担）。
        // 新标题取自事件载荷（`new_title`），不重读库——处理方只依赖事件载荷，不必先由卷域改绑写好库。
        #[async_trait]
        impl VolumeEventHandler<VolumeRenamedEvent> for Handler {
            fn name(&self) -> &'static str {
                "bracket 标签重算"
            }

            async fn handle(
                &self,
                ctx: &mut EventContext<'_>,
                events: &[VolumeRenamedEvent],
            ) -> Result<(), AppError> {
                let pairs: Vec<(i64, Vec<String>)> = events
                    .iter()
                    .map(|event| {
                        (
                            event.id,
                            BracketGenerator::extract_bracket_tags(&event.new_title),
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

        // `VolumeRemoved` 联动：清理被删卷在本来源下的关联，并删除因此失去引用的 `bracket` 标签。
        //
        // 只清本来源类型——manual 与其他来源的关联不由本处理方触碰（manual 与 volume 事件无关）。
        #[async_trait]
        impl VolumeEventHandler<VolumeRemovedEvent> for Handler {
            fn name(&self) -> &'static str {
                "bracket 标签关联清理"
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
        // bracket 标签由本来源生成，重置时由本来源连标签带关联一并清理；manual 不是任何来源生成的，
        // 不在任何来源的清理范围内，其他来源各自清自身类型。
        #[async_trait]
        impl VolumeEventHandler<VolumeResetEvent> for Handler {
            fn name(&self) -> &'static str {
                "bracket 标签重置"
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
        let renamed: Arc<dyn VolumeEventHandler<VolumeRenamedEvent>> = Arc::new(Handler {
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
            LabelVolumeEventHandler::Renamed(renamed),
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
                    BracketGenerator::extract_bracket_tags(&volume.display_title),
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
mod extract {
    use super::*;

    #[test]
    fn extract_each_bracket_pair_is_supported() {
        for (open, close) in BRACKET_PAIRS {
            let title = format!("{open}标签{close} 标题");
            assert_eq!(
                BracketGenerator::extract_bracket_tags(&title),
                vec!["标签"],
                "括号对 {open}{close} 应可提取"
            );
        }
    }

    #[test]
    fn extract_consecutive_groups_and_whitespace() {
        assert_eq!(
            BracketGenerator::extract_bracket_tags("[作者A] [作品B] 标题"),
            vec!["作者A", "作品B"],
            "开头连续多组全提取，半角空白不打断"
        );
        assert_eq!(
            BracketGenerator::extract_bracket_tags("[作者A]\u{3000}【作品B】标题"),
            vec!["作者A", "作品B"],
            "全角空白不打断"
        );
    }

    #[test]
    fn extract_only_from_title_start() {
        assert_eq!(
            BracketGenerator::extract_bracket_tags("[作者A] 标题 (完结)"),
            vec!["作者A"],
            "中部与末尾括号不匹配"
        );
        assert_eq!(
            BracketGenerator::extract_bracket_tags("海贼王 [少年Jump]"),
            Vec::<String>::new(),
            "开头为正文即停止"
        );
        assert_eq!(
            BracketGenerator::extract_bracket_tags("标题[标签]"),
            Vec::<String>::new()
        );
    }

    #[test]
    fn extract_skips_group_containing_brackets_and_continues() {
        assert_eq!(
            BracketGenerator::extract_bracket_tags("[A[B]C][D]"),
            vec!["D"],
            "含嵌套括号的组整组跳过，继续检查后续组"
        );
    }

    #[test]
    fn extract_stops_at_unclosed_bracket() {
        assert_eq!(
            BracketGenerator::extract_bracket_tags("[A][B[A]"),
            vec!["A"],
            "第二组未闭合即停，保留此前已提取"
        );
        assert_eq!(
            BracketGenerator::extract_bracket_tags("[未闭合"),
            Vec::<String>::new()
        );
    }

    #[test]
    fn extract_trims_and_skips_empty() {
        assert_eq!(
            BracketGenerator::extract_bracket_tags("[] ()"),
            Vec::<String>::new(),
            "空组不提取"
        );
        assert_eq!(
            BracketGenerator::extract_bracket_tags("[  内容  ]"),
            vec!["内容"],
            "组内容去首尾空白"
        );
    }

    #[test]
    fn extract_dedups_within_title_preserving_order() {
        assert_eq!(
            BracketGenerator::extract_bracket_tags("[A][B][A]"),
            vec!["A", "B"],
            "同一标题内保序去重"
        );
    }

    #[test]
    fn extract_keeps_content_verbatim() {
        assert_eq!(
            BracketGenerator::extract_bracket_tags("[AbC]"),
            vec!["AbC"],
            "大小写不归一"
        );
        assert_eq!(
            BracketGenerator::extract_bracket_tags("[ＡＢ]"),
            vec!["ＡＢ"],
            "全半角不归一"
        );
    }

    #[test]
    fn extract_skips_group_with_other_bracket_inside() {
        assert_eq!(
            BracketGenerator::extract_bracket_tags("[A(B)C][D]"),
            vec!["D"],
            "内容含异型括号符号同样整组跳过，并继续检查后续组"
        );
    }

    #[test]
    fn extract_excludes_pure_ascii_numeric_groups() {
        assert_eq!(
            BracketGenerator::extract_bracket_tags("[123]标题"),
            Vec::<String>::new(),
            "半角纯数字组不产出标签"
        );
        assert_eq!(
            BracketGenerator::extract_bracket_tags("[ 123 ]标题"),
            Vec::<String>::new(),
            "组内容去首尾空白后为半角纯数字同样排除"
        );
    }

    #[test]
    fn extract_skips_pure_numeric_and_keeps_others_in_order() {
        assert_eq!(
            BracketGenerator::extract_bracket_tags("[A][123][B] 标题"),
            vec!["A", "B"],
            "纯数字组跳过，其余组保序保留"
        );
    }

    #[test]
    fn extract_keeps_non_pure_ascii_numeric_groups() {
        assert_eq!(
            BracketGenerator::extract_bracket_tags("[１２３]标题"),
            vec!["１２３"],
            "全角数字不是半角 0-9，照常保留"
        );
        assert_eq!(
            BracketGenerator::extract_bracket_tags("[123a]标题"),
            vec!["123a"],
            "含字母不算纯数字，照常保留"
        );
        assert_eq!(
            BracketGenerator::extract_bracket_tags("[Vol2]"),
            vec!["Vol2"],
            "字母与数字混合组照常保留"
        );
        assert_eq!(
            BracketGenerator::extract_bracket_tags("[−12]"),
            vec!["−12"],
            "含负号不算纯数字，照常保留"
        );
        assert_eq!(
            BracketGenerator::extract_bracket_tags("[3.14]"),
            vec!["3.14"],
            "含小数点不算纯数字，照常保留"
        );
    }
}
