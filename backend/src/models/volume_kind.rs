// Copyright 2026 Arayuz
// SPDX-License-Identifier: AGPL-3.0-only

//! 卷类型与占用口径的声明。
//!
//! 能力：
//! - 卷类型枚举与字典条目声明
//! - 存储取值映射（`as_str` / `from_db`）
//! - 容器判定
//! - `disk_usage` 计量口径

use serde::{Deserialize, Serialize};

use crate::models::dict::DictEntry;

/// 卷类型的字典域标识（写入 `dict.domain`）。
pub const DICT_DOMAIN: &str = "volume_kind";

/// 卷实体类型标签。DB 是 source of truth：
/// scanner 写什么 `source_kind`，io::open_reader 读什么 kind 路由到对应 handle。
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum VolumeKind {
    Folder,
    Zip,
    #[serde(rename = "7z")]
    SevenZ,
    Rar,
}

/// 卷 `disk_usage` 的计量口径。卷实体形态不同，「卷占多少」的语义随之不同：
/// 目录卷的内容是目录内的图片，容器卷的实体就是那个文件。
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum DiskUsageBasis {
    /// 目录卷：卷目录直属图片的字节总量（目录条目本身不计）。
    DirectImageBytes,
    /// 容器卷：卷实体文件自身的大小。
    ContainerFileSize,
}

impl VolumeKind {
    pub const FOLDER: &'static str = "folder";
    pub const ZIP: &'static str = "zip";
    pub const SEVENZ: &'static str = "7z";
    pub const RAR: &'static str = "rar";

    /// 本模块域（`volume_kind`）的字典条目声明：含显示名与排序号。
    ///
    /// 清单的唯一来源即本声明。
    pub fn dict_entries() -> &'static [DictEntry] {
        &[
            DictEntry {
                name: Self::FOLDER,
                label: "文件夹",
                order: 10,
            },
            DictEntry {
                name: Self::ZIP,
                label: "ZIP 压缩包",
                order: 20,
            },
            DictEntry {
                name: Self::SEVENZ,
                label: "7Z 压缩包",
                order: 30,
            },
            DictEntry {
                name: Self::RAR,
                label: "RAR 压缩包",
                order: 40,
            },
        ]
    }

    pub fn as_str(self) -> &'static str {
        match self {
            Self::Folder => Self::FOLDER,
            Self::Zip => Self::ZIP,
            Self::SevenZ => Self::SEVENZ,
            Self::Rar => Self::RAR,
        }
    }

    pub fn from_db(s: &str) -> Option<Self> {
        match s {
            Self::FOLDER => Some(Self::Folder),
            Self::ZIP => Some(Self::Zip),
            Self::SEVENZ => Some(Self::SevenZ),
            Self::RAR => Some(Self::Rar),
            _ => None,
        }
    }

    /// 卷占用的计量口径（口径含义见 `DiskUsageBasis`）。
    pub fn disk_usage_basis(self) -> DiskUsageBasis {
        match self {
            Self::Folder => DiskUsageBasis::DirectImageBytes,
            Self::Zip | Self::SevenZ | Self::Rar => DiskUsageBasis::ContainerFileSize,
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    /// 卷类型的全部取值（测试遍历用；业务代码不持有该清单）。
    const ALL: [VolumeKind; 4] = [
        VolumeKind::Folder,
        VolumeKind::Zip,
        VolumeKind::SevenZ,
        VolumeKind::Rar,
    ];

    /// 按被测函数归组：测试路径为 `models::volume_kind::tests::from_db::<用例>`。
    mod from_db {
        use super::*;

        #[test]
        fn from_db_round_trips_through_as_str() {
            for k in ALL {
                assert_eq!(VolumeKind::from_db(k.as_str()), Some(k));
            }
        }

        #[test]
        fn from_db_rejects_unknown() {
            assert_eq!(VolumeKind::from_db(""), None);
            assert_eq!(VolumeKind::from_db("FOLDER"), None);
        }
    }

    /// 按被测函数归组：测试路径为 `models::volume_kind::tests::serde::<用例>`。
    mod serde {
        use super::*;

        #[test]
        fn serde_round_trip() {
            for k in ALL {
                let json = serde_json::to_string(&k).unwrap();
                assert_eq!(json, format!("\"{}\"", k.as_str()));
                let back: VolumeKind = serde_json::from_str(&json).unwrap();
                assert_eq!(back, k);
            }
        }

        #[test]
        fn serde_rejects_unknown_string() {
            let r: Result<VolumeKind, _> = serde_json::from_str("\"tar\"");
            assert!(r.is_err());
        }
    }

    /// 按被测函数归组：测试路径为 `models::volume_kind::tests::disk_usage_basis::<用例>`。
    mod disk_usage_basis {
        use super::*;

        #[test]
        fn disk_usage_basis_covers_every_kind() {
            // 遍历 ALL：每种类型都有明确口径，目录取直属图片字节、容器取文件大小
            for kind in ALL {
                let expected = match kind {
                    VolumeKind::Folder => DiskUsageBasis::DirectImageBytes,
                    VolumeKind::Zip | VolumeKind::SevenZ | VolumeKind::Rar => {
                        DiskUsageBasis::ContainerFileSize
                    }
                };
                assert_eq!(kind.disk_usage_basis(), expected, "{} 的占用口径", kind.as_str());
            }
        }
    }
}
