// Copyright 2026 Arayuz
// SPDX-License-Identifier: AGPL-3.0-only

//! 识别功能点的文字检测段：检测输入预处理、检测推理与概率图后处理。
//!
//! 能力：
//! - 检测输入尺寸计算（长边缩放、长条面积预算折算、各边对齐）
//! - 图片解码、双线性缩放与 NCHW 归一化预处理
//! - 主检测模型推理与概率图后处理（8 连通域、置信度过滤、按面积 / 周长外扩还原文字线范围）
//! - 检测管线编排（检出 → 交叉验证过滤 → 同线归并）

use ort::session::Session;
use ort::value::Tensor;

use crate::error::RecognitionError;
use crate::util::model_usage::ort_unavailable;

use super::geometry::TextBox;
use super::merge::merge_regions;
use super::ocr::last_two_dimensions;
use super::validate::validate_boxes;

/// 主检测模型输入张量名。
const DETECTION_INPUT_NAME: &str = "x";
/// 主检测模型输出张量名（形状 `[1, 1, 高, 宽]`，逐像素文字概率）。
const DETECTION_OUTPUT_NAME: &str = "fetch_name_0";
/// 主检测模型输入缩放的长边目标（像素）。
const DETECTION_LONG_SIDE: f32 = 960.0;
/// 主检测模型输入各边对齐单位（像素）。
const DETECTION_INPUT_ALIGN: usize = 32;
/// 长条图片（长宽比超过 2）的输入面积预算（相对 960×960 的比例）：长边固定 960 会把长条的短边压得过小，
/// 改按面积预算折算缩放比，避免细节丢失。
const DETECTION_PIXEL_BUDGET: f32 = 0.75;
/// 主检测模型归一化均值（按输入通道序，见模块注释的输入约定）。
const DETECTION_MEAN: [f32; 3] = [0.485, 0.456, 0.406];
/// 主检测模型归一化标准差（按输入通道序）。
const DETECTION_STD: [f32; 3] = [0.229, 0.224, 0.225];
/// 主检测概率图二值化阈值：低于此值的像素不算文字。
const DETECTION_BINARIZE_THRESHOLD: f32 = 0.15;
/// 连通域平均置信度阈值：低于此值的连通域丢弃。
const DETECTION_BOX_SCORE_THRESHOLD: f32 = 0.25;
/// 连通域外扩比例：模型预测的是收缩后的文字核心，按面积 / 周长向四周外扩还原文字线范围。
const DETECTION_UNCLIP_RATIO: f32 = 1.4;
/// 外扩后文字框的最小边长（检测输入像素）：低于此值视为噪声丢弃。
const DETECTION_MIN_BOX_SIDE: f32 = 3.0;

/// 主检测输入：缩放归一化后的 NCHW 张量、输入尺寸与原始解码图片。
pub(super) struct DetectionInput {
    /// NCHW 布局的归一化像素，长度 `3 * 输入高 * 输入宽`。
    pub(super) data: Vec<f32>,
    /// 检测输入宽度（32 对齐后的缩放尺寸）。
    pub(super) input_width: usize,
    /// 检测输入高度。
    pub(super) input_height: usize,
    /// 原始解码图片（供交叉验证与区域裁切识别）。
    pub(super) image: image::RgbImage,
}

/// 主检测输入尺寸：长边缩放到 960（长宽比超过 2 的长条按面积预算折算缩放比），各边对齐到 32 像素。
///
/// 计算与取整沿用官方示例的浮点路径（半值取偶），保证同一图片的输入尺寸与示例一致。
fn detection_input_size(width: u32, height: u32) -> (usize, usize) {
    let (width, height) = (width.max(1) as f64, height.max(1) as f64);
    let ratio = if width.max(height) / width.min(height) > 2.0 {
        (DETECTION_PIXEL_BUDGET as f64 * DETECTION_LONG_SIDE as f64 * DETECTION_LONG_SIDE as f64
            / (width * height))
            .sqrt()
            .min(1.0)
    } else {
        DETECTION_LONG_SIDE as f64 / width.max(height)
    };
    let align = DETECTION_INPUT_ALIGN as f64;
    let input_width = (round_half_to_even(width * ratio / align) as usize * DETECTION_INPUT_ALIGN)
        .max(DETECTION_INPUT_ALIGN);
    let input_height = (round_half_to_even(height * ratio / align) as usize * DETECTION_INPUT_ALIGN)
        .max(DETECTION_INPUT_ALIGN);
    (input_width, input_height)
}

