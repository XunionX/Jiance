// Copyright 2026 Arayuz
// SPDX-License-Identifier: AGPL-3.0-only

//! 压缩包缓存目录搬迁。
//!
//! 能力：
//! - 将源卷普通文件补齐到目标临时卷，发布后删除源卷
//!
//! 契约：
//! - `current_dir` 与 `target_dir` 直接表示卷目录；临时目录位于目标卷同级，以卷 id 稳定命名。
//! - 文件差异只比较相对路径与文件长度；目标卷额外文件忽略。
//! - 源卷在临时卷补齐并发布后删除。

use std::fs;
use std::io;
use std::path::{Path, PathBuf};

use walkdir::WalkDir;

use super::state::CacheStateEntry;

fn changed_files(source: &Path, target: &Path) -> Result<Vec<PathBuf>, String> {
    let mut changed = Vec::new();
    for entry in WalkDir::new(source) {
        let entry = entry
            .map_err(|err| format!("遍历源卷 {} 失败：{err}", source.display()))?;
        if !entry.file_type().is_file() {
            continue;
        }

        let source_file = entry.path();
        let relative_path = source_file.strip_prefix(source).map_err(|err| {
            format!(
                "计算源文件 {} 的相对路径失败：{err}",
                source_file.display()
            )
        })?;
        let target_file = target.join(relative_path);
        let target_metadata = match fs::metadata(&target_file) {
            Ok(metadata) => metadata,
            Err(err) if err.kind() == io::ErrorKind::NotFound => {
                changed.push(relative_path.to_path_buf());
                continue;
            }
            Err(err) => {
                return Err(format!(
                    "读取目标文件 {} 的元数据失败：{err}",
                    target_file.display()
                ));
            }
        };
        let source_metadata = entry.metadata().map_err(|err| {
            format!("读取源文件 {} 的元数据失败：{err}", source_file.display())
        })?;
        if source_metadata.len() != target_metadata.len() {
            changed.push(relative_path.to_path_buf());
        }
    }
    Ok(changed)
}

/// 将缓存状态记录中的源卷搬迁到对应的目标卷目录。
///
/// `current_dir` 与 `target_dir` 均直接表示卷目录；临时目录位于目标卷同级，以卷 id 命名，失败重试可复用。
/// 源卷缺失且目标卷存在时，视为已迁移到目标卷；两者均缺失时返回错误。
/// 目标卷存在时删除源卷与遗留临时目录；目标卷不存在时，仅复制缺失或长度不同的普通文件，补齐后发布临时卷并删除源卷。
pub(super) fn move_volumes(entries: &[CacheStateEntry]) -> Result<(), String> {
    for entry in entries {
        let source = Path::new(&entry.current_dir);
        let target = Path::new(&entry.target_dir);
        let target_exists = target.exists();

        if !source.exists() {
            if target_exists {
                continue;
            }
            return Err(format!(
                "源卷与目标卷均不存在：源卷 {}，目标卷 {}",
                source.display(),
                target.display()
            ));
        }

        let temp_root = target.parent().expect("卷目录必有父目录");
        let temp = temp_root.join(format!(".archive-tmp-{}", entry.volume_id));

        if target_exists {
            if temp.exists() {
                fs::remove_dir_all(&temp)
                    .map_err(|err| format!("删除临时目录 {} 失败：{err}", temp.display()))?;
            }
            fs::remove_dir_all(source)
                .map_err(|err| format!("删除源卷 {} 失败：{err}", source.display()))?;
            continue;
        }
        fs::create_dir_all(&temp)
            .map_err(|err| format!("创建临时目录 {} 失败：{err}", temp.display()))?;

        let changed = changed_files(source, &temp)?;
        for relative_path in changed {
            let source_file = source.join(&relative_path);
            let target_file = temp.join(&relative_path);
            let parent = target_file.parent().expect("相对文件路径必有父目录");
            fs::create_dir_all(parent)
                .map_err(|err| format!("创建目录 {} 失败：{err}", parent.display()))?;
            fs::copy(&source_file, &target_file).map_err(|err| {
                format!(
                    "复制 {} 到 {} 失败：{err}",
                    source_file.display(),
                    target_file.display()
                )
            })?;
        }

        fs::rename(&temp, target)
            .map_err(|err| format!("发布临时目录 {} 失败：{err}", temp.display()))?;
        fs::remove_dir_all(source)
            .map_err(|err| format!("删除源卷 {} 失败：{err}", source.display()))?;
    }
    Ok(())
}
