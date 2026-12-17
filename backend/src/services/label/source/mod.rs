// Copyright 2026 Arayuz
// SPDX-License-Identifier: AGPL-3.0-only

//! 标签来源实现：path 与 bracket 两个自动来源。
//!
//! 能力：
//! - 各来源的取值提取规则（路径分段 / 标题括号组）
//! - 各来源的标签生成实现（`LabelGenerator`：来源元数据、标签类型声明、要注册的卷事件处理方列表与全库重算）
//! - 各来源的卷事件处理方（新增生成、移动 / 改名重算、删卷清理、重置清空）
//!
//! 契约：
//! - 每个来源只有一个实现对象承载标签生成与本来源卷事件处理方，构造时同时注入卷服务与标签服务；
//!   来源元数据只经 `metadata()` 返回（`SourceMetadata` 字面），要注册的处理方列表由
//!   `volume_event_handlers()` 方法内的局部处理方对象实现并返回，装配处逐个登记
//! - 标签生成实现的全库重算自行查数据、经自身持有的标签服务机制处理自身标签与关联；本模块
//!   不承载清单组装、注册或构造逻辑（组装在标签模块入口）
//!
//! 注意：处理方在卷记录写入方之后注册，以读取其回填的新增卷 id。

mod bracket;
mod path;

pub(super) use bracket::BracketGenerator;
pub(super) use path::PathGenerator;
