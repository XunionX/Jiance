// Copyright 2026 Arayuz
// SPDX-License-Identifier: AGPL-3.0-only

//! 识别功能点的交叉验证段：CTD 交叉验证预处理、推理与检出框过滤。
//!
//! 能力：
//! - 交叉验证输入预处理（letterbox 等比缩放、黑色补边、RGB 归一化）
//! - 交叉验证推理（文字线概率图与 YOLO 头候选框提取）
//! - 检出框过滤（框内文字线覆盖率达标，或窄框命中候选框兜底）

use ort::session::Session;
use ort::value::Tensor;

use crate::error::RecognitionError;
use crate::util::model_usage::ort_unavailable;

use super::geometry::{box_area, intersection_area, TextBox};
use super::ocr::last_two_dimensions;

/// 交叉验证模型输入边长：`comic-text-detector` 固定接受 1024×1024 输入。
const VALIDATION_INPUT_SIZE: usize = 1024;
/// 交叉验证模型输入张量名。
const VALIDATION_INPUT_NAME: &str = "images";
/// 交叉验证模型 YOLO 头输出张量名（形状 `[1, 候选数, 7]`）。
const VALIDATION_BOX_OUTPUT_NAME: &str = "blk";
/// 交叉验证模型文字线输出张量名（形状 `[1, 2, 高, 宽]`，首通道为文字线概率图）。
const VALIDATION_LINE_OUTPUT_NAME: &str = "det";
/// YOLO 头每个候选框的列数：中心 x、中心 y、宽、高、置信度、类别 0 分、类别 1 分。
const VALIDATION_BOX_COLUMNS: usize = 7;
/// 候选框置信度阈值：低于此值的候选框不算命中。
const VALIDATION_CONFIDENCE_THRESHOLD: f32 = 0.4;
/// 文字线概率阈值：低于此值的像素不算文字线。
const VALIDATION_LINE_THRESHOLD: f32 = 0.3;
/// 文字线覆盖率下限：框内文字线像素占比达到此值即保留。
/// 非文字误检框（金属边 / 高光 / 皮带扣）的覆盖率明显低于此值、真文字框明显高于此值
/// （两者最近的实测值约 0.11 与 0.16，阈值取 0.12 使两侧留有余量）。
const VALIDATION_LINE_COVERAGE: f32 = 0.12;
/// 窄框短边上限（CTD 输入像素）：覆盖率不达标时，只有短边不超过此值的框可用候选框命中兜底
/// （竖排文字的窄列覆盖面积小，靠该兜底保留）。
const VALIDATION_NARROW_SIDE: f32 = 8.0;
/// 候选框命中的 IoU 下限。
const VALIDATION_BLK_IOU: f32 = 0.2;
/// 候选框命中的包含度下限（重叠面积 / 较小者面积）。
const VALIDATION_BLK_CONTAINMENT: f32 = 0.5;

/// 交叉验证输出：文字线概率图（首通道）、YOLO 头候选框与 letterbox 缩放比。
pub(super) struct ValidationOutputs<'a> {
    /// 文字线概率图形状 `[1, 2, 高, 宽]` 与展平数据（首通道为文字线概率图）。
    pub(super) line_shape: &'a [i64],
    pub(super) line: &'a [f32],
    /// 候选框形状 `[1, 候选数, 列数]` 与展平数据。
    pub(super) box_shape: &'a [i64],
    pub(super) blk: &'a [f32],
    /// letterbox 缩放比（原图 → CTD 输入）。
    pub(super) scale: f32,
}

/// 交叉验证：跑 CTD 取文字线概率图与候选框，过滤主检测的非文字误检框。
pub(super) fn validate_boxes(
    session: &mut Session,
    boxes: Vec<TextBox>,
    image: &image::RgbImage,
) -> Result<Vec<TextBox>, RecognitionError> {
    let (data, scale) = preprocess_validation(image);
    let tensor = Tensor::from_array((
        [1usize, 3, VALIDATION_INPUT_SIZE, VALIDATION_INPUT_SIZE],
        data.into_boxed_slice(),
    ))
    .map_err(ort_unavailable)?;
    let outputs = session
        .run(ort::inputs![VALIDATION_INPUT_NAME => tensor])
        .map_err(ort_unavailable)?;
    let (line_shape, line) = outputs[VALIDATION_LINE_OUTPUT_NAME]
        .try_extract_tensor::<f32>()
        .map_err(ort_unavailable)?;
    let (box_shape, blk) = outputs[VALIDATION_BOX_OUTPUT_NAME]
        .try_extract_tensor::<f32>()
        .map_err(ort_unavailable)?;
    Ok(filter_validated(
        boxes,
        &ValidationOutputs {
            line_shape,
            line,
            box_shape,
            blk,
            scale,
        },
    ))
}

