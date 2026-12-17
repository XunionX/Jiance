// Copyright 2026 Arayuz
// SPDX-License-Identifier: AGPL-3.0-only

//! 同步数据库对象、schema 版本管理与迁移执行。
//!
//! 能力：
//! - 同步数据库对象与局部同步查询
//! - 读取 / 追加库中的 schema 版本历史（版本 + 结构哈希 + 升级时间）
//! - 按「库版本 vs 模块当前版本」差异执行迁移
//! - 版本字符串解析与结构哈希计算
//!
//! 契约：
//! - schema 版本是普通字符串，形如 `a.b`（如 `1.0`），与结构哈希、升级时间同存
//!   `schema_history` 表（追加记录，每次实际迁移追加一行）；比较时解析为 `(u32, u32)` 数值对，
//!   解析集中于 `parse_version`。当前版本由具名常量 `SCHEMA_VERSION` 声明，迁移清单末项引用它，
//!   `current_version` 返回它。
//! - 兼容性变更（加字段 / 加表 / 加索引）升 `b`，破坏兼容性的变更（改字段含义 / 改结构语义）升 `a`。
//! - schema 以 `1.0` 为干净首版：完整 DDL 一次到位、无补列与数据修正；`schema_history` 形态固定为
//!   `{id, version, structure_hash, applied_at}`，不做形态规范化或补列容忍。
//! - 库形态 / 版本 / 哈希与代码不符一律报错退出并提示删除数据目录后重建：非空库缺 `schema_history`、
//!   列集合不符、版本不是合法 `a.b`、哈希不符。仅全新空库（尚无任何表）按 `0.0` 起升级。
//! - 结构哈希取迁移清单定义（每条：版本 + 名称 + 升级 SQL 原文，按序拼接）的 SHA-256 前 16 位
//!   十六进制，写入本次迁移的 `schema_history` 记录；库版本与代码一致而哈希不符即报错退出，用于防
//!   「改了结构忘升版本」。
//! - 迁移清单与单步执行见子模块 `migrations`。
//! - 类型字典（`dict` 表）的结构由 `1.0` 基线声明，行内容由 `sync_dict` 在迁移之后按调用方
//!   传入的域清单同步（幂等、只增不删）；本模块不持有任何清单字面量，清单由调用方从各所有者
//!   模块的 Rust 常量声明侧逐域传入（启动装配逐域调用本函数同步）。

pub mod migrations;
pub mod sync_database;

pub use sync_database::SyncDatabase;

use std::cmp::Ordering;

use sha2::{Digest, Sha256};
use sqlx::{SqliteConnection, SqlitePool};

/// 当前 schema 版本号，普通字符串，形如 `a.b`（如 `1.0`）。
///
/// 兼容性变更（加字段 / 加表 / 加索引）升 `b`，破坏兼容性的变更（改字段含义 / 改结构语义）升 `a`。
/// 迁移清单末项引用本常量、`current_version` 返回本常量。
pub const SCHEMA_VERSION: &str = "1.1";

/// 库版本记录缺失时的默认版本，`0.0` 低于任何真实版本，必定触发升级。
const ZERO_VERSION: &str = "0.0";

/// `schema_history` 的期望列集合（形态唯一基准）。
const SCHEMA_HISTORY_COLUMNS: [&str; 4] = ["id", "version", "structure_hash", "applied_at"];

/// 库形态 / 版本 / 哈希与代码不符时的统一处置提示：删除数据目录后重启即可重建干净首版库。
const REBUILD_HINT: &str = "请删除数据目录后重新启动以重建库";

/// 解析后的版本数值形态：主版本 + 次版本。
type ParsedVersion = (u32, u32);

/// 当前 schema 版本，即具名常量 `SCHEMA_VERSION`。
pub fn current_version() -> &'static str {
    SCHEMA_VERSION
}

fn invalid_version(raw: &str) -> MigrationError {
    MigrationError::InvalidVersion {
        raw: raw.to_string(),
    }
}

