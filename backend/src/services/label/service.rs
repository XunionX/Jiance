// Copyright 2026 Arayuz
// SPDX-License-Identifier: AGPL-3.0-only

//! 标签业务服务实现。
//!
//! 能力：
//! - 标签实体的列表、创建、重命名、删除与禁用状态切换
//! - 来源同步的关联维护与清理（事务内，仅作用于对应来源类型）
//! - 生成器清单与标签类型清单（含手动类型）读取
//! - 标签类型完整属性（可编辑 / 可禁用）的内部记录与权限判定
//! - 全库重算调度（校验与按实现清单逐来源执行）
//!
//! 注意：列表过滤与批量关联维护用 `format!()` 拼接动态 SQL 片段，动态值仅做单引号转义。

use std::collections::{HashMap, HashSet};
use std::sync::Arc;

use sqlx::{SqliteConnection, SqlitePool};

use crate::error::{not_found_or, AppError};
use crate::models::label::{
    Label, LabelGenerator, LabelInfo, LabelType, MANUAL_LABEL_TYPE, RecomputeSourceResult,
    TYPE_MANUAL,
};
use crate::util::sql::esc_literal;

/// 单批关联同步的差集统计。
#[derive(Debug, Clone, Copy, Default)]
pub(super) struct AssociationStats {
    /// 新增关联行数
    pub inserted: i64,
    /// 删除关联行数
    pub deleted: i64,
    /// `segment_order` 有变化并更新的关联行数
    pub reordered: i64,
}

/// 标签类型的完整属性记录（标签域内部定义）：声明信息与权限属性。
///
/// 权限属性由标签域固定：手动类型可编辑、不可禁用；外部注册的生成器类型不可编辑、可禁用。
#[derive(Debug, Clone, Copy)]
struct RegisteredLabelType {
    label_type: LabelType,
    editable: bool,
    can_disable: bool,
}

/// 标签业务服务：标签实体、关联维护与来源登记的统一入口。
#[derive(Clone)]
pub struct LabelService {
    pool: SqlitePool,
    generators: Vec<Arc<dyn LabelGenerator>>,
    label_types: Vec<RegisteredLabelType>,
}

impl LabelService {
    /// 构造标签服务（标签类型清单初始仅含手动类型，已注册实现为空）。
    pub(super) fn new(pool: SqlitePool) -> Self {
        Self {
            pool,
            generators: Vec::new(),
            label_types: vec![RegisteredLabelType {
                label_type: MANUAL_LABEL_TYPE,
                editable: true,
                can_disable: false,
            }],
        }
    }

    /// 注册一个标签生成实现（组装期逐个注册，按注册次序追加）；实现声明了标签类型时以固定属性
    /// （不可编辑、可禁用）同步登记其类型。
    pub(super) fn register_generator(&mut self, generator: Arc<dyn LabelGenerator>) {
        if let Some(label_type) = generator.label_type() {
            self.label_types.push(RegisteredLabelType {
                label_type,
                editable: false,
                can_disable: true,
            });
        }
        self.generators.push(generator);
    }

    // ---- 标签 CRUD ----

    /// 查询标签列表。
    ///
    /// 支持按名称搜索（`q`，LIKE 匹配）、类型过滤（`type_filter`）和禁用状态过滤（`disabled`）。
    /// 结果按名称排序。
    ///
    /// 注意：`q`/`type_filter` 通过 `format!()` 拼接 SQL，仅做单引号转义，存在 SQL 注入风险。
    pub async fn list(
        &self,
        q: Option<&str>,
        type_filter: Option<&str>,
        disabled: Option<bool>,
    ) -> Result<Vec<Label>, AppError> {
        let mut sql = String::from(
            "SELECT id, type as label_type, name, disabled, created_at, updated_at FROM label WHERE 1=1",
        );
        if let Some(q) = q {
            let escaped = esc_literal(q);
            sql.push_str(&format!(" AND name LIKE '%{}%'", escaped));
        }
        if let Some(t) = type_filter {
            let escaped = esc_literal(t);
            sql.push_str(&format!(" AND type = '{}'", escaped));
        }
        if let Some(d) = disabled {
            sql.push_str(&format!(" AND disabled = {}", if d { 1 } else { 0 }));
        }
        sql.push_str(" ORDER BY name");
        let labels = sqlx::query_as::<_, Label>(&sql)
            .fetch_all(&self.pool)
            .await?;
        Ok(labels)
    }

