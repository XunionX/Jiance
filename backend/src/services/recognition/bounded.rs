// Copyright 2026 Arayuz
// SPDX-License-Identifier: AGPL-3.0-only

//! 识别功能点的有界区域分析：页面亮区连通域抽样与文字框所属有界区域判定。
//!
//! 能力：
//! - 有界亮区分析（四连通亮区、不触页边且面积达标即判有界并逐像素标记）
//! - 亮区形状判定（近椭圆 / 近矩形）与取点所属亮区查询
//! - 文字框所属有界区域取样

use super::geometry::{box_thickness, TextBox};

/// 有界性判定：亮区亮度下限（0..255 的均值）。达到此值才属于气泡 / 旁白框的内部亮区。
const BOUNDED_BRIGHTNESS: u8 = 200;
/// 有界性判定：亮区面积上限（相对整页像素）。超过即视为页面背景 / 大面积留白，不判有界。
/// 取 0.4：页背景因触边已被排除，此上限只兜底「封闭的大片留白」；上限偏大时靠段分组避免把
/// 大片留白上的多段文字并成一句。
const BOUNDED_MAX_AREA_RATIO: f32 = 0.4;
/// 有界性判定：亮区面积下限（绝对像素）。小于即视为噪点 / 小片白斑，不判有界
/// （如孤立标点周围的一小块白斑，不足以构成气泡 / 旁白框）。
const BOUNDED_MIN_AREA: usize = 2000;
/// 有界形状判定：亮区像素数 / 核心包围盒面积达到此值视为近矩形（旁白框 / 面板），否则视为近椭圆（气泡）。
const BOUNDED_ROUNDNESS: f32 = 0.9;
/// 有界性采样：从文字框四边向外取样的距离（相对线宽），用于落点取气泡内部亮区。
const BOUNDED_SAMPLE_DISTANCE_RATIO: f32 = 0.5;

/// 亮区像素未被访问。
const AREA_UNVISITED: u8 = u8::MAX;
/// 亮区非有界（触页边或面积超限）。
const AREA_NOT_BOUNDED: u8 = u8::MAX - 1;
/// 亮区正在填充（临时标记）。
const AREA_VISITING: u8 = u8::MAX - 2;

/// 有界亮区（气泡 / 旁白框内部）分析结果：亮区信息与逐像素标记。
pub(super) struct BoundedAreas {
    /// 各亮区信息。
    areas: Vec<BoundedArea>,
    /// 逐像素标记（行优先）：未访问 / 非有界 / 区域下标 + 1。
    labels: Vec<u8>,
    /// 页宽（像素）。
    width: usize,
    /// 页高（像素）。
    height: usize,
}

/// 单个有界亮区：像素数与核心包围盒面积（只用于判有界与形状，不参与覆盖形状）。
struct BoundedArea {
    /// 亮区像素数。
    pixels: usize,
    /// 核心包围盒面积（用于形状判定）。
    core_area: f32,
}

impl BoundedAreas {
    /// 该亮区形状是否近椭圆（气泡）：像素数 / 核心包围盒面积低于矩形判据。
    pub(super) fn is_round(&self, area: usize) -> bool {
        let area_info = &self.areas[area];
        (area_info.pixels as f32) / area_info.core_area.max(1.0) < BOUNDED_ROUNDNESS
    }

    /// 取点所在的有界区域下标；越界 / 未访问 / 非有界 → `None`。
    fn area_at(&self, x: f32, y: f32) -> Option<usize> {
        if x < 0.0 || y < 0.0 {
            return None;
        }
        let (px, py) = (x as usize, y as usize);
        if px >= self.width || py >= self.height {
            return None;
        }
        match self.labels[py * self.width + px] {
            AREA_UNVISITED | AREA_NOT_BOUNDED | AREA_VISITING => None,
            label => Some(label as usize - 1),
        }
    }
}