/// 四舍五入到最近整数，半值取偶（与官方示例所用 Python `round` 的行为一致）。
pub(super) fn round_half_to_even(value: f64) -> f64 {
    let floor = value.floor();
    if value - floor == 0.5 {
        if (floor as i64) % 2 == 0 {
            floor
        } else {
            floor + 1.0
        }
    } else {
        value.round()
    }
}

/// 预处理：解码图片 → 等比缩放至检测输入尺寸（不补边）→ 归一化为 NCHW；保留原始图片供交叉验证与
/// 区域裁切，并记下输入尺寸供坐标映射。图片解码失败 → 不可用。
///
/// 归一化按官方示例约定：OpenCV 读入的 BGR 通道序直接配 RGB ImageNet 均值 / 方差。
pub(super) fn preprocess(image: &[u8]) -> Result<DetectionInput, RecognitionError> {
    let decoded = image::load_from_memory(image)
        .map_err(|e| RecognitionError::Unavailable(format!("识别图片解码失败：{e}")))?
        .to_rgb8();
    let (width, height) = decoded.dimensions();
    let (input_width, input_height) = detection_input_size(width, height);
    let resized = resize_bilinear(&decoded, input_width, input_height);
    let plane = input_width * input_height;
    let mut data = vec![0f32; 3 * plane];
    for (index, pixel) in resized.iter().enumerate() {
        // BGR 通道序：蓝 / 绿 / 红分别配均值 0.485 / 0.456 / 0.406
        data[index] = (pixel[2] / 255.0 - DETECTION_MEAN[0]) / DETECTION_STD[0];
        data[plane + index] = (pixel[1] / 255.0 - DETECTION_MEAN[1]) / DETECTION_STD[1];
        data[2 * plane + index] = (pixel[0] / 255.0 - DETECTION_MEAN[2]) / DETECTION_STD[2];
    }
    Ok(DetectionInput {
        data,
        input_width,
        input_height,
        image: decoded,
    })
}

/// 双线性缩放（`cv2.INTER_LINEAR` 约定）：目标像素中心映射回源坐标 `(i + 0.5) × 源 / 目标 - 0.5`，
/// 取相邻两像素线性插值；下采样不做足迹平均（模型按该约定训练，缩放方式须一致）。
pub(super) fn resize_bilinear(image: &image::RgbImage, width: usize, height: usize) -> Vec<[f32; 3]> {
    let (source_width, source_height) = image.dimensions();
    let scale_x = source_width as f32 / width as f32;
    let scale_y = source_height as f32 / height as f32;
    let mut resized = Vec::with_capacity(width * height);
    for y in 0..height {
        let source_y = ((y as f32 + 0.5) * scale_y - 0.5).max(0.0);
        let y0 = (source_y.floor() as u32).min(source_height - 1);
        let y1 = (y0 + 1).min(source_height - 1);
        let fy = source_y - y0 as f32;
        for x in 0..width {
            let source_x = ((x as f32 + 0.5) * scale_x - 0.5).max(0.0);
            let x0 = (source_x.floor() as u32).min(source_width - 1);
            let x1 = (x0 + 1).min(source_width - 1);
            let fx = source_x - x0 as f32;
            let (p00, p10) = (image.get_pixel(x0, y0), image.get_pixel(x1, y0));
            let (p01, p11) = (image.get_pixel(x0, y1), image.get_pixel(x1, y1));
            let mut pixel = [0f32; 3];
            for channel in 0..3 {
                let top = p00[channel] as f32 * (1.0 - fx) + p10[channel] as f32 * fx;
                let bottom = p01[channel] as f32 * (1.0 - fx) + p11[channel] as f32 * fx;
                pixel[channel] = top * (1.0 - fy) + bottom * fy;
            }
            resized.push(pixel);
        }
    }
    resized
}

/// 推理：跑主检测模型得到文字框，经交叉验证过滤与同线归并 / 消重叠后返回文字框（原图坐标）。
///
/// 检出框为空时不跑交叉验证；推理或张量提取失败 → 不可用。
pub(super) fn run_detection(
    detector: &mut Session,
    validator: &mut Session,
    data: Vec<f32>,
    input_width: usize,
    input_height: usize,
    image: &image::RgbImage,
) -> Result<Vec<TextBox>, RecognitionError> {
    let (width, height) = image.dimensions();
    let boxes = detect_boxes(detector, data, input_width, input_height, width, height)?;
    let boxes = if boxes.is_empty() {
        boxes
    } else {
        validate_boxes(validator, boxes, image)?
    };
    Ok(merge_regions(boxes))
}