    /// 将标签数据补上可禁用判定（按类型内部记录的属性），组装为对外行结构。
    fn to_info(&self, label: Label) -> LabelInfo {
        let can_disable = self
            .label_type_of(&label.label_type)
            .is_some_and(|record| record.can_disable);
        LabelInfo::new(label, can_disable)
    }

    /// 查询标签列表行：在 [`Self::list`] 结果上按类型内部记录的属性补 `can_disable`。
    ///
    /// `can_disable` = 该标签类型内部记录的 `can_disable` 属性（`path`/`bracket` 为 true，`manual`
    /// 与未知类型为 false），供 API 直接外露给前端决定是否渲染禁用/启用按钮。
    pub async fn list_infos(
        &self,
        q: Option<&str>,
        type_filter: Option<&str>,
        disabled: Option<bool>,
    ) -> Result<Vec<LabelInfo>, AppError> {
        let labels = self.list(q, type_filter, disabled).await?;
        Ok(labels.into_iter().map(|label| self.to_info(label)).collect())
    }

    // ---- 标签 CRUD（供 handler 调用）----

    /// 创建手动标签。
    ///
    /// 创建类型为 `manual` 的标签，名称不能为空，同类型+名称组合必须唯一。
    /// 返回对外行结构（不含落库时间戳）。
    ///
    /// 错误路径：400（名称为空）、409（标签已存在）。
    pub async fn create(&self, name: String) -> Result<LabelInfo, AppError> {
        if name.trim().is_empty() {
            return Err(AppError::BadRequest("标签名称不能为空".into()));
        }
        match sqlx::query_as::<_, Label>(
            "INSERT INTO label (type, name) VALUES (?, ?) \
             RETURNING id, type as label_type, name, disabled, created_at, updated_at"
        )
        .bind(TYPE_MANUAL)
        .bind(&name)
        .fetch_one(&self.pool)
        .await
        {
            Ok(label) => Ok(self.to_info(label)),
            Err(sqlx::Error::Database(e)) if e.is_unique_violation() => {
                Err(AppError::Conflict("标签已存在".into()))
            }
            Err(e) => Err(e.into()),
        }
    }

    /// 重命名标签。
    ///
    /// 仅允许重命名类型可编辑的标签（`manual` 类型），新名称不能为空且不能与现有标签冲突。
    /// 不可编辑类型（自动来源类型与未知类型）不可重命名。
    /// 返回对外行结构（不含落库时间戳）。
    ///
    /// 错误路径：404（标签不存在）、409（名称冲突）、400（非手动标签或名称为空）。
    pub async fn rename(&self, id: i64, name: String) -> Result<LabelInfo, AppError> {
        let row_opt: Option<(String,)> = sqlx::query_as("SELECT type FROM label WHERE id = ?")
            .bind(id)
            .fetch_optional(&self.pool)
            .await?;
        let row = not_found_or(row_opt, "标签", id)?;

        let editable = self
            .label_type_of(&row.0)
            .is_some_and(|record| record.editable);
        if !editable {
            return Err(AppError::BadRequest("只能修改手动标签的名称".into()));
        }
        if name.trim().is_empty() {
            return Err(AppError::BadRequest("标签名称不能为空".into()));
        }

        match sqlx::query_as::<_, Label>(
            "UPDATE label SET name = ?, updated_at = datetime('now') WHERE id = ? \
             RETURNING id, type as label_type, name, disabled, created_at, updated_at"
        )
        .bind(&name)
        .bind(id)
        .fetch_one(&self.pool)
        .await
        {
            Ok(label) => Ok(self.to_info(label)),
            Err(sqlx::Error::Database(e)) if e.is_unique_violation() => {
                Err(AppError::Conflict("标签名称已存在".into()))
            }
            Err(e) => Err(e.into()),
        }
    }