/// 交叉验证预处理：解码图 letterbox 等比缩放（保持长宽比、左上对齐、黑色补边）至 1024×1024 →
/// 归一化为 NCHW（RGB，0..1）；返回张量数据与缩放比（原图 → 输入）。
fn preprocess_validation(image: &image::RgbImage) -> (Vec<f32>, f32) {
    let (width, height) = image.dimensions();
    let input = VALIDATION_INPUT_SIZE as f32;
    let scale = (input / width as f32).min(input / height as f32);
    let scaled_width = ((width as f32 * scale).round() as u32).clamp(1, VALIDATION_INPUT_SIZE as u32);
    let scaled_height =
        ((height as f32 * scale).round() as u32).clamp(1, VALIDATION_INPUT_SIZE as u32);
    let resized = image::imageops::resize(
        image,
        scaled_width,
        scaled_height,
        image::imageops::FilterType::Triangle,
    );
    let mut canvas = image::RgbImage::from_pixel(
        VALIDATION_INPUT_SIZE as u32,
        VALIDATION_INPUT_SIZE as u32,
        image::Rgb([0, 0, 0]),
    );
    image::imageops::overlay(&mut canvas, &resized, 0, 0);
    let plane = VALIDATION_INPUT_SIZE * VALIDATION_INPUT_SIZE;
    let mut data = vec![0f32; 3 * plane];
    for (index, pixel) in canvas.pixels().enumerate() {
        data[index] = pixel[0] as f32 / 255.0;
        data[plane + index] = pixel[1] as f32 / 255.0;
        data[2 * plane + index] = pixel[2] as f32 / 255.0;
    }
    (data, scale)
}

/// 用 CTD 输出过滤检出框：保留满足任一条件的框——框内文字线覆盖率达标，或框在 CTD 坐标下为窄框
/// 且命中 CTD 候选框。
///
/// 框先按 letterbox 缩放比映射到 CTD 输入坐标；覆盖率按框内像素统计。
fn filter_validated(boxes: Vec<TextBox>, outputs: &ValidationOutputs) -> Vec<TextBox> {
    let (line_width, line_height) = last_two_dimensions(outputs.line_shape);
    let line = if line_width > 0 && line_height > 0 && outputs.line.len() >= line_width * line_height
    {
        &outputs.line[..line_width * line_height]
    } else {
        &[][..]
    };
    let candidates = validation_candidates(outputs.box_shape, outputs.blk);
    let scale = if outputs.scale > 0.0 { outputs.scale } else { 1.0 };
    boxes
        .into_iter()
        .filter(|block| {
            let mapped = TextBox {
                xmin: block.xmin * scale,
                ymin: block.ymin * scale,
                xmax: block.xmax * scale,
                ymax: block.ymax * scale,
            };
            let coverage = line_coverage(&mapped, line, line_width, line_height);
            let narrow =
                (mapped.xmax - mapped.xmin).min(mapped.ymax - mapped.ymin) <= VALIDATION_NARROW_SIDE;
            coverage >= VALIDATION_LINE_COVERAGE || (narrow && blk_hit(&mapped, &candidates))
        })
        .collect()
}

/// 框内文字线覆盖率：框（CTD 输入坐标）内文字线概率超过阈值的像素占比；框退化或越界时按 0 计。
fn line_coverage(block: &TextBox, line: &[f32], width: usize, height: usize) -> f32 {
    if width == 0 || height == 0 || line.len() < width * height {
        return 0.0;
    }
    let x0 = block.xmin.floor().clamp(0.0, width as f32) as usize;
    let y0 = block.ymin.floor().clamp(0.0, height as f32) as usize;
    let x1 = block.xmax.ceil().clamp(0.0, width as f32) as usize;
    let y1 = block.ymax.ceil().clamp(0.0, height as f32) as usize;
    if x1 <= x0 || y1 <= y0 {
        return 0.0;
    }
    let mut text = 0usize;
    let mut total = 0usize;
    for y in y0..y1 {
        for x in x0..x1 {
            total += 1;
            if line[y * width + x] > VALIDATION_LINE_THRESHOLD {
                text += 1;
            }
        }
    }
    if total == 0 {
        0.0
    } else {
        text as f32 / total as f32
    }
}