/// 跑主检测模型：推理得到逐像素文字概率图，后处理为文字框（原图坐标）。
fn detect_boxes(
    session: &mut Session,
    data: Vec<f32>,
    input_width: usize,
    input_height: usize,
    width: u32,
    height: u32,
) -> Result<Vec<TextBox>, RecognitionError> {
    let tensor = Tensor::from_array((
        [1usize, 3, input_height, input_width],
        data.into_boxed_slice(),
    ))
    .map_err(ort_unavailable)?;
    let outputs = session
        .run(ort::inputs![DETECTION_INPUT_NAME => tensor])
        .map_err(ort_unavailable)?;
    let (shape, probability) = outputs[DETECTION_OUTPUT_NAME]
        .try_extract_tensor::<f32>()
        .map_err(ort_unavailable)?;
    let (map_width, map_height) = last_two_dimensions(shape);
    if map_width == 0 || map_height == 0 || probability.len() < map_width * map_height {
        return Err(RecognitionError::Unavailable(
            "检测输出形状非法".to_string(),
        ));
    }
    Ok(probability_map_to_boxes(
        &probability[..map_width * map_height],
        map_width,
        map_height,
        width,
        height,
    ))
}

/// 概率图后处理：按二值化阈值取 8 连通域（对角相接并入同域、边界边长只计 4 邻域），逐连通域按
/// 平均置信度过滤，再按面积 / 周长向四周外扩还原文字线范围，映射回原图坐标产出行 / 列级文字框。
///
/// 面积取轮廓多边形的离散近似（像素数 - 边界边数 / 2 + 1）；外扩距离取整到最近整数（按连通域自身
/// 面积 / 周长估计的收缩量是真实收缩量的下界，取最近整数比向下取整更接近原文字线范围）；外扩后
/// 短边低于最小边长者丢弃。
fn probability_map_to_boxes(
    probability: &[f32],
    width: usize,
    height: usize,
    image_width: u32,
    image_height: u32,
) -> Vec<TextBox> {
    let mut visited = vec![false; width * height];
    let mut boxes = Vec::new();
    for start in 0..width * height {
        if visited[start] || probability[start] <= DETECTION_BINARIZE_THRESHOLD {
            continue;
        }
        visited[start] = true;
        let mut stack = vec![start];
        let (mut xmin, mut ymin, mut xmax, mut ymax) = (width, height, 0usize, 0usize);
        let mut count = 0usize;
        let mut score_sum = 0f32;
        // 边界边数（周长）：逐像素数 4 邻域中越界 / 非文字像素的边，每条边界边只计一次
        let mut perimeter = 0usize;
        while let Some(index) = stack.pop() {
            let (x, y) = (index % width, index / width);
            count += 1;
            score_sum += probability[index];
            xmin = xmin.min(x);
            ymin = ymin.min(y);
            xmax = xmax.max(x);
            ymax = ymax.max(y);
            let visit = |neighbour: usize,
                         visited: &mut Vec<bool>,
                         stack: &mut Vec<usize>,
                         perimeter: &mut usize| {
                if probability[neighbour] <= DETECTION_BINARIZE_THRESHOLD {
                    *perimeter += 1;
                } else if !visited[neighbour] {
                    visited[neighbour] = true;
                    stack.push(neighbour);
                }
            };
            // 对角邻域：只并入连通域（8 连通），不计边界边
            let visit_diagonal =
                |neighbour: usize, visited: &mut Vec<bool>, stack: &mut Vec<usize>| {
                    if probability[neighbour] > DETECTION_BINARIZE_THRESHOLD
                        && !visited[neighbour]
                    {
                        visited[neighbour] = true;
                        stack.push(neighbour);
                    }
                };
            if x > 0 {
                visit(index - 1, &mut visited, &mut stack, &mut perimeter);
            } else {
                perimeter += 1;
            }
            if x + 1 < width {
                visit(index + 1, &mut visited, &mut stack, &mut perimeter);
            } else {
                perimeter += 1;
            }
            if y > 0 {
                visit(index - width, &mut visited, &mut stack, &mut perimeter);
            } else {
                perimeter += 1;
            }
            if y + 1 < height {
                visit(index + width, &mut visited, &mut stack, &mut perimeter);
            } else {
                perimeter += 1;
            }
            if x > 0 && y > 0 {
                visit_diagonal(index - width - 1, &mut visited, &mut stack);
            }
            if x + 1 < width && y > 0 {
                visit_diagonal(index - width + 1, &mut visited, &mut stack);
            }
            if x > 0 && y + 1 < height {
                visit_diagonal(index + width - 1, &mut visited, &mut stack);
            }
            if x + 1 < width && y + 1 < height {
                visit_diagonal(index + width + 1, &mut visited, &mut stack);
            }
        }
        let area = count as f32 - perimeter as f32 / 2.0 + 1.0;
        if area <= 0.0 || score_sum / (count as f32) < DETECTION_BOX_SCORE_THRESHOLD {
            continue;
        }
        let delta = (area * DETECTION_UNCLIP_RATIO / perimeter as f32).round();
        let x0 = xmin as f32 - delta;
        let y0 = ymin as f32 - delta;
        let x1 = xmax as f32 + delta;
        let y1 = ymax as f32 + delta;
        if (x1 - x0).min(y1 - y0) < DETECTION_MIN_BOX_SIDE {
            continue;
        }
        boxes.push(TextBox {
            xmin: (x0 * image_width as f32 / width as f32).clamp(0.0, image_width as f32),
            ymin: (y0 * image_height as f32 / height as f32).clamp(0.0, image_height as f32),
            xmax: (x1 * image_width as f32 / width as f32).clamp(0.0, image_width as f32),
            ymax: (y1 * image_height as f32 / height as f32).clamp(0.0, image_height as f32),
        });
    }
    boxes
}