    /// 设置标签禁用状态。
    ///
    /// 仅允许类型可禁用的标签（自动标签，如 `path`/`bracket`）切换禁用状态；`manual`
    /// 类型禁止禁用，未知类型拒绝。
    /// 禁用为软禁用：只置 `disabled = 1`，`volume_label_mapping` 关联原样保留；隐藏由读路径的
    /// `disabled = 0` 过滤承担。启用只置回 `disabled = 0`，关联即时可用，无需重新扫描。
    /// 返回对外行结构（不含落库时间戳）。
    ///
    /// 错误路径：404（标签不存在）、400（未知类型、不可禁用类型或手动标签）。
    pub async fn set_disabled(&self, id: i64, disabled: bool) -> Result<LabelInfo, AppError> {
        let row_opt: Option<(String,)> = sqlx::query_as("SELECT type FROM label WHERE id = ?")
            .bind(id)
            .fetch_optional(&self.pool)
            .await?;
        let row = not_found_or(row_opt, "标签", id)?;

        let Some(record) = self.label_type_of(&row.0) else {
            return Err(AppError::BadRequest("未知标签类型".into()));
        };
        if !record.can_disable {
            return Err(AppError::BadRequest("该类型的标签不可禁用".into()));
        }

        let d_int: i32 = if disabled { 1 } else { 0 };
        sqlx::query("UPDATE label SET disabled = ?, updated_at = datetime('now') WHERE id = ?")
            .bind(d_int)
            .bind(id)
            .execute(&self.pool)
            .await?;
        let row_opt: Option<Label> = sqlx::query_as::<_, Label>(
            "SELECT id, type as label_type, name, disabled, created_at, updated_at FROM label WHERE id = ?",
        )
        .bind(id)
        .fetch_optional(&self.pool)
        .await?;
        let label = not_found_or(row_opt, "标签", id)?;
        Ok(self.to_info(label))
    }

    /// 删除标签。
    ///
    /// 仅允许删除类型可编辑的标签（`manual` 类型），删除时会级联删除 `volume_label_mapping` 中的关联记录。
    /// 不可编辑类型（自动来源类型与未知类型）不可删除。
    ///
    /// 错误路径：404（标签不存在）、400（非手动标签）。
    pub async fn delete(&self, id: i64) -> Result<(), AppError> {
        let row_opt: Option<(String,)> = sqlx::query_as("SELECT type FROM label WHERE id = ?")
            .bind(id)
            .fetch_optional(&self.pool)
            .await?;
        let row = not_found_or(row_opt, "标签", id)?;
        if !self
            .label_type_of(&row.0)
            .is_some_and(|record| record.editable)
        {
            return Err(AppError::BadRequest("只能删除手动创建的标签".into()));
        }
        sqlx::query("DELETE FROM volume_label_mapping WHERE label_id = ?")
            .bind(id)
            .execute(&self.pool)
            .await?;
        sqlx::query("DELETE FROM label WHERE id = ?")
            .bind(id)
            .execute(&self.pool)
            .await?;
        Ok(())
    }

    // ---- 来源登记清单 ----

    /// 已注册的标签生成实现清单（按注册次序）。
    pub fn label_generators(&self) -> Vec<Arc<dyn LabelGenerator>> {
        self.generators.clone()
    }

    /// 标签类型声明清单：按入列次序（手动类型在前，已登记实现声明的类型随后）返回声明副本，不含权限属性。
    pub fn label_types(&self) -> Vec<LabelType> {
        self.label_types
            .iter()
            .map(|record| record.label_type)
            .collect()
    }

    /// 按类型名查找内部记录（含声明信息与权限属性）。
    fn label_type_of(&self, name: &str) -> Option<&RegisteredLabelType> {
        self.label_types
            .iter()
            .find(|record| record.label_type.name == name)
    }

    // ---- 全库重算 ----