/// CTD 候选框提取：按置信度过滤 YOLO 头输出（CTD 输入坐标）；输出形状不含候选框列时返回空。
fn validation_candidates(shape: &[i64], blk: &[f32]) -> Vec<TextBox> {
    if shape.len() < 3 || shape[2] < VALIDATION_BOX_COLUMNS as i64 {
        return Vec::new();
    }
    let count = shape[1].max(0) as usize;
    let stride = shape[2] as usize;
    let mut candidates = Vec::new();
    for row in blk.chunks_exact(stride).take(count) {
        if row[4] < VALIDATION_CONFIDENCE_THRESHOLD {
            continue;
        }
        let (center_x, center_y, box_width, box_height) = (row[0], row[1], row[2], row[3]);
        candidates.push(TextBox {
            xmin: center_x - box_width / 2.0,
            ymin: center_y - box_height / 2.0,
            xmax: center_x + box_width / 2.0,
            ymax: center_y + box_height / 2.0,
        });
    }
    candidates
}

/// 框是否命中任一候选框：与候选框的 IoU 或包含度（重叠面积 / 较小者面积）达阈值。
fn blk_hit(block: &TextBox, candidates: &[TextBox]) -> bool {
    candidates.iter().any(|candidate| {
        let smaller = box_area(candidate).min(box_area(block));
        if smaller <= 0.0 {
            return false;
        }
        let intersection = intersection_area(candidate, block);
        if intersection <= 0.0 {
            return false;
        }
        let union = box_area(candidate) + box_area(block) - intersection;
        let iou = if union > 0.0 {
            intersection / union
        } else {
            0.0
        };
        let containment = intersection / smaller;
        iou > VALIDATION_BLK_IOU || containment > VALIDATION_BLK_CONTAINMENT
    })
}

#[cfg(test)]
mod filter_validated {
    use super::*;
    use crate::services::recognition::test_support::{blk_data, block, line_data, validation};

    /// 正常：框内文字线覆盖率达标即保留。
    #[test]
    fn filter_validated_keeps_covered_box() {
        let (line_shape, line) = line_data(64, &[(10, 10, 29, 29)]);
        let (box_shape, blk) = blk_data(&[]);
        let kept = filter_validated(
            vec![block(10.0, 10.0, 30.0, 30.0)],
            &validation(&line_shape, &line, &box_shape, &blk, 1.0),
        );
        assert_eq!(kept.len(), 1, "覆盖率 1.0 应保留");
    }

    /// 异常：覆盖率不足的宽框被滤除（候选框命中也不兜底）。
    #[test]
    fn filter_validated_drops_uncovered_wide_box() {
        let (line_shape, line) = line_data(64, &[]);
        let (box_shape, blk) = blk_data(&[[20.0, 20.0, 40.0, 40.0, 0.9, 0.1, 0.9]]);
        let kept = filter_validated(
            vec![block(0.0, 0.0, 40.0, 40.0)],
            &validation(&line_shape, &line, &box_shape, &blk, 1.0),
        );
        assert!(kept.is_empty(), "宽框覆盖率不足应被滤除");
    }

    /// 正常：覆盖率不足但为窄框且命中候选框时保留（竖排窄列兜底）。
    #[test]
    fn filter_validated_keeps_narrow_box_with_candidate_hit() {
        let (line_shape, line) = line_data(64, &[]);
        let (box_shape, blk) = blk_data(&[[8.0, 30.0, 10.0, 50.0, 0.9, 0.1, 0.9]]);
        // 窄框：6 宽 × 40 高（短边 6 ≤ 8），候选框完全覆盖
        let kept = filter_validated(
            vec![block(5.0, 10.0, 11.0, 50.0)],
            &validation(&line_shape, &line, &box_shape, &blk, 1.0),
        );
        assert_eq!(kept.len(), 1, "窄框命中候选框应保留");
    }

