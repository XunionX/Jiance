// Copyright 2026 Arayuz
// SPDX-License-Identifier: AGPL-3.0-only

//! 自动翻译模型管理：模型清单与固定路径、程序下载与校验、删除、状态查询。
//!
//! 能力：
//! - 按模型清单管理模型集合（模型名 / 用途 / 固定子目录 / 固定文件集合 / 每个文件的官方哈希 / 下载源基址）
//! - 模型地址：按模型名给出模型的固定子目录
//! - 模型状态：未就绪 / 下载中 / 已就绪 / 下载失败
//! - 程序下载：经任务系统以 `model_download` 任务执行逐文件流式下载（中断自动续传重试）+ 聚合进度写入任务 + 按配置官方哈希校验，全部通过才落固定路径；进度与失败呈现由该模型的任务记录派生
//! - 手动放置：固定文件集合齐备即视为已就绪（不校验）
//! - 删除：删除固定路径文件；删不掉的文件保留，模型进入待删状态，由后台周期重试
//!
//! 契约：
//! - 模型以模型名标识；清单为每个模型固定来源仓库与来源修订，下载只取该固定修订
//! - 模型固定存放于 `<data-dir>/models/<模型子目录>/` 下，位置不可配置；引擎从固定路径加载
//! - 模型清单（模型集合、官方哈希与下载源基址）由本模块内部加载，只读、不落数据目录
//! - 校验一律用清单中的官方哈希，与文件从哪个下载源取得无关：LFS 文件比对内容 SHA-256，非 LFS 文件比对 git blob SHA-1
//! - 下载源基址取自清单，可切换（官方 `https://huggingface.co` / 镜像 `https://hf-mirror.com`）
//! - 任一文件下载或校验失败即整体失败：清掉本次临时文件、不覆盖既有文件；确定性失败（校验不通过、下载源 4xx、本地文件操作失败）标任务属性 `retry_ineffective`，该模型重复触发下载直接返回该失败且无解除路径（删除模型不解除），直至服务重启清空任务；可重试失败不标该属性，可重新触发
//! - 删除不通知使用方：删除只管理模型文件，不检查、不参与使用方的加载与卸载
//!
//! 注意：
//! - 下载以任务异步执行，触发接口立即返回；进度经该模型的任务记录派生

mod download;
mod manifest;
mod service;

use std::path::PathBuf;

use crate::error::ModelError;
use crate::services::task::TaskService;

pub use service::ModelService;

/// 构造模型管理服务：加载模型清单，构造服务对象，并启动待删模型的后台重试。
///
/// 清单读取或解析失败 → 启动期错误（`ModelError`）。
pub fn init(models_dir: PathBuf, task_service: TaskService) -> Result<ModelService, ModelError> {
    let manifest = manifest::load_manifest()?;
    log::info!(
        "自动翻译模型管理：{}",
        manifest
            .models
            .iter()
            .map(|s| s.name.as_str())
            .collect::<Vec<_>>()
            .join(" / ")
    );
    let service = ModelService::new(models_dir, manifest, task_service);
    service.spawn_delete_retry();
    Ok(service)
}
