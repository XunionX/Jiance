// Copyright 2026 Arayuz
// SPDX-License-Identifier: AGPL-3.0-only

//! 数据库 schema 迁移清单与单步执行。
//!
//! 能力：
//! - 声明有序迁移清单
//! - 执行单条迁移步骤的结构升级
//!
//! 契约：
//! - 版本是普通字符串，形如 `a.b`：兼容性变更（加字段 / 加表 / 加索引）升 `b`，破坏兼容性的变更（改字段含义 / 改结构语义）升 `a`。
//! - 清单末项的 `version` 引用父模块常量 `db::SCHEMA_VERSION`（当前版本的唯一赋值点）；其余历史条目各写自身字面量。
//! - 每条步骤的结构定义由 `ddl`（整段执行的建表 / 建索引 SQL 原文）构成，参与父模块计算的结构哈希；哈希与版本读写由父模块 `db` 统一负责。
//! - 当前基线为 `1.0`「初始结构」：完整 DDL 一次声明全部表 / 列 / 索引，无 `ALTER`、无补列、无数据修正；步骤体保持幂等（`IF NOT EXISTS`），用于同时覆盖全新库与「结构已是当前形态但无版本记录」的库。
//! - 后续兼容变更追加 `1.1`、`1.2`…，此时步骤体不再要求幂等（版本号保证只跑一次）；破坏兼容的变更升 `2.0`。
//!
//! 类型取值清单的落位与合法性口径：
//! - 卷类型（`volume.source_kind`）与标签类型（`label.type`）的**可变取值清单不焊进表结构**——
//!   两列均为普通 `TEXT NOT NULL`，无 `CHECK`、无 `REFERENCES` 外键。理由：SQLite 改 `CHECK`
//!   需重建整表，且外键约束会随清单变动反复牵扯结构迁移；清单本就不该由结构承载。
//! - 全部清单域（卷类型 / 标签类型 / 扫描模式等）放**同一张字典表** `dict`（`domain + name`
//!   主键，结构固定、不随取值增减而变化），不按域拆表。
//! - 取值的**唯一来源是各所有者模块的 Rust 常量声明**（卷类型 `models::volume_kind::dict_entries`、
//!   标签类型 `LabelService::label_types`、扫描模式 `models::scan::dict_entries`）；
//!   启动装配在迁移后逐域把「当前实现的清单」同步进字典表（按条目 `order` 写 `sort_order`，只增不删）。
//! - **合法性由应用层保证**：写入路径全部引用常量，对外入口做校验（标签管理只写 `manual`、
//!   禁用只接受已注册来源类型、来源同步只写自身类型）。新增类型 = 常量侧加一处 + 重跑启动同步，
//!   零 DDL 改动、零迁移版本。

use sqlx::SqliteConnection;

/// 单条迁移步骤。
///
/// `ddl` 声明该版本的结构升级 SQL 原文，参与父模块计算的结构哈希。
pub struct Migration {
    pub version: &'static str,
    pub name: &'static str,
    pub ddl: &'static str,
}