    /// 异常：窄框未命中候选框时仍被滤除。
    #[test]
    fn filter_validated_drops_narrow_box_without_candidate() {
        let (line_shape, line) = line_data(64, &[]);
        let (box_shape, blk) = blk_data(&[[8.0, 30.0, 10.0, 50.0, 0.2, 0.1, 0.9]]);
        let kept = filter_validated(
            vec![block(5.0, 10.0, 11.0, 50.0)],
            &validation(&line_shape, &line, &box_shape, &blk, 1.0),
        );
        assert!(kept.is_empty(), "窄框无候选框命中应被滤除");
    }

    /// 正常：覆盖率按阈值二分——略低于阈值滤除、略高于阈值保留。
    #[test]
    fn filter_validated_splits_on_coverage_threshold() {
        let (box_shape, blk) = blk_data(&[]);
        // 20×20 框（400 像素）：44 像素文字线 → 0.11 < 0.12 滤除
        let (line_shape, line) = line_data(64, &[(10, 10, 20, 13)]);
        let kept = filter_validated(
            vec![block(10.0, 10.0, 30.0, 30.0)],
            &validation(&line_shape, &line, &box_shape, &blk, 1.0),
        );
        assert!(kept.is_empty(), "覆盖率 0.11 应滤除");
        // 52 像素文字线 → 0.13 ≥ 0.12 保留
        let (line_shape, line) = line_data(64, &[(10, 10, 22, 13)]);
        let kept = filter_validated(
            vec![block(10.0, 10.0, 30.0, 30.0)],
            &validation(&line_shape, &line, &box_shape, &blk, 1.0),
        );
        assert_eq!(kept.len(), 1, "覆盖率 0.13 应保留");
    }

    /// 正常：框先按 letterbox 缩放比映射到 CTD 坐标再判定（窄框判定用映射后的短边）。
    #[test]
    fn filter_validated_maps_box_by_scale_before_judging() {
        let (line_shape, line) = line_data(64, &[]);
        let (box_shape, blk) = blk_data(&[[2.0, 20.0, 4.0, 40.0, 0.9, 0.1, 0.9]]);
        // 原图框 40 宽 × 400 高 → 按 0.1 映射后为 4 宽 × 40 高（短边 4 ≤ 8）→ 窄框兜底
        let kept = filter_validated(
            vec![block(0.0, 0.0, 40.0, 400.0)],
            &validation(&line_shape, &line, &box_shape, &blk, 0.1),
        );
        assert_eq!(kept.len(), 1, "映射后为窄框且命中候选框应保留");
        // 同一框不缩放（scale 1.0）时为宽框 → 滤除
        let kept = filter_validated(
            vec![block(0.0, 0.0, 40.0, 400.0)],
            &validation(&line_shape, &line, &box_shape, &blk, 1.0),
        );
        assert!(kept.is_empty(), "未映射时为宽框应滤除");
    }
}

#[cfg(test)]
mod validation_candidates {
    use super::*;
    use crate::services::recognition::test_support::blk_data;

    /// 正常：候选框按置信度阈值过滤；输出形状不含候选框列时返回空。
    #[test]
    fn validation_candidates_filter_by_confidence() {
        let (shape, blk) = blk_data(&[
            [50.0, 50.0, 20.0, 20.0, 0.9, 0.1, 0.9],
            [10.0, 10.0, 5.0, 5.0, 0.2, 0.1, 0.9],
        ]);
        let candidates = validation_candidates(&shape, &blk);
        assert_eq!(candidates.len(), 1);
        assert_eq!(candidates[0].xmin, 40.0);
        assert_eq!(candidates[0].ymax, 60.0);
        assert!(validation_candidates(&[1i64, 0], &[]).is_empty());
    }
}

#[cfg(test)]
mod line_coverage {
    use super::*;
    use crate::services::recognition::test_support::{block, line_data};

    /// 异常（边界）：框完全越界或退化为零面积时覆盖率为 0。
    #[test]
    fn line_coverage_zero_for_out_of_bounds_box() {
        let (_, line) = line_data(64, &[(0, 0, 63, 63)]);
        assert_eq!(
            line_coverage(&block(100.0, 100.0, 120.0, 120.0), &line, 64, 64),
            0.0
        );
        assert_eq!(
            line_coverage(&block(10.0, 10.0, 10.0, 20.0), &line, 64, 64),
            0.0
        );
    }
}