    /// 全库重算选中来源的标签关联。
    ///
    /// `sources` 为选中的来源类型列表；空列表或含未登记来源类型（含 `manual` 与未知类型）以
    /// 参数错误拒绝，校验在任何写操作前完成。去重保序后按来源类型与实现清单中
    /// `metadata().source_type` 匹配查找并逐来源执行：各来源实现自行经卷服务读取所需卷数据、
    /// 经标签服务机制对齐本来源的标签与关联并清理无引用标签（每个来源各自提交）。
    ///
    /// 返回按请求顺序（去重后）的逐来源摘要。
    ///
    /// 错误路径：400（来源列表为空或含未登记来源类型）、500（已登记来源缺少对应实现）。
    pub async fn recompute(
        &self,
        sources: &[String],
    ) -> Result<Vec<RecomputeSourceResult>, AppError> {
        if sources.is_empty() {
            return Err(AppError::BadRequest("重算来源列表不能为空".into()));
        }

        let mut seen: HashSet<&str> = HashSet::new();
        let mut source_types: Vec<&str> = Vec::new();
        for source_type in sources {
            if seen.insert(source_type.as_str()) {
                source_types.push(source_type.as_str());
            }
        }
        for &source_type in &source_types {
            if !is_registered(&self.generators, source_type) {
                return Err(AppError::BadRequest(format!(
                    "未登记的标签来源类型：{}",
                    source_type
                )));
            }
        }

        let mut results = Vec::with_capacity(source_types.len());
        for &source_type in &source_types {
            let generator = self
                .generators
                .iter()
                .find(|generator| generator.metadata().source_type == source_type)
                .ok_or_else(|| {
                    AppError::Internal(format!("标签来源 {} 缺少对应实现", source_type))
                })?;
            results.push(generator.recompute().await?);
        }
        Ok(results)
    }

    /// 在一个事务内对齐某来源的标签关联并清理无引用标签，返回差集统计。
    ///
    /// 供来源实现的全库重算调用：先差集同步关联，再清理该来源无引用标签，全部成功才提交。
    pub(super) async fn recompute_source_tags(
        &self,
        source_type: &str,
        pairs: &[(i64, Vec<String>)],
    ) -> Result<AssociationStats, AppError> {
        let mut tx = self.pool.begin().await?;
        let stats = self
            .associate_source_tags(&mut tx, source_type, pairs)
            .await?;
        self.cleanup_orphan_source_labels(&mut tx, source_type)
            .await?;
        tx.commit().await?;
        Ok(stats)
    }

    // ---- 来源同步的关联机制（卷事件事务内调用）----

