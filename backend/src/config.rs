// Copyright 2026 Arayuz
// SPDX-License-Identifier: AGPL-3.0-only

//! 应用配置模块：唯一入口是数据目录，数据库、缩略图与模型目录等全部路径由它派生，
//! 进程内无第二份路径配置源。
//!
//! 能力：
//! - 默认数据目录派生（系统数据目录 + 项目名 `JIANCE_APP_NAME`）
//! - 数据子目录创建
//! - 全路径派生方法族（数据库文件 / 缩略图目录 / 模型目录 / SQLite URL）

use directories::ProjectDirs;
use std::path::{Path, PathBuf};
use std::sync::OnceLock;

/// 应用名（构建参数注入，默认 `"jiance"`）。
///
/// 通过 cargo 构建/运行时的环境变量 `JIANCE_APP_NAME` 覆写，用于派生
/// 默认数据目录的文件夹名（如 Linux 下 `~/.local/share/jiance`）。
/// 仅此处保留 "jiance" 字面量作为默认值兜底，业务代码不出现硬编码应用名。
pub const APP_NAME: &str = match option_env!("JIANCE_APP_NAME") {
    Some(name) => name,
    None => "jiance",
};

/// 进程级数据目录（由 `load` 设置一次，供静态路径派生方法共享）。
/// 所有路径派生方法须在 `load` 之后调用。
static DATA_DIR: OnceLock<PathBuf> = OnceLock::new();

/// 应用配置：唯一入口是数据目录，数据库与缩略图路径全部由它派生。
#[derive(Debug, Clone)]
pub struct AppConfig {
    data_dir: PathBuf,
}

impl AppConfig {
    /// 默认数据目录 = 系统数据目录（`directories::ProjectDirs` 惯例，
    /// Linux 下 `$XDG_DATA_HOME` 未设则为 `~/.local/share`）+ 项目名。
    fn default_data_dir() -> PathBuf {
        ProjectDirs::from("", "", APP_NAME)
            .expect("Failed to determine project directories")
            .data_dir()
            .to_path_buf()
    }

    /// 加载配置：`None` 使用默认数据目录，`Some` 使用指定目录。
    /// 须先于所有路径派生方法调用。
    pub fn load(data_dir: Option<PathBuf>) -> Self {
        let dir = data_dir.unwrap_or_else(Self::default_data_dir);
        // 静态方法族共享同一数据目录；进程内仅一次 load，重复 set 静默忽略。
        let _ = DATA_DIR.set(dir.clone());
        Self { data_dir: dir }
    }

    /// 当前数据目录。
    pub fn data_dir(&self) -> &Path {
        &self.data_dir
    }

    fn active_data_dir() -> &'static Path {
        DATA_DIR
            .get()
            .expect("AppConfig::load must be called before path helpers")
    }

    /// 数据库文件路径：`<data-dir>/db/jiance.db`
    /// （SQLite 的 `-wal`/`-shm` 伴生文件同目录）。
    pub fn db_path() -> PathBuf {
        Self::active_data_dir().join("db").join("jiance.db")
    }

    /// 缩略图根目录：`<data-dir>/thumbnails`
    pub fn thumb_dir() -> PathBuf {
        Self::active_data_dir().join("thumbnails")
    }

    /// 模型根目录：`<data-dir>/models`（自动翻译模型固定存放于此，位置不可配置）
    pub fn models_dir() -> PathBuf {
        Self::active_data_dir().join("models")
    }

    /// 单卷缩略图文件：`<thumb_dir>/<id>/<num>.jpg`（`num` 0-based）
    pub fn thumb_path(id: i64, page: usize) -> PathBuf {
        Self::thumb_dir()
            .join(id.to_string())
            .join(format!("{}.jpg", page))
    }

    /// 单卷缩略图子目录：`<thumb_dir>/<id>`
    pub fn thumb_dir_for(id: i64) -> PathBuf {
        Self::thumb_dir().join(id.to_string())
    }

    /// SQLite 连接 URL：`sqlite://<db_path>?mode=rwc`（rwc = 不存在则创建）。
    pub fn database_url() -> String {
        format!("sqlite://{}?mode=rwc", Self::db_path().display())
    }

    /// 创建 db、thumbnails 与 models 三个子目录。
    /// 失败向上传播，由调用方决定是否终止启动（不静默吞错）。
    pub fn ensure_dirs() -> std::io::Result<()> {
        std::fs::create_dir_all(Self::active_data_dir().join("db"))?;
        std::fs::create_dir_all(Self::active_data_dir().join("thumbnails"))?;
        std::fs::create_dir_all(Self::active_data_dir().join("models"))?;
        Ok(())
    }
}