/// 分析页面的有界亮区：亮区四连通、不触页边且面积在气泡量级的连通域记为有界区域并逐像素标记。
///
/// 口径与局限：
/// - 亮度以像素 RGB 均值衡量；气泡 / 旁白框内部明显亮于描边与画面时判得准；
/// - 与页边相连的亮区（页面背景、开口区域）与面积超过上限的亮区（大面积留白）都不判有界；
/// - 纯暗底气泡不判有界，按无界散排处理。
pub(super) fn analyze_bounded_areas(image: &image::RgbImage) -> BoundedAreas {
    let width = image.width() as usize;
    let height = image.height() as usize;
    let raw = image.as_raw();
    let bright = |index: usize| -> bool {
        let base = index * 3;
        (raw[base] as u32 + raw[base + 1] as u32 + raw[base + 2] as u32) / 3
            >= BOUNDED_BRIGHTNESS as u32
    };
    let max_area = (width * height) as f32 * BOUNDED_MAX_AREA_RATIO;
    let min_area = BOUNDED_MIN_AREA as f32;
    let mut labels = vec![AREA_UNVISITED; width * height];
    let mut areas: Vec<BoundedArea> = Vec::new();
    let mut pending: Vec<usize> = Vec::new();
    for start in 0..width * height {
        if labels[start] != AREA_UNVISITED {
            continue;
        }
        if !bright(start) {
            labels[start] = AREA_NOT_BOUNDED;
            continue;
        }
        pending.clear();
        pending.push(start);
        labels[start] = AREA_VISITING;
        let mut cursor = 0usize;
        let mut touches_border = false;
        let mut overflow = false;
        let mut xmin = width as f32;
        let mut ymin = height as f32;
        let mut xmax = 0f32;
        let mut ymax = 0f32;
        while cursor < pending.len() {
            let index = pending[cursor];
            cursor += 1;
            let (x, y) = (index % width, index / width);
            xmin = xmin.min(x as f32);
            ymin = ymin.min(y as f32);
            xmax = xmax.max(x as f32);
            ymax = ymax.max(y as f32);
            if x == 0 || y == 0 || x + 1 == width || y + 1 == height {
                touches_border = true;
            }
            let neighbors = [
                if x > 0 { Some(index - 1) } else { None },
                if x + 1 < width { Some(index + 1) } else { None },
                if y > 0 { Some(index - width) } else { None },
                if y + 1 < height { Some(index + width) } else { None },
            ];
            for neighbor in neighbors.into_iter().flatten() {
                if labels[neighbor] == AREA_UNVISITED && bright(neighbor) {
                    labels[neighbor] = AREA_VISITING;
                    pending.push(neighbor);
                }
            }
            if pending.len() as f32 > max_area {
                overflow = true;
                break;
            }
        }
        let label = if touches_border || overflow || (pending.len() as f32) < min_area {
            AREA_NOT_BOUNDED
        } else {
            areas.push(BoundedArea {
                pixels: pending.len(),
                core_area: ((xmax - xmin + 1.0) * (ymax - ymin + 1.0)).max(1.0),
            });
            areas.len() as u8
        };
        for &index in &pending {
            labels[index] = label;
        }
    }
    BoundedAreas {
        areas,
        labels,
        width,
        height,
    }
}

/// 取文字框所在的有界区域：从框四边向外取样（气泡 / 框内部在文字四周留有亮区），命中即返回。
///
/// 取样落点可能压在笔画或画面图案上，故按由近及远两档距离、四个方向依次取样，取首个命中。
pub(super) fn bounded_area_of(areas: &BoundedAreas, block: &TextBox) -> Option<usize> {
    let thickness = box_thickness(block).max(1.0);
    let mid_x = (block.xmin + block.xmax) / 2.0;
    let mid_y = (block.ymin + block.ymax) / 2.0;
    for distance in [
        BOUNDED_SAMPLE_DISTANCE_RATIO * thickness,
        thickness,
        2.0 * thickness,
    ] {
        let samples = [
            (block.xmin - distance, mid_y),
            (block.xmax + distance, mid_y),
            (mid_x, block.ymin - distance),
            (mid_x, block.ymax + distance),
        ];
        for (x, y) in samples {
            if let Some(area) = areas.area_at(x, y) {
                return Some(area);
            }
        }
    }
    None
}

#[cfg(test)]
mod analyze_bounded_areas {
    use super::*;

    /// 正常：有界亮区分析——闭合圆环内部判有界，触边页背景不判有界。
    #[test]
    fn analyze_bounded_areas_finds_enclosed_region() {
        let mut img = image::RgbImage::from_pixel(120, 120, image::Rgb([255, 255, 255]));
        for y in 0..120i32 {
            for x in 0..120i32 {
                let distance = (x - 60).pow(2) + (y - 60).pow(2);
                if (26 * 26..=30 * 30).contains(&distance) {
                    img.put_pixel(x as u32, y as u32, image::Rgb([0, 0, 0]));
                }
            }
        }
        let areas = analyze_bounded_areas(&img);
        assert_eq!(areas.areas.len(), 1, "闭合圆环内部应判为一个有界亮区");
        assert!(areas.is_round(0), "圆环内部应为近椭圆");
        assert_eq!(areas.area_at(60.0, 60.0), Some(0), "圆心应落在有界亮区");
        assert_eq!(areas.area_at(2.0, 2.0), None, "触边页背景不判有界");
        assert_eq!(areas.area_at(60.0, 100.0), None, "圆环外的亮区不判有界");
    }

    /// 正常：矩形亮区判为近矩形（面板）。
    #[test]
    fn analyze_bounded_areas_marks_rectangular_region() {
        let mut img = image::RgbImage::from_pixel(240, 240, image::Rgb([40, 40, 40]));
        for y in 40..160i32 {
            for x in 40..200i32 {
                img.put_pixel(x as u32, y as u32, image::Rgb([255, 255, 255]));
            }
        }
        let areas = analyze_bounded_areas(&img);
        assert_eq!(areas.areas.len(), 1, "矩形亮区（不触边）应判为一个有界亮区");
        assert!(!areas.is_round(0), "矩形亮区应为近矩形");
        assert_eq!(areas.area_at(120.0, 100.0), Some(0));
    }
}