    /// 在事务内为一批卷同步某来源的标签与关联（差集增删）。
    ///
    /// `pairs` 为 `(卷 id, 该卷的有序标签名)`。同步口径是「比较现有关联与新标签列表后生成增删列表」：
    /// 只删现有关联中不再属于新列表的、只插新列表中新增的，交集（卷 + 标签）保留不动——
    /// `volume_label_mapping` 行 id 不变；交集里 `segment_order` 确有变化的行做批量 UPDATE，不删不插。
    /// 标签实体跨批去重后批量 `INSERT ... ON CONFLICT(type, name) DO NOTHING`（复用同类型同名标签）；
    /// 关联范围为该来源全部标签（含禁用——软禁用只由读路径的 `disabled = 0` 过滤承担）。
    ///
    /// 返回本次差集的统计（新增 / 删除 / 顺序更新的关联行数）；`pairs` 为空时返回全 0 统计。
    /// 新增卷本无关联，差集逻辑天然退化为全插，故新增与移动 / 改名定向重算共用本实现。
    pub(super) async fn associate_source_tags(
        &self,
        tx: &mut SqliteConnection,
        source_type: &str,
        pairs: &[(i64, Vec<String>)],
    ) -> Result<AssociationStats, AppError> {
        if pairs.is_empty() {
            return Ok(AssociationStats::default());
        }

        // 跨批去重标签名（保序）
        let mut seen: HashSet<&str> = HashSet::new();
        let mut names: Vec<&str> = Vec::new();
        for (_, tags) in pairs {
            for tag in tags {
                if seen.insert(tag.as_str()) {
                    names.push(tag.as_str());
                }
            }
        }

        // 批量补建缺失标签（同类型同名已存在则跳过）
        for chunk in names.chunks(500) {
            let placeholders = vec!["(?, ?)"; chunk.len()].join(",");
            let sql = format!(
                "INSERT INTO label (type, name) VALUES {} ON CONFLICT(type, name) DO NOTHING",
                placeholders
            );
            let mut query = sqlx::query(&sql);
            for name in chunk {
                query = query.bind(source_type).bind(*name);
            }
            query.execute(&mut *tx).await?;
        }

        // 按名称取该来源全部标签 id（含禁用中的）
        let rows: Vec<(i64, String)> =
            sqlx::query_as("SELECT id, name FROM label WHERE type = ?")
                .bind(source_type)
                .fetch_all(&mut *tx)
                .await?;
        let name_to_id: HashMap<String, i64> = rows.into_iter().map(|(id, n)| (n, id)).collect();

        // 目标关联列表（卷 + 标签 + 有序位置）
        let mut desired: Vec<(i64, i64, i64)> = Vec::new();
        for (volume_id, tags) in pairs {
            for (order, tag) in tags.iter().enumerate() {
                if let Some(&label_id) = name_to_id.get(tag) {
                    desired.push((*volume_id, label_id, order as i64));
                }
            }
        }

        // 该批卷在本来源下的现有关联（含关联行 id 与 segment_order），用于差集比对
        let volume_ids: Vec<String> = pairs.iter().map(|(id, _)| id.to_string()).collect();
        let existing: Vec<(i64, i64, i64, i64)> = sqlx::query_as(&format!(
            "SELECT vlm.id, vlm.volume_id, vlm.label_id, vlm.segment_order \
             FROM volume_label_mapping vlm \
             JOIN label l ON l.id = vlm.label_id \
             WHERE vlm.volume_id IN ({}) AND l.type = ?",
            volume_ids.join(",")
        ))
        .bind(source_type)
        .fetch_all(&mut *tx)
        .await?;

        let desired_keys: HashSet<(i64, i64)> = desired.iter().map(|(v, l, _)| (*v, *l)).collect();
        let existing_by_key: HashMap<(i64, i64), (i64, i64)> = existing
            .iter()
            .map(|(id, v, l, o)| ((*v, *l), (*id, *o)))
            .collect();

        // 差集：删（现有不在目标中）、插（目标不在现有中）、改序（交集里位置变化）
        let delete_ids: Vec<i64> = existing
            .iter()
            .filter(|(_, v, l, _)| !desired_keys.contains(&(*v, *l)))
            .map(|(id, _, _, _)| *id)
            .collect();
        let mut insert_rows: Vec<(i64, i64, i64)> = Vec::new();
        let mut update_rows: Vec<(i64, i64)> = Vec::new();
        for (v, l, o) in &desired {
            match existing_by_key.get(&(*v, *l)) {
                Some((id, old_order)) => {
                    if old_order != o {
                        update_rows.push((*id, *o));
                    }
                }
                None => insert_rows.push((*v, *l, *o)),
            }
        }

        let stats = AssociationStats {
            inserted: insert_rows.len() as i64,
            deleted: delete_ids.len() as i64,
            reordered: update_rows.len() as i64,
        };

        // 批量删除差集（按关联行 id）
        for chunk in delete_ids.chunks(500) {
            let ids: Vec<String> = chunk.iter().map(|id| id.to_string()).collect();
            sqlx::query(&format!(
                "DELETE FROM volume_label_mapping WHERE id IN ({})",
                ids.join(",")
            ))
            .execute(&mut *tx)
            .await?;
        }

        // 批量插入差集（仅新增关联）
        for chunk in insert_rows.chunks(500) {
            let parts: Vec<String> = chunk
                .iter()
                .map(|(v, l, o)| format!("({},{},{})", v, l, o))
                .collect();
            sqlx::query(&format!(
                "INSERT INTO volume_label_mapping (volume_id, label_id, segment_order) VALUES {}",
                parts.join(",")
            ))
            .execute(&mut *tx)
            .await?;
        }

        // 批量更新交集里真正变化的 segment_order（不删不插，仅改位置）
        for chunk in update_rows.chunks(500) {
            let mut case = String::from("CASE id");
            for (id, order) in chunk {
                case.push_str(&format!(" WHEN {} THEN {}", id, order));
            }
            case.push_str(" END");
            let ids: Vec<String> = chunk.iter().map(|(id, _)| id.to_string()).collect();
            sqlx::query(&format!(
                "UPDATE volume_label_mapping SET segment_order = {} WHERE id IN ({})",
                case,
                ids.join(",")
            ))
            .execute(&mut *tx)
            .await?;
        }
        Ok(stats)
    }

    /// 删除某来源在一批卷上的全部关联（仅限本来源类型）。
    ///
    /// 在扫描事务内调用，随扫描事务提交 / 回滚；只清指定来源类型的关联行，manual 与其他
    /// 来源的关联不受影响。删卷处理方在清关联后应再调 [`Self::cleanup_orphan_source_labels`]
    /// 删除因此失去引用的标签实体。
    pub(super) async fn delete_source_mappings(
        &self,
        tx: &mut SqliteConnection,
        source_type: &str,
        volume_ids: &[i64],
    ) -> Result<(), AppError> {
        if volume_ids.is_empty() {
            return Ok(());
        }
        let ids: Vec<String> = volume_ids.iter().map(|id| id.to_string()).collect();
        sqlx::query(&format!(
            "DELETE FROM volume_label_mapping WHERE volume_id IN ({}) \
             AND label_id IN (SELECT id FROM label WHERE type = ?)",
            ids.join(",")
        ))
        .bind(source_type)
        .execute(&mut *tx)
        .await?;
        Ok(())
    }

