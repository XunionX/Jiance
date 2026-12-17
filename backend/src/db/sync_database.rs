// Copyright 2026 Arayuz
// SPDX-License-Identifier: AGPL-3.0-only

//! 同步数据库对象。
//!
//! 能力：
//! - 通过复用的读写连接执行同步查询与局部元数据写入

use std::sync::{Arc, Mutex};

use rusqlite::{Connection, OpenFlags};

/// 持有并复用一条同步读写连接。
#[derive(Clone)]
pub struct SyncDatabase {
    connection: Arc<Mutex<Connection>>,
}

impl SyncDatabase {
    /// 从数据库文件打开同步读写连接。
    pub fn new(database_path: &std::path::Path) -> rusqlite::Result<Self> {
        let connection =
            Connection::open_with_flags(database_path, OpenFlags::SQLITE_OPEN_READ_WRITE)?;
        Ok(Self {
            connection: Arc::new(Mutex::new(connection)),
        })
    }

    /// 在复用连接上执行同步查询并收集映射结果。
    ///
    /// SQL 与行映射均由调用方提供。
    pub fn query_sync<T>(
        &self,
        sql: &str,
        params: &[&dyn rusqlite::types::ToSql],
        mapper: impl FnMut(&rusqlite::Row<'_>) -> rusqlite::Result<T>,
    ) -> rusqlite::Result<Vec<T>> {
        let connection = self.connection.lock().unwrap();
        let mut statement = connection.prepare(sql)?;
        let rows = statement.query_map(params, mapper)?;
        rows.collect()
    }

    /// 在复用连接上执行同步写 SQL，并返回受影响的行数。
    ///
    /// SQL 与参数均由调用方提供。
    pub fn execute_sync(
        &self,
        sql: &str,
        params: &[&dyn rusqlite::types::ToSql],
    ) -> rusqlite::Result<usize> {
        let connection = self.connection.lock().unwrap();
        connection.execute(sql, params)
    }
}
