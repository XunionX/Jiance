// Copyright 2026 Arayuz
// SPDX-License-Identifier: AGPL-3.0-only

//! 模型清单与对外状态结构。
//!
//! 能力：
//! - 模型文件与模型声明（用途、固定子目录、来源仓库与来源修订、固定文件集合、官方哈希与下载源基址）
//! - 模型对外状态结构（未就绪 / 下载中 / 已就绪 / 下载失败，含进度与大小）
//! - 模型文件下载地址拼装
//!
//! 边界：只定义清单结构与对外状态，不含文件 IO / 网络请求实现。

use serde::{Deserialize, Serialize};

/// 模型用途。
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum ModelPurpose {
    /// 文字检测。
    Detection,
    /// 文字识别（OCR）。
    Recognition,
    /// 翻译。
    Translation,
}

/// 模型状态。
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum ModelStatus {
    /// 未就绪：固定路径文件缺失，或模型处于待删状态。
    NotReady,
    /// 下载中（含进度）。
    Downloading,
    /// 已就绪：固定路径存在文件。
    Ready,
    /// 下载失败。
    Failed,
}

/// 单个模型的对外状态。
#[derive(Debug, Clone, Serialize)]
pub struct ModelInfo {
    /// 模型名（标识）。
    pub name: String,
    /// 用途。
    pub purpose: ModelPurpose,
    /// 状态。
    pub status: ModelStatus,
    /// 已就绪时的文件字节数；未就绪为 `null`。
    pub size_bytes: Option<u64>,
    /// 下载中已下载字节数；非下载中为 0。
    pub downloaded_bytes: u64,
    /// 下载中总字节数（来源未提供总长时为 `null`）。
    pub total_bytes: Option<u64>,
}

/// 官方哈希的种类：决定校验时比对该文件的哪一种摘要。
#[derive(Debug, Clone, Copy, PartialEq, Eq, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum ChecksumKind {
    /// LFS 文件：内容 SHA-256。
    Sha256,
    /// 非 LFS（git blob）文件：`SHA1("blob <长度>\0" + 内容)`。
    GitBlobSha1,
}

/// 模型内单个文件的声明：固定文件名、仓库内路径、官方哈希与字节数。
///
/// 下载地址由清单的下载源基址、模型的来源仓库与来源修订、仓库内路径拼出（见 [`ModelSpec::file_url`]）；
/// 校验值取自本声明的官方哈希，与下载源无关。
#[derive(Debug, Clone, Deserialize)]
pub struct ModelFile {
    /// 相对模型子目录的固定文件名。
    pub file_name: String,
    /// 仓库内文件路径（形如 `onnx/model_quantized.onnx`）。
    pub repo_path: String,
    /// 官方哈希（十六进制小写）。
    pub checksum: String,
    /// 官方哈希种类（LFS → SHA-256 / 非 LFS → git blob SHA-1）。
    pub checksum_kind: ChecksumKind,
    /// 文件字节数（官方清单值，用于聚合进度）。
    pub size: u64,
}

/// 一个模型的声明：固定子目录、来源仓库与来源修订、固定文件集合。
#[derive(Debug, Clone, Deserialize)]
pub struct ModelSpec {
    /// 模型名（标识，不含版本号）。
    pub name: String,
    /// 用途。
    pub purpose: ModelPurpose,
    /// 相对 `<data-dir>/models/` 的固定子目录。
    pub dir: String,
    /// 来源仓库标识（形如 `Kellenok/PP-OCRv6_manga`）。
    pub repo: String,
    /// 来源修订（版本指定：分支 / tag / 提交标识）。
    pub revision: String,
    /// 固定文件集合（每个文件相对模型子目录命名）。
    pub files: Vec<ModelFile>,
}

impl ModelSpec {
    /// 模型内单个文件的下载地址：`<基址>/<仓库>/resolve/<修订>/<仓库内路径>`（修订按清单的版本指定原样拼入）。
    pub fn file_url(&self, file: &ModelFile, source_base: &str) -> String {
        format!(
            "{}/{}/resolve/{}/{}",
            source_base, self.repo, self.revision, file.repo_path
        )
    }
}

/// 模型清单：下载源基址 + 模型集合。
#[derive(Debug, Clone, Deserialize)]
pub struct Manifest {
    /// 下载源基址（官方或镜像，可切换）。
    pub source_base: String,
    /// 模型集合。
    pub models: Vec<ModelSpec>,
}
