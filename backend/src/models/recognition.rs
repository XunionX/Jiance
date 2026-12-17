// Copyright 2026 Arayuz
// SPDX-License-Identifier: AGPL-3.0-only

//! 识别契约：单元覆盖形状、文字方向与整页识别结果。
//!
//! 能力：
//! - 单元文字方向枚举（竖排 / 横排）
//! - 单元模型：覆盖形状的一组多边形、文字方向与整句原文
//! - 整页识别结果：组织好的单元列表与整页语言标记

use serde::Serialize;

/// 单元文字方向（进接口，供覆盖层按方向排版）。
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "lowercase")]
pub enum UnitDirection {
    /// 竖排（列自右向左）。
    Vertical,
    /// 横排（行自上而下）。
    Horizontal,
}

/// 一个「组织好的单元」：可直接交给翻译、并按其形状与方向覆盖原文位置。
#[derive(Debug, Clone, Serialize)]
pub struct TextUnit {
    /// 单元覆盖形状：一组近似多边形（每项为该多边形顶点列表，图片像素坐标，4 点或更多）。
    ///
    /// 有气泡 / 旁白框的单元为 1 个（该亮区轮廓）；无气泡的文字块为块内各列 / 各行自身的多边形
    /// （按阅读顺序排列）；无界单行 / 列单元为 1 个（自身）。
    pub polygons: Vec<Vec<[f32; 2]>>,
    /// 文字方向。
    pub direction: UnitDirection,
    /// 单元整句原文（已按阅读顺序拼好）。
    pub text: String,
}

/// 一页的识别结果：组织好的单元列表与整页语言标记。
#[derive(Debug, Clone, Serialize)]
pub struct PageRecognition {
    /// 整页语言标记（粗粒度，仅标记、不做自动决策）：`ja` / `zh` / `latin` / `unknown`。
    pub language: String,
    /// 组织好的单元列表。
    pub units: Vec<TextUnit>,
}