/// 将 `a.b` 形式的版本字符串解析为主次版本数值对，供数值比较。
///
/// 库记录、迁移清单、当前常量三处的版本解析均经此函数，口径集中一处。
/// 不合法的 `a.b`（缺分隔符 / 分量非十进制数 / 分量溢出）一律返回 `InvalidVersion`，不做截断或回退。
fn parse_version(raw: &str) -> Result<ParsedVersion, MigrationError> {
    let (major, minor) = raw.split_once('.').ok_or_else(|| invalid_version(raw))?;
    let major = major
        .parse::<u32>()
        .map_err(|_| invalid_version(raw))?;
    let minor = minor
        .parse::<u32>()
        .map_err(|_| invalid_version(raw))?;
    Ok((major, minor))
}

/// 按迁移清单定义计算结构哈希：每条（版本 + 名称 + 升级 SQL 原文）按序拼接后取
/// SHA-256 前 16 位十六进制。迁移清单的结构定义任何改动都会改变该值。
fn structure_hash() -> String {
    let mut input = String::new();
    for migration in migrations::MIGRATIONS {
        input.push_str(&format!("{}:{}\n", migration.version, migration.name));
        input.push_str(migration.ddl);
        input.push('\n');
    }
    let digest = Sha256::digest(input.as_bytes());
    digest.iter().take(8).map(|b| format!("{:02x}", b)).collect()
}

/// 迁移失败的原因，`Display` 文案均带两侧对照信息，便于定位。
#[derive(Debug)]
pub enum MigrationError {
    /// 版本字符串不是合法的 `a.b` 形式（库记录或迁移清单）。
    InvalidVersion { raw: String },
    /// 库主版本高于模块当前主版本：字段含义可能已被破坏性升级改过，当前结构代码不能安全运行。
    IncompatibleVersion { lib: String, module: String },
    /// 库版本与代码一致，但库中结构哈希与代码算出的哈希不符。
    HashMismatch { stored: String, computed: String },
    /// 非空库缺少 `schema_history` 版本历史表。
    SchemaHistoryMissing,
    /// `schema_history` 列集合不是期望形态。
    SchemaHistoryShapeMismatch { columns: Vec<String> },
    /// 迁移清单为空。
    ManifestEmpty,
    /// 迁移清单版本未严格升序。
    ManifestNotAscending { previous: String, current: String },
    /// 迁移清单末项版本与 `SCHEMA_VERSION` 不一致。
    ManifestTailMismatch { tail: String, module: String },
    /// 底层数据库错误。
    Database(sqlx::Error),
}

impl std::fmt::Display for MigrationError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            MigrationError::InvalidVersion { raw } => write!(
                f,
                "schema 版本字符串「{}」不是合法的 a.b 形式（形如 1.0）；请修正迁移清单或数据库记录，{}",
                raw, REBUILD_HINT
            ),
            MigrationError::IncompatibleVersion { lib, module } => write!(
                f,
                "数据库 schema 主版本 {} 高于当前程序支持的 {}，字段含义可能已被破坏性升级改过，结构代码无法安全运行；请升级程序，或{}",
                lib, module, REBUILD_HINT
            ),
            MigrationError::HashMismatch { stored, computed } => write!(
                f,
                "结构定义已改动但版本号未更新（或库结构被手工改动）：库中哈希 {}，代码算出哈希 {}；{}",
                stored, computed, REBUILD_HINT
            ),
            MigrationError::SchemaHistoryMissing => write!(
                f,
                "数据库非空但缺少 schema_history 版本历史表；{}",
                REBUILD_HINT
            ),
            MigrationError::SchemaHistoryShapeMismatch { columns } => write!(
                f,
                "schema_history 表形态不符：当前列 [{}]，期望 [id, version, structure_hash, applied_at]；{}",
                columns.join(", "),
                REBUILD_HINT
            ),
            MigrationError::ManifestEmpty => {
                write!(f, "迁移清单为空：至少需要一条基线迁移")
            }
            MigrationError::ManifestNotAscending { previous, current } => write!(
                f,
                "迁移清单版本未严格升序：{} 之后出现 {}；请修正清单顺序",
                previous, current
            ),
            MigrationError::ManifestTailMismatch { tail, module } => write!(
                f,
                "迁移清单末项版本 {} 与 SCHEMA_VERSION {} 不一致；请同步清单末项与常量",
                tail, module
            ),
            MigrationError::Database(err) => write!(f, "数据库迁移执行失败：{}", err),
        }
    }
}

