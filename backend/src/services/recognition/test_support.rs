// Copyright 2026 Arayuz
// SPDX-License-Identifier: AGPL-3.0-only

//! 识别功能点的测试共享夹具：文字框、区域、单元、验证输出与图像构造。
//!
//! 能力：
//! - 识别服务测试对象构造
//! - 文字框 / 文本区域 / 文本单元 / 交叉验证输出构造
//! - 检测掩码、文字线概率图与纯色图片构造

use std::sync::Arc;
use std::time::Duration;

use crate::models::recognition::{TextUnit, UnitDirection};
use crate::util::model_usage::InferenceExecutor;

use super::geometry::TextBox;
use super::service::{OcrEngine, RecognitionService};
use super::units::{RegionKind, TextRegion};
use super::validate::ValidationOutputs;

// 共享夹具：文字框、区域、单元与图像构造。

pub(super) fn service(engine: Arc<dyn OcrEngine>, max_concurrency: usize) -> RecognitionService {
    RecognitionService::new(
        engine,
        InferenceExecutor::new(max_concurrency, Duration::from_secs(5)),
    )
}

/// 构造带原文的单元（供识别服务测试）。
pub(super) fn sample_unit() -> TextUnit {
    TextUnit {
        polygons: vec![vec![[1.0, 2.0], [3.0, 2.0], [3.0, 4.0], [1.0, 4.0]]],
        direction: UnitDirection::Vertical,
        text: "こんにちは".to_string(),
    }
}

/// 构造 YOLO 头输出数据：`rows` 为各候选框的 7 列（中心 x、中心 y、宽、高、置信度、cls0、cls1）。
pub(super) fn blk_data(rows: &[[f32; 7]]) -> (Vec<i64>, Vec<f32>) {
    let shape = vec![1i64, rows.len() as i64, 7];
    let data = rows.iter().flatten().copied().collect();
    (shape, data)
}

/// 构造检测输入尺寸的文字掩码，在给定各矩形内填文字像素（其余为 0）。
/// 矩形坐标须落在 `size`×`size` 内（索引 `y * size + x` 越界会 panic），须与声明的尺寸一致。
pub(super) fn with_rects(size: usize, rects: &[(usize, usize, usize, usize)]) -> Vec<f32> {
    let mut mask = vec![0f32; size * size];
    for &(x0, y0, x1, y1) in rects {
        for y in y0..=y1 {
            for x in x0..=x1 {
                mask[y * size + x] = 1.0;
            }
        }
    }
    mask
}

/// 构造 CTD 文字线概率图（形状 `[1, 2, size, size]`），首通道在给定各矩形内填文字线概率。
pub(super) fn line_data(size: usize, rects: &[(usize, usize, usize, usize)]) -> (Vec<i64>, Vec<f32>) {
    let mut data = with_rects(size, rects);
    data.extend(vec![0f32; size * size]);
    (vec![1i64, 2, size as i64, size as i64], data)
}

/// 构造交叉验证输出（文字线图 + 候选框 + 缩放比）的借用集合。
pub(super) fn validation<'a>(
    line_shape: &'a [i64],
    line: &'a [f32],
    box_shape: &'a [i64],
    blk: &'a [f32],
    scale: f32,
) -> ValidationOutputs<'a> {
    ValidationOutputs {
        line_shape,
        line,
        box_shape,
        blk,
        scale,
    }
}

/// 构造文字框供归并 / 去重的直接测试。
pub(super) fn block(xmin: f32, ymin: f32, xmax: f32, ymax: f32) -> TextBox {
    TextBox {
        xmin,
        ymin,
        xmax,
        ymax,
    }
}

/// 构造指定几何的区域（默认无界散排，供单元组织测试）。
pub(super) fn region_at(x0: f32, y0: f32, x1: f32, y1: f32, text: &str) -> TextRegion {
    TextRegion {
        polygon: vec![[x0, y0], [x1, y0], [x1, y1], [x0, y1]],
        text: text.to_string(),
        block: 1,
        bounded: None,
        kind: RegionKind::Floating,
    }
}

/// 覆写区域的版面类型与所属有界区域。
pub(super) fn with_kind(mut region: TextRegion, kind: RegionKind, bounded: Option<usize>) -> TextRegion {
    region.kind = kind;
    region.bounded = bounded;
    region
}

/// 构造指定覆盖多边形的单元（供外扩测试）。
pub(super) fn unit_with(polygon: Vec<[f32; 2]>, text: &str) -> TextUnit {
    TextUnit {
        polygons: vec![polygon],
        direction: UnitDirection::Vertical,
        text: text.to_string(),
    }
}

/// 构造带原文的区域（供语言标记等测试）。
pub(super) fn region_with_text(text: &str) -> TextRegion {
    TextRegion {
        polygon: vec![[0.0, 0.0], [1.0, 0.0], [1.0, 1.0], [0.0, 1.0]],
        text: text.to_string(),
        block: 1,
        bounded: None,
        kind: RegionKind::Floating,
    }
}

/// 构造 `w`×`h` 的纯色 RGB 图片。
pub(super) fn solid_image(w: u32, h: u32, color: [u8; 3]) -> image::RgbImage {
    image::RgbImage::from_pixel(w, h, image::Rgb(color))
}
