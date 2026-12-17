// Copyright 2026 Arayuz
// SPDX-License-Identifier: AGPL-3.0-only

//! 库根管理。
//!
//! 能力：
//! - 库根列表读取（按排序权重、id 升序）
//! - 库根创建（路径非空与存在性校验、唯一冲突映射为请求错误）
//! - 库根删除（其下全部卷经卷事件链路销毁后，再独立删除库根行）
//!
//! 契约：
//! - 删除库根不直接写 `volume` / `volume_label_mapping`，卷的销毁一律经卷事件处理
//! - 删库根行与事件处理不同事务，删行失败时靠幂等补偿（重试时空批 push 仍能完成）

use crate::error::AppError;
use crate::models::library_root::{CreateLibraryRoot, LibraryRoot};
use crate::models::volume_event::{VolumeEvent, VolumeRemovedEvent};

use super::LibraryService;

const LIST_LIBRARY_ROOTS_SQL: &str = "SELECT id, path FROM library_root ORDER BY sort_order, id";

impl LibraryService {
    /// 按显示顺序列出全部库根。
    pub fn list_library_roots(&self) -> Result<Vec<LibraryRoot>, AppError> {
        self.sync_db
            .query_sync(LIST_LIBRARY_ROOTS_SQL, &[], |row| {
                Ok(LibraryRoot {
                    id: row.get(0)?,
                    path: row.get(1)?,
                })
            })
            .map_err(|err| AppError::Internal(format!("读取库根失败：{err}")))
    }

    /// 创建库根。
    ///
    /// 路径先 trim 再使用；空路径与不存在的路径 → `AppError::BadRequest`，
    /// 路径重复（`UNIQUE` 约束冲突）同样映射为 `AppError::BadRequest`，其余数据库错误原样透传。
    pub async fn create_library_root(
        &self,
        input: CreateLibraryRoot,
    ) -> Result<LibraryRoot, AppError> {
        let path = input.path.trim().to_string();
        if path.is_empty() {
            return Err(AppError::BadRequest("Path cannot be empty".to_string()));
        }
        if !std::path::Path::new(&path).exists() {
            return Err(AppError::BadRequest(format!("Path does not exist: {}", path)));
        }

        let result = sqlx::query_as::<_, LibraryRoot>(
            "INSERT INTO library_root (path) VALUES (?) RETURNING id, path",
        )
        .bind(&path)
        .fetch_one(&self.pool)
        .await
        .map_err(|e| {
            if let sqlx::Error::Database(ref db_err) = e {
                if db_err.message().contains("UNIQUE constraint") {
                    return AppError::BadRequest(format!("Library root already exists: {}", path));
                }
            }
            AppError::Database(e)
        })?;

        Ok(result)
    }

    /// 以库根为单位销毁其下全部卷记录。
    ///
    /// 删除库根 = 触发该路径下全部卷的删除：构造这批卷的 `VolumeRemoved` 事件、经卷事件管理器
    /// 发布（内部一次完成事务 → 分发 → 提交 → 逐事件日志 → 延迟任务）。删除链路与扫描删卷唯一
    /// 共用，不手写 `volume_label_mapping` / `volume` 的 DELETE。
    ///
    /// 删库根行**不与事件处理同事务**：先 push（内部同步处理完毕，其下卷与来源标签已按归属清理），
    /// 再用独立事务删 `library_root` 行。两段拆开是为了让「卷事件处理」这条唯一写入路径完全由
    /// push 承担、本函数不持有事件处理事务；代价是删行与事件处理不原子——删行失败时事件已生效
    /// （卷已删），靠**幂等补偿**兜底：重试时该库根下已无卷（空批 push 仍正常完成），再删行即成功。
    pub async fn delete_library_root(&self, id: i64) -> Result<(), AppError> {
        // 库根存在性校验（不存在 → 404）
        let exists: Option<i64> = sqlx::query_scalar("SELECT id FROM library_root WHERE id = ?")
            .bind(id)
            .fetch_optional(&self.pool)
            .await?;
        if exists.is_none() {
            return Err(AppError::NotFound(format!("Library root {} not found", id)));
        }

        // 该库根下全部卷 id → 一批 VolumeRemoved 事件；push 内部完成事务与提交
        let vol_ids: Vec<i64> =
            sqlx::query_scalar("SELECT id FROM volume WHERE library_root_id = ?")
                .bind(id)
                .fetch_all(&self.pool)
                .await?;
        let removals: Vec<VolumeEvent> = vol_ids
            .iter()
            .map(|&vid| VolumeEvent::VolumeRemoved(VolumeRemovedEvent { id: vid }))
            .collect();
        self.events.push(&removals).await?;

        // 事件处理完成后单独删库根行（不同事务；失败靠幂等补偿——卷已删，重试时空批也能删行）
        sqlx::query("DELETE FROM library_root WHERE id = ?")
            .bind(id)
            .execute(&self.pool)
            .await?;

        Ok(())
    }
}