impl std::error::Error for MigrationError {}

impl From<sqlx::Error> for MigrationError {
    fn from(err: sqlx::Error) -> Self {
        MigrationError::Database(err)
    }
}

/// 校验迁移清单：每条版本可解析为 `a.b`、版本严格升序、末项等于 `SCHEMA_VERSION`。
///
/// `run_migrations` 在读取库版本前调用，清单写错时启动即失败并给出可读信息。
pub fn validate_manifest() -> Result<(), MigrationError> {
    validate_manifest_entries(migrations::MIGRATIONS)?;
    let Some(tail) = migrations::MIGRATIONS.last() else {
        return Err(MigrationError::ManifestEmpty);
    };
    if tail.version != SCHEMA_VERSION {
        return Err(MigrationError::ManifestTailMismatch {
            tail: tail.version.to_string(),
            module: SCHEMA_VERSION.to_string(),
        });
    }
    Ok(())
}

/// `validate_manifest` 的清单部分：逐条校验版本可解析且严格升序，违规即返回错误。
fn validate_manifest_entries(entries: &[migrations::Migration]) -> Result<(), MigrationError> {
    let mut previous: Option<(&str, ParsedVersion)> = None;
    for migration in entries {
        let current = parse_version(migration.version)?;
        if let Some((previous_raw, previous_version)) = previous {
            if current <= previous_version {
                return Err(MigrationError::ManifestNotAscending {
                    previous: previous_raw.to_string(),
                    current: migration.version.to_string(),
                });
            }
        }
        previous = Some((migration.version, current));
    }
    Ok(())
}

/// 启动迁移的单一入口，由启动装配在连接就绪后调用一次。
///
/// 先经 `validate_manifest` 校验迁移清单，再判库形态：
/// - 全新空库（尚无任何表）：从 `0.0` 起按序升级；
/// - 非空库：`schema_history` 缺失或列集合不等于 `{id, version, structure_hash, applied_at}` 一律报错退出。
///
/// 随后读库版本（`schema_history` 最后一条记录，表为空按 `0.0`）与 `current_version()` 比对：
/// - 库版本更低：按序应用所有更高版本步骤，每步的步骤体与一条新的版本历史记录（版本 + 结构哈希）
///   写入同一事务（任一部分失败整体回滚、版本不推进，下次启动重试），每步 `log::info!`；
/// - 库版本相同：不动作，但校验结构哈希（不符即报错）；
/// - 库版本更高：主版本相同（仅 `b` 更高）按兼容处理直接返回、跳过哈希校验；主版本更高则报错。
pub async fn run_migrations(pool: &SqlitePool) -> Result<(), MigrationError> {
    validate_manifest()?;

    if !database_is_empty(pool).await? {
        let columns = table_columns(pool, "schema_history").await?;
        if columns.is_empty() {
            return Err(MigrationError::SchemaHistoryMissing);
        }
        if !columns_match_canonical(&columns) {
            return Err(MigrationError::SchemaHistoryShapeMismatch { columns });
        }
    }

    let lib_raw = read_stored_version(pool)
        .await?
        .unwrap_or_else(|| ZERO_VERSION.to_string());
    let lib_version = parse_version(&lib_raw)?;
    let module_version = parse_version(current_version())?;

    match lib_version.cmp(&module_version) {
        Ordering::Equal => {
            let computed = structure_hash();
            let stored = read_stored_hash(pool).await?.unwrap_or_default();
            if stored == computed {
                Ok(())
            } else {
                Err(MigrationError::HashMismatch { stored, computed })
            }
        }
        Ordering::Less => {
            let computed = structure_hash();
            for migration in migrations::MIGRATIONS {
                let version = parse_version(migration.version)?;
                if version > lib_version {
                    // 步骤体与一条新的版本历史记录写入同一事务：任一部分失败整体回滚、版本不推进，
                    // 下次启动按序重试；后续迁移体不再要求幂等，靠此保证「未提交即未执行」。
                    let mut tx = pool.begin().await?;
                    migrations::apply_step(&mut tx, migration).await?;
                    append_history(&mut tx, migration.version, &computed).await?;
                    tx.commit().await?;
                    log::info!(
                        "数据库迁移完成：{} {}",
                        migration.version,
                        migration.name
                    );
                }
            }
            Ok(())
        }
        Ordering::Greater => {
            if lib_version.0 == module_version.0 {
                log::info!(
                    "数据库 schema 版本 {} 高于模块当前版本 {}（主版本相同，库只多加了字段），按兼容处理，跳过结构哈希校验",
                    lib_raw,
                    current_version()
                );
                Ok(())
            } else {
                Err(MigrationError::IncompatibleVersion {
                    lib: lib_raw,
                    module: current_version().to_string(),
                })
            }
        }
    }
}

