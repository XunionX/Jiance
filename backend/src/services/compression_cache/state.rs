// Copyright 2026 Arayuz
// SPDX-License-Identifier: AGPL-3.0-only

//! 压缩包缓存账目与数据库持久化。
//!
//! 能力：
//! - 维护内存中的卷大小与最近使用时间
//! - 持久化卷目录位置并支持逐卷迁移
//! - 按卷读取持久化账目行
//!
//! 契约：
//! - 内存只保存卷 id、解压后总大小与最近使用时间，不保存目录路径。
//! - 实际目录与目标目录只存数据库，迁移时逐条读取。
//! - 新增卷立即写入目录位置；后续刷写只更新大小与最近使用时间。
//! - 目标目录只由显式设置改变；大小、最近使用时间与实际目录更新均保留目标目录。

use std::collections::{HashMap, HashSet};
use std::sync::{Arc, Mutex};
use std::time::{SystemTime, UNIX_EPOCH};

use sqlx::{FromRow, SqlitePool};

use crate::db::SyncDatabase;

/// 单个卷的数据库迁移行，包含持久化目录位置。
#[derive(Debug, Clone, PartialEq, Eq, FromRow)]
pub(super) struct CacheStateEntry {
    /// 卷 id。
    pub volume_id: i64,
    /// 压缩包记录的解压后总大小，单位为字节。
    pub size_bytes: i64,
    /// 最近使用时间，Unix 毫秒时间戳。
    pub last_used_at: i64,
    /// 实际缓存目录；空字符串表示尚未配置。
    pub current_dir: String,
    /// 目标缓存目录；空字符串表示尚未配置，只由显式设置改变。
    pub target_dir: String,
}

/// 单个卷的内存缓存账目，只保存容量与 LRU 所需信息。
#[derive(Debug, Clone, PartialEq, Eq)]
struct CacheUsage {
    /// 压缩包记录的解压后总大小，单位为字节。
    size_bytes: i64,
    /// 最近使用时间，Unix 毫秒时间戳。
    last_used_at: i64,
}

#[derive(Default)]
pub(super) struct StoreState {
    entries: HashMap<i64, CacheUsage>,
    dirty: HashSet<i64>,
}

/// 压缩包缓存账目的内存状态与数据库持久化。
///
/// 内存只保存卷 id、解压后总大小与最近使用时间；目录路径只存数据库，迁移时逐条读取。
/// [`flush`](Self::flush) 仅刷写大小与最近使用时间，目录变更直接写库。
#[derive(Clone)]
pub(super) struct CompressionCacheStateStore {
    pool: SqlitePool,
    sync_db: SyncDatabase,
    state: Arc<Mutex<StoreState>>,
    flush_lock: Arc<tokio::sync::Mutex<()>>,
}

impl CompressionCacheStateStore {
    /// 从数据库加载全部卷的大小与最近使用时间账目，并保存数据库连接。
    pub(super) async fn new(pool: SqlitePool, sync_db: SyncDatabase, state: StoreState) -> Result<Self, sqlx::Error> {
        let state = Arc::new(Mutex::new(state));
        let flush_lock = Arc::new(tokio::sync::Mutex::new(()));
        let rows = sqlx::query_as::<_, (i64, i64, i64)>(
            "SELECT volume_id, size_bytes, last_used_at \
             FROM compression_cache_state",
        )
        .fetch_all(&pool)
        .await?;
        let entries = rows
            .into_iter()
            .map(|(volume_id, size_bytes, last_used_at)| {
                (
                    volume_id,
                    CacheUsage {
                        size_bytes,
                        last_used_at,
                    },
                )
            })
            .collect();

        state.lock().unwrap().entries = entries;

        Ok(Self {
            pool,
            sync_db,
            state,
            flush_lock,
        })
    }

    /// 同步读取指定卷的缓存账目行，包含持久化目录位置。
    ///
    /// 在本存储持有的同步连接上执行查询，只读数据库，不改变内存账目；
    /// 无该卷记录或查询失败时返回 `None`，查询失败另记警告。
    pub(super) fn entry(&self, volume_id: i64) -> Option<CacheStateEntry> {
        let rows = match self.sync_db.query_sync(
            "SELECT volume_id, size_bytes, last_used_at, current_dir, target_dir \
             FROM compression_cache_state WHERE volume_id = ?",
            &[&volume_id],
            |row| {
                Ok(CacheStateEntry {
                    volume_id: row.get(0)?,
                    size_bytes: row.get(1)?,
                    last_used_at: row.get(2)?,
                    current_dir: row.get(3)?,
                    target_dir: row.get(4)?,
                })
            },
        ) {
            Ok(rows) => rows,
            Err(err) => {
                log::warn!("读取卷 {} 的压缩包缓存账目失败：{}", volume_id, err);
                return None;
            }
        };
        rows.into_iter().next()
    }