#[cfg(test)]
mod detection_input_size {
    use super::*;

    /// 正常：长边缩放到 960、各边对齐到 32 像素。
    #[test]
    fn detection_input_size_scales_long_side_and_aligns_to_32() {
        // 1000×800：长边 1000 → 缩放比 0.96 → 960×768
        assert_eq!(detection_input_size(1000, 800), (960, 768));
        // 1600×1200：缩放比 0.6，短边缩放值恰为 22.5 个对齐单位 → 半值取偶 → 704
        assert_eq!(detection_input_size(1600, 1200), (960, 704));
    }

    /// 正常（边界）：长宽比超过 2 的长条按面积预算折算缩放比，短边不被压得过小。
    #[test]
    fn detection_input_size_budgets_area_for_long_strips() {
        // 1000×3000：面积预算 0.75×960² → 缩放比 0.48 → 480×1440（长边小于 960）
        assert_eq!(detection_input_size(1000, 3000), (480, 1440));
    }
}

#[cfg(test)]
mod preprocess {
    use super::*;

    /// 正常：预处理按检测输入尺寸等比缩放、不补边，归一化为 NCHW（BGR 通道序配 ImageNet 均值 / 方差）。
    #[test]
    fn preprocess_scales_to_aligned_size_and_normalizes_nchw() {
        // 8×4 白图：长边贴到 960 → 缩放比 120，输入 960×480
        let img = image::RgbImage::from_pixel(8, 4, image::Rgb([255, 255, 255]));
        let mut png = Vec::new();
        img.write_to(&mut std::io::Cursor::new(&mut png), image::ImageFormat::Png)
            .unwrap();
        let input = preprocess(&png).expect("应可预处理");
        assert_eq!(input.input_width, 960);
        assert_eq!(input.input_height, 480);
        assert_eq!(input.data.len(), 3 * 960 * 480);
        assert_eq!(input.image.dimensions(), (8, 4), "保留原始解码图片");
        let plane = 960 * 480;
        assert!(
            (input.data[0] - (1.0 - 0.485) / 0.229).abs() < 1e-4,
            "白像素的蓝通道应归一化为 (1-0.485)/0.229，got {}",
            input.data[0]
        );
        assert!(
            (input.data[plane] - (1.0 - 0.456) / 0.224).abs() < 1e-4,
            "白像素的绿通道应归一化为 (1-0.456)/0.224，got {}",
            input.data[plane]
        );
        assert!(
            (input.data[2 * plane] - (1.0 - 0.406) / 0.225).abs() < 1e-4,
            "白像素的红通道应归一化为 (1-0.406)/0.225，got {}",
            input.data[2 * plane]
        );
    }

