// Copyright 2026 Arayuz
// SPDX-License-Identifier: AGPL-3.0-only

//! 桌面壳日志初始化。
//!
//! 能力：
//! - 日志初始化：控制面为 `<数据目录>/config/logging.toml`，等级路由、滚动归档、热重载等
//!   行为均由该文件定义，代码不含默认值的第二副本
//! - 命名空间路由：`jiance_desktop::*` → desktop.log；`jiance_backend::*` → backend.log
//!   （由后端自主持久化，壳不做代管）
//! - 文件约定：配置缺失时以编译期内嵌共享资产 `assets/logging.default.toml`（与后端同一份，
//!   避免默认值双副本漂移）为模板生成，唯一占位符替换为日志目录绝对路径；已存在则原样使用；
//!   加载或解析失败退回最小控制台日志，不阻断壳运行

use std::path::{Path, PathBuf};

use log::LevelFilter;
use log4rs::append::console::ConsoleAppender;
use log4rs::config::{Appender, Config, Deserializers, Root};

/// 日志子目录名（相对数据目录）。
const LOGS_DIR_NAME: &str = "logs";

/// 控制面文件 `<数据目录>/config/logging.toml`。
const CONFIG_DIR_NAME: &str = "config";
const CONFIG_FILE_NAME: &str = "logging.toml";

/// 资产中唯一的占位符（运行期替换为日志目录绝对路径）。
const LOGS_DIR_PLACEHOLDER: &str = "__JIANCE_LOGS_DIR__";

/// stderr 告警前缀（日志系统自身故障时的唯一输出通道）。
const WARN_PREFIX: &str = "jiance-desktop:";

/// 共享默认配置资产（与后端内嵌同一份源文件）。
const DEFAULT_CONFIG: &str = include_str!("../../../assets/logging.default.toml");

/// 进程级初始化：确保控制面文件就绪后装配 log4rs。须在进程最早处调用一次
/// （全局 logger 只能成功设置一次）。
pub fn init(data_dir: &Path) {
    let path = ensure_config_file(data_dir);
    if let Err(e) = log4rs::init_file(&path, Deserializers::default()) {
        eprintln!("{WARN_PREFIX} 日志配置 {} 不可用（{e}），改用最小控制台日志", path.display());
        let console =
            Appender::builder().build("stdout", Box::new(ConsoleAppender::builder().build()));
        let root = Root::builder().appender("stdout").build(LevelFilter::Info);
        match Config::builder()
            .appender(console)
            .build(root)
            .map_err(|e| e.to_string())
            .and_then(|c| log4rs::init_config(c).map_err(|e| e.to_string()))
        {
            Ok(_) => (),
            Err(e) => eprintln!("{WARN_PREFIX} 控制台日志装配失败（{e}），本次运行无日志输出"),
        }
    }
    log::info!("desktop 启动；数据目录 {}", data_dir.display());
}

/// 返回控制面文件路径；缺失时以资产生成（占位符替换为当前日志目录绝对路径）。
/// 已存在的文件一律不动——包括损坏的（交给 [`init`] 的兜底路径处理）。
fn ensure_config_file(data_dir: &Path) -> PathBuf {
    let path = data_dir.join(CONFIG_DIR_NAME).join(CONFIG_FILE_NAME);
    if !path.exists() {
        if let Some(parent) = path.parent() {
            let _ = std::fs::create_dir_all(parent);
        }
        let rendered =
            DEFAULT_CONFIG.replace(LOGS_DIR_PLACEHOLDER, &logs_dir(data_dir).to_string_lossy());
        if let Err(e) = std::fs::write(&path, rendered) {
            eprintln!("{WARN_PREFIX} 无法写入默认日志配置 {}（{e}）", path.display());
        }
    }
    path
}

/// `<数据目录>/logs/`
fn logs_dir(data_dir: &Path) -> PathBuf {
    data_dir.join(LOGS_DIR_NAME)
}