    /// 立即新增或更新卷大小、实际目录与最近使用时间。
    ///
    /// 新增条目的目标目录取实际目录；既有条目的目标目录保持不变。
    /// 数据库写入成功后同步内存容量与 LRU 账目，不产生待刷写变更。
    pub(super) async fn upsert(
        &self,
        volume_id: i64,
        size_bytes: i64,
        current_dir: String,
    ) -> Result<(), sqlx::Error> {
        let _flush_guard = self.flush_lock.lock().await;
        let now = unix_timestamp_ms();
        sqlx::query(
            "INSERT INTO compression_cache_state \
             (volume_id, size_bytes, last_used_at, current_dir, target_dir) \
             VALUES (?, ?, ?, ?, ?) \
             ON CONFLICT(volume_id) DO UPDATE SET \
             size_bytes = excluded.size_bytes, \
             last_used_at = excluded.last_used_at, \
             current_dir = excluded.current_dir",
        )
        .bind(volume_id)
        .bind(size_bytes)
        .bind(now)
        .bind(&current_dir)
        .bind(&current_dir)
        .execute(&self.pool)
        .await?;

        let mut state = self.state.lock().unwrap();
        state.entries.insert(
            volume_id,
            CacheUsage {
                size_bytes,
                last_used_at: now,
            },
        );
        state.dirty.remove(&volume_id);
        Ok(())
    }

    /// 更新指定卷实际缓存目录。
    ///
    /// 只更新数据库，不改变内存容量与 LRU 账目。
    pub(super) async fn update_current_dir(&self, volume_id: i64, current_dir: String) -> Result<(), sqlx::Error> {
        let _flush_guard = self.flush_lock.lock().await;
        sqlx::query("UPDATE compression_cache_state SET current_dir = ? WHERE volume_id = ?")
            .bind(&current_dir)
            .bind(volume_id)
            .execute(&self.pool)
            .await?;
        Ok(())
    }

    /// 刷新已存在条目的最近使用时间；卷不存在时不动作。
    pub(super) fn touch(&self, volume_id: i64) {
        let mut state = self.state.lock().unwrap();
        if let Some(entry) = state.entries.get_mut(&volume_id) {
            entry.last_used_at = unix_timestamp_ms();
            state.dirty.insert(volume_id);
        }
    }

    pub(super) fn contains(&self, volume_id: i64) -> bool {
        self.state.lock().unwrap().entries.contains_key(&volume_id)
    }

    /// 移除指定卷的内存账目与脏标记。
    ///
    /// 仅在数据库删除提交后调用。
    pub(super) fn forget(&self, ids: &[i64]) {
        let mut state = self.state.lock().unwrap();
        for volume_id in ids {
            state.entries.remove(volume_id);
            state.dirty.remove(volume_id);
        }
    }

    /// 返回全部内存条目的总大小，累加结果采用 i64 饱和语义。
    pub(super) fn total_bytes(&self) -> i64 {
        self.state
            .lock()
            .unwrap()
            .entries
            .values()
            .fold(0_i64, |total, entry| total.saturating_add(entry.size_bytes))
    }

    /// 返回最近使用时间最小的其他卷 id；空账目或只剩 `exclude` 时返回 `None`。
    ///
    /// 只读内存账目，跳过 `exclude`，无副作用；时间戳相同时候选顺序不固定。
    pub(super) fn least_recently_used(&self, exclude: i64) -> Option<i64> {
        self.state
            .lock()
            .unwrap()
            .entries
            .iter()
            .filter(|(volume_id, _)| **volume_id != exclude)
            .min_by_key(|(_, entry)| entry.last_used_at)
            .map(|(volume_id, _)| *volume_id)
    }

    /// 在事务内更新脏条目的大小与最近使用时间。
    ///
    /// 只更新已有数据库行，不写入目录位置。
    /// 成功后仅清除仍与本次快照一致的脏标记；刷写期间产生的新变更保留到下一次刷写。
    /// 失败时事务回滚，全部脏标记保留。
    pub(super) async fn flush(&self) -> Result<(), sqlx::Error> {
        let _flush_guard = self.flush_lock.lock().await;
        let dirty_entries = {
            let state = self.state.lock().unwrap();
            if state.dirty.is_empty() {
                return Ok(());
            }
            state
                .dirty
                .iter()
                .filter_map(|volume_id| {
                    state
                        .entries
                        .get(volume_id)
                        .cloned()
                        .map(|entry| (*volume_id, entry))
                })
                .collect::<Vec<_>>()
        };

        let mut tx = self.pool.begin().await?;
        for (volume_id, entry) in &dirty_entries {
            sqlx::query(
                "UPDATE compression_cache_state \
                 SET size_bytes = ?, last_used_at = ? WHERE volume_id = ?",
            )
            .bind(entry.size_bytes)
            .bind(entry.last_used_at)
            .bind(volume_id)
            .execute(&mut *tx)
            .await?;
        }
        tx.commit().await?;

        let mut state = self.state.lock().unwrap();
        for (volume_id, entry) in dirty_entries {
            if state.entries.get(&volume_id) == Some(&entry) {
                state.dirty.remove(&volume_id);
            }
        }
        Ok(())
    }
}

fn unix_timestamp_ms() -> i64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .expect("system time should not precede the Unix epoch")
        .as_millis() as i64
}