    /// 异常：非法图片字节 → 不可用错误（解码失败）。
    #[test]
    fn preprocess_rejects_invalid_image() {
        assert!(matches!(
            preprocess(b"not an image"),
            Err(RecognitionError::Unavailable(_))
        ));
    }
}

#[cfg(test)]
mod resize_bilinear {
    use super::*;

    /// 正常：双线性缩放按 `(i + 0.5) × 源 / 目标 - 0.5` 映射（cv2 `INTER_LINEAR` 约定）。
    #[test]
    fn resize_bilinear_maps_pixel_centers() {
        let mut img = image::RgbImage::new(2, 1);
        img.put_pixel(0, 0, image::Rgb([10, 0, 0]));
        img.put_pixel(1, 0, image::Rgb([20, 0, 0]));
        let resized = resize_bilinear(&img, 4, 1);
        let reds: Vec<f32> = resized.iter().map(|pixel| pixel[0]).collect();
        assert_eq!(reds, vec![10.0, 12.5, 17.5, 20.0]);
    }
}

#[cfg(test)]
mod probability_map_to_boxes {
    use super::*;
    use crate::services::recognition::test_support::with_rects;

    /// 正常：概率图后处理取连通域、按面积 / 周长外扩还原文字线范围并映射回原图坐标。
    #[test]
    fn probability_map_to_boxes_extracts_and_unclips_line() {
        // 100×100 概率图：10 宽 × 50 高的文字线（x 20..29、y 10..59）
        let probability = with_rects(100, &[(20, 10, 29, 59)]);
        let boxes = probability_map_to_boxes(&probability, 100, 100, 100, 100);
        assert_eq!(boxes.len(), 1, "应检出 1 个文字框");
        // 像素数 500、边界边数 120 → 面积 441、外扩距离 floor(441×1.4/120) = 5
        assert_eq!(boxes[0].xmin, 15.0);
        assert_eq!(boxes[0].ymin, 5.0);
        assert_eq!(boxes[0].xmax, 34.0);
        assert_eq!(boxes[0].ymax, 64.0);
    }

    /// 正常：检出框按「输入尺寸 → 原图尺寸」的比值映射回原图坐标。
    #[test]
    fn probability_map_to_boxes_maps_to_original_coordinates() {
        // 输入 100×100、原图 400×300：外扩后的框 (15,5)-(34,64) 按 ×4 / ×3 映射
        let probability = with_rects(100, &[(20, 10, 29, 59)]);
        let boxes = probability_map_to_boxes(&probability, 100, 100, 400, 300);
        assert_eq!(boxes.len(), 1);
        assert_eq!(boxes[0].xmin, 60.0);
        assert_eq!(boxes[0].ymin, 15.0);
        assert_eq!(boxes[0].xmax, 136.0);
        assert_eq!(boxes[0].ymax, 192.0);
    }

    /// 异常（边界）：平均置信度低于阈值、面积为零或外扩后短边过小的连通域被丢弃。
    #[test]
    fn probability_map_to_boxes_drops_low_score_and_tiny_components() {
        let mut probability = vec![0f32; 100 * 100];
        for y in 10..60 {
            for x in 20..30 {
                probability[y * 100 + x] = 0.2; // 平均置信度 0.2 < 0.25
            }
        }
        probability[80 * 100 + 80] = 0.9; // 单像素：面积为零
        probability[90 * 100 + 90] = 0.9; // 两像素：面积为零
        probability[90 * 100 + 91] = 0.9;
        assert!(probability_map_to_boxes(&probability, 100, 100, 100, 100).is_empty());
    }

    /// 正常：对角相接的像素并入同一连通域（8 连通）。
    #[test]
    fn probability_map_to_boxes_joins_diagonal_components() {
        // 两个 4×4 方块仅对角相邻：8 连通下为同一连通域
        let mut probability = vec![0f32; 100 * 100];
        for y in 10..14 {
            for x in 10..14 {
                probability[y * 100 + x] = 0.9;
            }
        }
        for y in 14..18 {
            for x in 14..18 {
                probability[y * 100 + x] = 0.9;
            }
        }
        let boxes = probability_map_to_boxes(&probability, 100, 100, 100, 100);
        assert_eq!(boxes.len(), 1, "对角相接应并入同一连通域");
    }
}
