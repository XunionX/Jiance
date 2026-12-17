// Copyright 2026 Arayuz
// SPDX-License-Identifier: AGPL-3.0-only

//! 模型清单来源与加载：编译期内嵌的默认清单与可选的外部覆盖路径。
//!
//! 能力：
//! - 默认清单内嵌（`assets/models.default.toml`，编译期只读）
//! - 环境变量 `JIANCE_MODEL_MANIFEST` 存在时按指定路径读取清单

use crate::error::ModelError;
use crate::models::model_manager::Manifest;

/// 默认模型清单资产（仓库级单一来源，`include_str!` 内嵌）。
const DEFAULT_MODEL_MANIFEST: &str = include_str!("../../../../assets/models.default.toml");

/// 清单覆盖路径的环境变量名：存在时改读该路径的 TOML，否则用编译期内嵌的默认清单。
const MODEL_MANIFEST_ENV: &str = "JIANCE_MODEL_MANIFEST";

/// 加载模型清单。
///
/// 默认解析编译期内嵌的默认清单；环境变量 `JIANCE_MODEL_MANIFEST` 存在时改读该路径的 TOML。
/// 清单是模型集合与官方哈希的唯一来源；读取或解析失败即启动期错误，不降级。
pub(super) fn load_manifest() -> Result<Manifest, ModelError> {
    let text = match std::env::var(MODEL_MANIFEST_ENV) {
        Ok(path) => std::fs::read_to_string(&path)
            .map_err(|e| ModelError::Download(format!("模型清单读取失败：{path}：{e}")))?,
        Err(_) => DEFAULT_MODEL_MANIFEST.to_string(),
    };
    toml::from_str(&text).map_err(|e| ModelError::Download(format!("模型清单解析失败：{e}")))
}

#[cfg(test)]
mod tests {
    use super::*;

    use crate::models::model_manager::ChecksumKind;

    /// 解析编译期内嵌的默认清单（默认来源分支的输入：不读环境变量、文件系统与网络）。
    fn default_manifest() -> Manifest {
        toml::from_str(DEFAULT_MODEL_MANIFEST).expect("默认模型清单应可解析为 Manifest")
    }

    mod load_manifest {
        use super::*;

        /// 正常：默认清单解析为包含全部 4 个内置模型的 Manifest。
        #[test]
        fn default_manifest_lists_all_builtin_models() {
            let manifest = default_manifest();
            let mut names: Vec<&str> = manifest
                .models
                .iter()
                .map(|spec| spec.name.as_str())
                .collect();
            names.sort_unstable();
            assert_eq!(
                names,
                vec![
                    "comic-text-detector",
                    "nanosakura",
                    "pp-ocrv6-manga-det",
                    "pp-ocrv6-manga-rec",
                ]
            );
        }

        /// 正常：每个模型都声明了非空的来源仓库与来源修订。
        #[test]
        fn default_manifest_models_have_repo_and_revision() {
            for spec in default_manifest().models {
                assert!(
                    !spec.repo.trim().is_empty(),
                    "模型 {} 缺少来源仓库 repo",
                    spec.name
                );
                assert!(
                    !spec.revision.trim().is_empty(),
                    "模型 {} 缺少来源修订 revision",
                    spec.name
                );
            }
        }

        /// 正常：每个文件的官方哈希与种类口径匹配（sha256 64 位十六进制、git_blob_sha1 40 位十六进制），且大小为正。
        #[test]
        fn default_manifest_files_checksum_kind_and_size_valid() {
            for spec in default_manifest().models {
                for file in &spec.files {
                    let expected_len = match file.checksum_kind {
                        ChecksumKind::Sha256 => 64,
                        ChecksumKind::GitBlobSha1 => 40,
                    };
                    assert_eq!(
                        file.checksum.len(),
                        expected_len,
                        "模型 {} 文件 {} 的 checksum 长度与 {:?} 不匹配",
                        spec.name,
                        file.repo_path,
                        file.checksum_kind
                    );
                    assert!(
                        file.checksum.chars().all(|c| c.is_ascii_hexdigit()),
                        "模型 {} 文件 {} 的 checksum 不是十六进制",
                        spec.name,
                        file.repo_path
                    );
                    assert!(
                        file.size > 0,
                        "模型 {} 文件 {} 的 size 应为正数",
                        spec.name,
                        file.repo_path
                    );
                }
            }
        }

        /// 正常：pp-ocrv6 两模型固定来源仓库与修订 v0.3，各文件仓库内路径、官方哈希与大小不回退。
        #[test]
        fn pp_ocrv6_models_pin_repo_revision_and_checksums() {
            let manifest = default_manifest();

            let det = manifest
                .models
                .iter()
                .find(|spec| spec.name == "pp-ocrv6-manga-det")
                .expect("默认清单应包含 pp-ocrv6-manga-det");
            assert_eq!(det.repo, "Kellenok/PP-OCRv6_manga");
            assert_eq!(det.revision, "v0.3");
            let det_files: Vec<(&str, &str, u64)> = det
                .files
                .iter()
                .map(|file| (file.repo_path.as_str(), file.checksum.as_str(), file.size))
                .collect();
            assert_eq!(
                det_files,
                vec![(
                    "det/manga_det.onnx",
                    "97c434ae8deaad83513fb132b605d5085a3af8ffac2cb15e2aa096815c206172",
                    1816958,
                )]
            );

            let rec = manifest
                .models
                .iter()
                .find(|spec| spec.name == "pp-ocrv6-manga-rec")
                .expect("默认清单应包含 pp-ocrv6-manga-rec");
            assert_eq!(rec.repo, "Kellenok/PP-OCRv6_manga");
            assert_eq!(rec.revision, "v0.3");
            let rec_files: Vec<(&str, &str, u64)> = rec
                .files
                .iter()
                .map(|file| (file.repo_path.as_str(), file.checksum.as_str(), file.size))
                .collect();
            assert_eq!(
                rec_files,
                vec![
                    (
                        "rec/manga_rec.onnx",
                        "5288bd221a9a047c6b7d1ff56bb98de8c875fb613df98ebe8754946448bda540",
                        21334702,
                    ),
                    (
                        "ppocrv6_dict.txt",
                        "0cd1f531850cb5e09078155177fba65feb92fb4d",
                        76327,
                    ),
                ]
            );
        }
    }
}