/// 同步单个字典域（幂等，只增不删）：按各条目的 `order` 写 `sort_order`。
///
/// 清单由调用方按域给出，本模块不持有任何固定清单。已存在的条目按新声明更新 `label` 与
/// `sort_order`；清单中不再出现的旧行保留（不删除）。
pub async fn sync_dict(
    pool: &SqlitePool,
    domain: &str,
    entries: &[crate::models::dict::DictEntry],
) -> Result<(), sqlx::Error> {
    for entry in entries {
        sqlx::query(
            "INSERT INTO dict (domain, name, label, sort_order) VALUES (?, ?, ?, ?) \
             ON CONFLICT(domain, name) DO UPDATE SET label = excluded.label, sort_order = excluded.sort_order",
        )
        .bind(domain)
        .bind(entry.name)
        .bind(entry.label)
        .bind(entry.order)
        .execute(pool)
        .await?;
    }
    Ok(())
}

/// 判断库中是否尚无任何用户表；表名前缀 `sqlite_` 的内部表不计。
/// 全新空库据此走升级路径；非空库必须携带合法的 `schema_history`。
async fn database_is_empty(pool: &SqlitePool) -> Result<bool, sqlx::Error> {
    let (count,): (i64,) = sqlx::query_as(
        "SELECT COUNT(*) FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%'",
    )
    .fetch_one(pool)
    .await?;
    Ok(count == 0)
}

/// 读取 `table` 的列名列表；表不存在时返回空列表。
///
/// 表名均为模块内常量（非用户输入），经 `format!` 拼入 `pragma_table_info` 的表名实参。
async fn table_columns(pool: &SqlitePool, table: &str) -> Result<Vec<String>, sqlx::Error> {
    let sql = format!("SELECT name FROM pragma_table_info('{}')", table);
    let columns: Vec<(String,)> = sqlx::query_as(&sql).fetch_all(pool).await?;
    Ok(columns.into_iter().map(|(name,)| name).collect())
}

/// 列名集合是否恰为 `schema_history` 的期望形态（集合相等，忽略顺序）。
fn columns_match_canonical(columns: &[String]) -> bool {
    columns.len() == SCHEMA_HISTORY_COLUMNS.len()
        && SCHEMA_HISTORY_COLUMNS
            .iter()
            .all(|expected| columns.iter().any(|name| name == expected))
}

/// 读取 `schema_history` 最后一条记录的库版本字符串（按 `id` 最大者）。
///
/// 无 `schema_history` 表、无 `version` 列或表为空都返回 `None`，由调用方按 `0.0` 处理。
async fn read_stored_version(pool: &SqlitePool) -> Result<Option<String>, sqlx::Error> {
    let columns = table_columns(pool, "schema_history").await?;
    if !columns.iter().any(|name| name == "version") {
        return Ok(None);
    }
    let row: Option<(String,)> =
        sqlx::query_as("SELECT version FROM schema_history ORDER BY id DESC LIMIT 1")
            .fetch_optional(pool)
            .await?;
    Ok(row.map(|(version,)| version))
}