    /// 清理某来源下已无任何卷关联的标签实体。
    ///
    /// 在扫描事务内调用，随扫描事务提交 / 回滚；只清指定来源类型，manual 与其他来源不受影响。
    /// 有引用（哪怕禁用中）的标签保留——无引用才是删除的唯一判据。
    pub(super) async fn cleanup_orphan_source_labels(
        &self,
        tx: &mut SqliteConnection,
        source_type: &str,
    ) -> Result<(), AppError> {
        sqlx::query(
            "DELETE FROM label WHERE type = ? AND NOT EXISTS (\
             SELECT 1 FROM volume_label_mapping vlm WHERE vlm.label_id = label.id)",
        )
        .bind(source_type)
        .execute(&mut *tx)
        .await?;
        Ok(())
    }

    /// 清空某来源在全库范围内的全部关联与标签实体。
    ///
    /// 全库重置的「清标签」处理方在事务内调用：先删该来源类型的全部关联行，再删该来源类型的
    /// 全部标签（含禁用中、有引用者一并删除）——「清空本域数据」语义，与按卷清理关联再删孤儿
    /// 标签（[`Self::delete_source_mappings`] + [`Self::cleanup_orphan_source_labels`]）不同。归属理由：该来源
    /// 类型的标签由本来源生成，故重置时由本来源连标签带关联一并清理；manual 不是任何来源生成的，
    /// 不在任何来源的清理范围内，其他来源各自清自身类型。
    pub(super) async fn clear_source_labels(
        &self,
        tx: &mut SqliteConnection,
        source_type: &str,
    ) -> Result<(), AppError> {
        sqlx::query(
            "DELETE FROM volume_label_mapping WHERE label_id IN (SELECT id FROM label WHERE type = ?)",
        )
        .bind(source_type)
        .execute(&mut *tx)
        .await?;
        sqlx::query("DELETE FROM label WHERE type = ?")
            .bind(source_type)
            .execute(&mut *tx)
            .await?;
        Ok(())
    }
}

/// 该类型是否已登记为标签来源（自动来源）。
fn is_registered(generators: &[Arc<dyn LabelGenerator>], source_type: &str) -> bool {
    generators
        .iter()
        .any(|generator| generator.metadata().source_type == source_type)
}

#[cfg(test)]
mod is_registered {
    use async_trait::async_trait;

    use super::*;
    use crate::models::label::{LabelVolumeEventHandler, SourceMetadata};

    struct FakeGenerator {
        metadata: SourceMetadata,
    }

    #[async_trait]
    impl LabelGenerator for FakeGenerator {
        fn metadata(&self) -> SourceMetadata {
            self.metadata.clone()
        }

        fn label_type(&self) -> Option<LabelType> {
            None
        }

        fn volume_event_handlers(&self) -> Vec<LabelVolumeEventHandler> {
            Vec::new()
        }

        async fn recompute(&self) -> Result<RecomputeSourceResult, AppError> {
            unreachable!("假实现不执行重算")
        }
    }

    #[test]
    fn empty_source_list_registers_nothing() {
        assert!(!is_registered(&[], "path"), "空清单不含任何来源");
    }

    #[test]
    fn registered_source_type_is_true() {
        let sources: [Arc<dyn LabelGenerator>; 1] = [Arc::new(FakeGenerator {
            metadata: SourceMetadata {
                source_type: "path",
                display_name: "路径目录",
            },
        })];
        assert!(is_registered(&sources, "path"));
    }

    #[test]
    fn unregistered_source_type_is_false() {
        let sources: [Arc<dyn LabelGenerator>; 1] = [Arc::new(FakeGenerator {
            metadata: SourceMetadata {
                source_type: "path",
                display_name: "路径目录",
            },
        })];
        assert!(
            !is_registered(&sources, "bracket"),
            "未登记类型不算来源"
        );
    }
}