/// 基线 `1.0` 的完整结构 DDL：全部表（含 `volume` 的 `disk_usage` / `failure_mask` /
/// `content_fingerprint`、类型字典表 `dict`）与全部索引一次声明到位，
/// 无 `ALTER`、无补列、无数据修正。
///
/// `volume.source_kind` 与 `label.type` 只声明 `TEXT NOT NULL`——取值清单由字典表 `dict` 承载、
/// 由启动装配逐域同步写入，合法性由应用层保证（理由见模块头注释）。
const INITIAL_DDL: &str = r#"
CREATE TABLE IF NOT EXISTS library_root (
    id          INTEGER PRIMARY KEY AUTOINCREMENT,
    path        TEXT NOT NULL UNIQUE,
    sort_order  INTEGER NOT NULL DEFAULT 0,
    created_at  TEXT NOT NULL DEFAULT (datetime('now')),
    updated_at  TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE TABLE IF NOT EXISTS volume (
    id                      INTEGER PRIMARY KEY AUTOINCREMENT,
    source_path             TEXT NOT NULL UNIQUE,
    library_root_id         INTEGER,
    path_under_library_root TEXT NOT NULL DEFAULT '',
    source_kind             TEXT NOT NULL,
    display_title           TEXT NOT NULL,
    page_count              INTEGER NOT NULL DEFAULT 0,
    disk_usage              INTEGER NOT NULL DEFAULT 0,
    indexed                 INTEGER NOT NULL DEFAULT 0,
    failure_mask            INTEGER NOT NULL DEFAULT 0,
    mtime_ns                INTEGER,
    volume_stat_sig         TEXT,
    content_fingerprint     TEXT,
    created_at              TEXT NOT NULL DEFAULT (datetime('now')),
    updated_at              TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE TABLE IF NOT EXISTS label (
    id         INTEGER PRIMARY KEY AUTOINCREMENT,
    type       TEXT NOT NULL,
    name       TEXT NOT NULL,
    disabled   INTEGER NOT NULL DEFAULT 0,
    created_at TEXT NOT NULL DEFAULT (datetime('now')),
    updated_at TEXT NOT NULL DEFAULT (datetime('now')),
    UNIQUE(type, name)
);

-- 类型字典表：全部清单域（卷类型 / 标签类型 / 扫描模式等）的唯一落点。结构固定、只增行不删行；
-- 行内容由启动装配逐域经 `db::sync_dict` 从各所有者模块的 Rust 常量声明同步，
-- 表结构本身不承载任何固定清单。`label` 为显示名，`sort_order` 为清单声明次序（供稳定展示）。
CREATE TABLE IF NOT EXISTS dict (
    domain     TEXT NOT NULL,
    name       TEXT NOT NULL,
    label      TEXT NOT NULL,
    sort_order INTEGER NOT NULL DEFAULT 0,
    PRIMARY KEY (domain, name)
);

CREATE TABLE IF NOT EXISTS volume_label_mapping (
    id             INTEGER PRIMARY KEY AUTOINCREMENT,
    volume_id      INTEGER NOT NULL,
    label_id       INTEGER NOT NULL,
    segment_order  INTEGER NOT NULL DEFAULT 0
);

-- 设置表：module + key 行式存储，与 models/settings/mod.rs 的
-- SELECT module, key, value FROM setting 及
-- INSERT ... ON CONFLICT(module, key) DO UPDATE 一致（依赖 (module, key) 唯一约束）。
CREATE TABLE IF NOT EXISTS setting (
    id         INTEGER PRIMARY KEY AUTOINCREMENT,
    module     TEXT NOT NULL,
    key        TEXT NOT NULL,
    value      TEXT NOT NULL,
    created_at TEXT NOT NULL DEFAULT (datetime('now')),
    updated_at TEXT NOT NULL DEFAULT (datetime('now')),
    UNIQUE(module, key)
);

-- 结构版本历史：追加记录表，每次实际执行迁移步骤时追加一行，存本次升级到的版本
-- （a.b 字符串）、升级完成后代码侧算出的结构哈希与升级时间，不进入设置 API。
CREATE TABLE IF NOT EXISTS schema_history (
    id             INTEGER PRIMARY KEY AUTOINCREMENT,
    version        TEXT NOT NULL,
    structure_hash TEXT NOT NULL,
    applied_at     TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE INDEX IF NOT EXISTS idx_volume_source_path ON volume(source_path);
CREATE INDEX IF NOT EXISTS idx_volume_library_root_id ON volume(library_root_id);
CREATE INDEX IF NOT EXISTS idx_volume_display_title ON volume(display_title);
CREATE INDEX IF NOT EXISTS idx_volume_mtime_ns ON volume(mtime_ns);
CREATE INDEX IF NOT EXISTS idx_volume_content_fingerprint ON volume(content_fingerprint);
CREATE INDEX IF NOT EXISTS idx_vlm_volume_id ON volume_label_mapping(volume_id);
"#;

/// 压缩包缓存状态表：保存各正式卷的解压后总大小、最近使用时间、实际目录与目标目录。
const COMPRESSION_CACHE_STATE_DDL: &str = r#"
CREATE TABLE compression_cache_state (
    volume_id INTEGER PRIMARY KEY,
    size_bytes INTEGER NOT NULL,
    last_used_at INTEGER NOT NULL,
    current_dir TEXT NOT NULL DEFAULT '',
    target_dir TEXT NOT NULL DEFAULT ''
);
"#;

/// 有序迁移清单：按版本升序排列，每一项描述「升级到该版本」的动作。
///
/// 末项版本引用父模块常量 `SCHEMA_VERSION`（当前版本的唯一赋值点）；历史条目各写自身字面量。
pub const MIGRATIONS: &[Migration] = &[
    Migration {
        version: "1.0",
        name: "初始结构",
        ddl: INITIAL_DDL,
    },
    Migration {
        version: super::SCHEMA_VERSION,
        name: "压缩包缓存状态",
        ddl: COMPRESSION_CACHE_STATE_DDL,
    },
];

/// 在调用方给定的事务连接上执行单条迁移步骤的结构升级（不含版本 / 哈希写入）。
///
/// `ddl` 整段执行；基线使用 `IF NOT EXISTS`，后续兼容迁移按版本保证只执行一次。
pub async fn apply_step(
    conn: &mut SqliteConnection,
    migration: &Migration,
) -> Result<(), sqlx::Error> {
    sqlx::query(migration.ddl).execute(&mut *conn).await?;
    Ok(())
}
