// Copyright 2026 Arayuz
// SPDX-License-Identifier: AGPL-3.0-only

//! 识别功能点的几何工具：文字框几何量、多边形包围盒与方向判定。
//!
//! 能力：
//! - 文字框（轴对齐矩形）面积、交集、并集、间隙与沿文字方向 / 垂直方向的范围
//! - 多边形包围盒与竖排判定

/// 一个文字框（原图像素坐标，轴对齐外接矩形）。
#[derive(Clone, Copy)]
pub(super) struct TextBox {
    pub(super) xmin: f32,
    pub(super) ymin: f32,
    pub(super) xmax: f32,
    pub(super) ymax: f32,
}

/// 文字框面积。
pub(super) fn box_area(block: &TextBox) -> f32 {
    (block.xmax - block.xmin).max(0.0) * (block.ymax - block.ymin).max(0.0)
}

/// 两个文字框的重叠面积。
pub(super) fn intersection_area(a: &TextBox, b: &TextBox) -> f32 {
    let width = (a.xmax.min(b.xmax) - a.xmin.max(b.xmin)).max(0.0);
    let height = (a.ymax.min(b.ymax) - a.ymin.max(b.ymin)).max(0.0);
    width * height
}

/// 两个文字框的外接并集。
pub(super) fn union_box(a: &TextBox, b: &TextBox) -> TextBox {
    TextBox {
        xmin: a.xmin.min(b.xmin),
        ymin: a.ymin.min(b.ymin),
        xmax: a.xmax.max(b.xmax),
        ymax: a.ymax.max(b.ymax),
    }
}

/// 两框沿垂直于文字方向的间隙（重叠时为负）。
pub(super) fn perpendicular_gap(a: &TextBox, b: &TextBox, vertical: bool) -> f32 {
    let (a_range, b_range) = (perp_axis(a, vertical), perp_axis(b, vertical));
    (b_range.0 - a_range.1).max(a_range.0 - b_range.1)
}

/// 两框沿文字方向的重叠长度（不相交为负）。
pub(super) fn text_overlap(a: &TextBox, b: &TextBox, vertical: bool) -> f32 {
    let (a_range, b_range) = (text_axis(a, vertical), text_axis(b, vertical));
    a_range.1.min(b_range.1) - a_range.0.max(b_range.0)
}

/// 文字框是否竖排（高 ≥ 宽）。
pub(super) fn is_vertical(block: &TextBox) -> bool {
    block.ymax - block.ymin >= block.xmax - block.xmin
}

/// 文字框线宽（垂直于文字方向的尺寸）。
pub(super) fn box_thickness(block: &TextBox) -> f32 {
    (block.xmax - block.xmin).min(block.ymax - block.ymin).max(0.0)
}

/// 文字框长度（沿文字方向的尺寸）。
pub(super) fn box_length(block: &TextBox) -> f32 {
    (block.xmax - block.xmin).max(block.ymax - block.ymin).max(0.0)
}

/// 组件沿垂直于文字方向的范围 `(min, max)`：竖排取 x 轴，横排取 y 轴。
pub(super) fn perp_axis(block: &TextBox, vertical: bool) -> (f32, f32) {
    if vertical {
        (block.xmin, block.xmax)
    } else {
        (block.ymin, block.ymax)
    }
}

/// 组件沿文字方向的范围 `(min, max)`：竖排取 y 轴，横排取 x 轴。
pub(super) fn text_axis(block: &TextBox, vertical: bool) -> (f32, f32) {
    if vertical {
        (block.ymin, block.ymax)
    } else {
        (block.xmin, block.xmax)
    }
}

/// 多边形包围盒 `[xmin, ymin, xmax, ymax]`；空多边形返回全 0。
pub(super) fn polygon_bounds(polygon: &[[f32; 2]]) -> [f32; 4] {
    let mut bounds = [f32::INFINITY, f32::INFINITY, f32::NEG_INFINITY, f32::NEG_INFINITY];
    for [x, y] in polygon {
        bounds[0] = bounds[0].min(*x);
        bounds[1] = bounds[1].min(*y);
        bounds[2] = bounds[2].max(*x);
        bounds[3] = bounds[3].max(*y);
    }
    if bounds[0] > bounds[2] {
        return [0.0, 0.0, 0.0, 0.0];
    }
    bounds
}

/// 多边形是否竖排（高不小于宽）。
pub(super) fn polygon_is_vertical(polygon: &[[f32; 2]]) -> bool {
    let bounds = polygon_bounds(polygon);
    bounds[3] - bounds[1] >= bounds[2] - bounds[0]
}