/// 读取 `schema_history` 最后一条记录的结构哈希（按 `id` 最大者）；无表 / 无列 / 表为空均返回 `None`。
async fn read_stored_hash(pool: &SqlitePool) -> Result<Option<String>, sqlx::Error> {
    let columns = table_columns(pool, "schema_history").await?;
    if !columns.iter().any(|name| name == "structure_hash") {
        return Ok(None);
    }
    let row: Option<(String,)> =
        sqlx::query_as("SELECT structure_hash FROM schema_history ORDER BY id DESC LIMIT 1")
            .fetch_optional(pool)
            .await?;
    Ok(row.map(|(hash,)| hash))
}

/// 在调用方给定的事务连接内追加一条版本历史记录（版本 + 结构哈希）；与步骤体同事务，任一步失败整体回滚。
///
/// 每次实际执行迁移步骤时追加一行；`applied_at` 由表默认值填当前时间。
async fn append_history(
    conn: &mut SqliteConnection,
    version: &str,
    hash: &str,
) -> Result<(), sqlx::Error> {
    sqlx::query("INSERT INTO schema_history (version, structure_hash) VALUES (?, ?)")
        .bind(version)
        .bind(hash)
        .execute(&mut *conn)
        .await?;
    Ok(())
}

#[cfg(test)]
mod parse_version {
    use super::*;

    /// 版本解析：合法 `a.b` 往返数值对；非法字符串一律报错。
    #[test]
    fn parse_version_accepts_dotted_and_rejects_malformed() {
        assert_eq!(parse_version("1.0").unwrap(), (1, 0));
        assert_eq!(parse_version("10.25").unwrap(), (10, 25));
        for raw in ["abc", "1", "1.x", "1.", ".1", "1.0.2", ""] {
            assert!(parse_version(raw).is_err(), "{raw} 应解析失败");
        }
    }
}

#[cfg(test)]
mod version_ordering {
    use super::*;

    /// 版本比较按数值而非字典序：`1.0 < 1.2 < 2.0`、`10.0 > 9.9`。
    #[test]
    fn version_ordering_is_numeric() {
        let v = |raw: &str| parse_version(raw).unwrap();
        assert!(v("1.0") < v("1.2"));
        assert!(v("1.2") < v("2.0"));
        assert!(v("10.0") > v("9.9"));
    }
}

#[cfg(test)]
mod validate_manifest {
    use super::*;

    /// 当前迁移清单通过校验。
    #[test]
    fn validate_manifest_accepts_current_manifest() {
        validate_manifest().unwrap();
    }
}

#[cfg(test)]
mod validate_manifest_entries {
    use super::*;

    /// 本地构造含不可解析版本的清单（不改全局清单）：校验返回错误且信息含原始字符串。
    #[test]
    fn validate_manifest_rejects_unparseable_version() {
        let entries = [migrations::Migration {
            version: "abc",
            name: "不可解析",
            ddl: "",
        }];
        let err = validate_manifest_entries(&entries).unwrap_err();
        let message = err.to_string();
        assert!(message.contains("abc"), "错误应含原始字符串：{message}");
    }

    /// 本地构造非升序清单（不改全局清单）：校验返回错误且信息含前后版本。
    #[test]
    fn validate_manifest_rejects_non_ascending_versions() {
        let entries = [
            migrations::Migration {
                version: "1.0",
                name: "先",
                ddl: "",
            },
            migrations::Migration {
                version: "0.9",
                name: "后",
                ddl: "",
            },
        ];
        let err = validate_manifest_entries(&entries).unwrap_err();
        let message = err.to_string();
        assert!(message.contains("1.0"), "错误应含前项版本：{message}");
        assert!(message.contains("0.9"), "错误应含后项版本：{message}");
    }
}
