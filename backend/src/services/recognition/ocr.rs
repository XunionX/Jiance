// Copyright 2026 Arayuz
// SPDX-License-Identifier: AGPL-3.0-only

//! 识别功能点的逐区域文字识别段：区域裁切、识别预处理、CTC 推理与逐条退化保护。
//!
//! 能力：
//! - 区域裁切与识别输入预处理（竖排摆正、等比缩放、NCHW 归一化）
//! - 内置文字识别推理与 CTC 贪心解码
//! - 逐条识别退化保护（退化判定、二值化重试与择更优结果）
//! - 文字框转文字区域

use ort::session::Session;
use ort::value::Tensor;

use crate::error::RecognitionError;
use crate::util::model_usage::ort_unavailable;

use super::detect::{resize_bilinear, round_half_to_even};
use super::geometry::TextBox;
use super::units::{RegionKind, TextRegion};

/// 逐条识别退化判定：输出长度相对预期字数的下限比例（异常短）。
const OCR_LENGTH_MIN_RATIO: f32 = 0.35;
/// 逐条识别退化判定：输出长度相对预期字数的上限比例与余量（异常长）。
const OCR_LENGTH_MAX_RATIO: f32 = 2.0;
const OCR_LENGTH_MAX_MARGIN: f32 = 3.0;

/// 识别模型输入张量名。
const RECOGNITION_INPUT_NAME: &str = "x";
/// 识别模型输出张量名（形状 `[1, 步数, 类别数]`，逐位置的类别 logits）。
const RECOGNITION_OUTPUT_NAME: &str = "fetch_name_0";
/// 识别输入高度（像素）：裁切等比缩放到该高度。
const RECOGNITION_INPUT_HEIGHT: usize = 48;
/// 识别输入宽度上限（像素）：自然宽度不超过此值时不缩放。
const RECOGNITION_WIDTH_CAP: usize = 640;
/// 宽行规则：自然宽度超过 `RECOGNITION_WIDE_LINE_THRESHOLD` 时放宽到的宽度上限（像素）。
const RECOGNITION_WIDTH_CAP_WIDE: usize = 2400;
/// 宽行规则的触发阈值（自然宽度，像素）。
const RECOGNITION_WIDE_LINE_THRESHOLD: usize = 2000;
/// 识别输入最小宽度（像素）。
const RECOGNITION_MIN_WIDTH: usize = 16;
/// CTC blank 的类别下标（贪心解码时跳过）。
const RECOGNITION_BLANK_INDEX: usize = 0;

/// 逐区域文字识别：对每个区域裁切原图并识别，把原文填回区域。
///
/// 区域裁切不出有效像素（退化 / 越界）时该区域原文留空（不视为错误）；
/// 识别推理失败向上传播为不可用。
pub(super) fn recognize_regions(
    session: &mut Session,
    vocab: &[String],
    image: &image::RgbImage,
    regions: Vec<TextRegion>,
) -> Result<Vec<TextRegion>, RecognitionError> {
    let mut recognized = Vec::with_capacity(regions.len());
    for mut region in regions {
        region.text = match crop_region(image, &region.polygon) {
            Some(crop) => recognize_region(session, vocab, &crop)?,
            None => String::new(),
        };
        recognized.push(region);
    }
    Ok(recognized)
}

/// 识别单个区域（含退化保护）：主路径跑一次；结果可疑（空白 / 异常短长）时用二值化裁切重跑，
/// 取更优结果（空白主结果被非空重试结果替换；其余按与预期字数的偏离比较）。
///
/// 退化判定不含「重复循环 / 单字高频」类信号：CTC 贪心逐位置取类别、无自回归生成、不会循环，
/// 且重复文字的正确读法（如重复的「鑑定」列）会被这类信号误判。
fn recognize_region(
    session: &mut Session,
    vocab: &[String],
    crop: &image::RgbImage,
) -> Result<String, RecognitionError> {
    let text = run_recognition(session, vocab, crop)?;
    if !degraded(&text, crop) {
        return Ok(text);
    }
    let binarized = binarize_crop(crop);
    let retried = run_recognition(session, vocab, &binarized)?;
    Ok(better_text(&text, &retried, crop))
}

/// 逐条识别退化判定：空白、异常短 / 异常长。
///
/// 标点不计入统计（省略号、引号等重复是正常写法）；纯标点输出（省略号）不按长度异常处理。
fn degraded(text: &str, crop: &image::RgbImage) -> bool {
    let meaningful: Vec<char> = text.chars().filter(|c| !is_punctuation(*c)).collect();
    if meaningful.is_empty() {
        return text.trim().is_empty();
    }
    let expected = expected_chars(crop);
    let length = text.chars().count() as f32;
    length < OCR_LENGTH_MIN_RATIO * expected
        || length > OCR_LENGTH_MAX_RATIO * expected + OCR_LENGTH_MAX_MARGIN
}

/// 择取主结果与重试结果：空白主结果被非空重试结果替换；其余按与预期字数的偏离比较
/// （更接近者胜，相同则保留主结果）。
fn better_text(primary: &str, retried: &str, crop: &image::RgbImage) -> String {
    if retried.trim().is_empty() {
        return primary.to_string();
    }
    if primary.trim().is_empty() {
        return retried.to_string();
    }
    let expected = expected_chars(crop);
    if ocr_score(retried, expected) > ocr_score(primary, expected) {
        retried.to_string()
    } else {
        primary.to_string()
    }
}

/// 识别结果质量分：相对预期字数的偏离（越接近 0 越好）。
fn ocr_score(text: &str, expected: f32) -> f32 {
    -((text.chars().count() as f32 - expected).abs() / expected)
}

/// 预期字数：沿文字方向的长度 / 线宽（按字面近似方形估计）。
fn expected_chars(crop: &image::RgbImage) -> f32 {
    let (width, height) = crop.dimensions();
    let length = width.max(height) as f32;
    let thickness = width.min(height).max(1) as f32;
    (length / thickness).max(1.0)
}

/// 是否标点（重复不计入退化信号）。
fn is_punctuation(character: char) -> bool {
    matches!(
        character,
        '.' | ','
            | '!'
            | '?'
            | '…'
            | '・'
            | '。'
            | '、'
            | '「'
            | '」'
            | '『'
            | '』'
            | ' '
            | '\u{3000}'
            | '\n'
            | '\r'
            | '\t'
    )
}

/// 重试预处理：按 Otsu 阈值把裁切二值化（暗于阈值置黑、其余置白），提高低对比 / 有噪声裁切的区分度。
///
/// 只用于可疑条的换预处理重跑（见 `recognize_region`），不改变主路径。
fn binarize_crop(crop: &image::RgbImage) -> image::RgbImage {
    let gray = image::imageops::grayscale(crop);
    let threshold = otsu_threshold(&gray);
    let mut binarized = image::RgbImage::new(gray.width(), gray.height());
    for (x, y, pixel) in gray.enumerate_pixels() {
        let value = if pixel[0] > threshold { 255 } else { 0 };
        binarized.put_pixel(x, y, image::Rgb([value, value, value]));
    }
    binarized
}

/// Otsu 阈值：按灰度直方图取类间方差最大的阈值（0..=255）。
fn otsu_threshold(gray: &image::GrayImage) -> u8 {
    let mut histogram = [0usize; 256];
    for pixel in gray.pixels() {
        histogram[pixel[0] as usize] += 1;
    }
    let total = (gray.width() * gray.height()) as f64;
    let sum: f64 = histogram
        .iter()
        .enumerate()
        .map(|(value, count)| value as f64 * *count as f64)
        .sum();
    let (mut best_threshold, mut best_variance) = (0u8, -1.0f64);
    let (mut weight_background, mut sum_background) = (0.0f64, 0.0f64);
    for (threshold, count) in histogram.iter().enumerate() {
        weight_background += *count as f64;
        if weight_background == 0.0 {
            continue;
        }
        let weight_foreground = total - weight_background;
        if weight_foreground == 0.0 {
            break;
        }
        sum_background += threshold as f64 * *count as f64;
        let mean_background = sum_background / weight_background;
        let mean_foreground = (sum - sum_background) / weight_foreground;
        let variance =
            weight_background * weight_foreground * (mean_background - mean_foreground).powi(2);
        if variance > best_variance {
            best_variance = variance;
            best_threshold = threshold as u8;
        }
    }
    best_threshold
}

/// 按多边形外接矩形从原图裁切区域：坐标钳到图片范围内并取整。
///
/// 多边形为空、或矩形退化为零面积（区域越界 / 无有效像素）时返回 `None`。
fn crop_region(image: &image::RgbImage, polygon: &[[f32; 2]]) -> Option<image::RgbImage> {
    if polygon.is_empty() {
        return None;
    }
    let (max_x, max_y) = (image.width() as f32, image.height() as f32);
    let (mut min_x, mut min_y) = (f32::INFINITY, f32::INFINITY);
    let (mut max_px, mut max_py) = (f32::NEG_INFINITY, f32::NEG_INFINITY);
    for point in polygon {
        min_x = min_x.min(point[0]);
        min_y = min_y.min(point[1]);
        max_px = max_px.max(point[0]);
        max_py = max_py.max(point[1]);
    }
    let x0 = min_x.clamp(0.0, max_x).floor() as u32;
    let y0 = min_y.clamp(0.0, max_y).floor() as u32;
    let x1 = max_px.clamp(0.0, max_x).ceil() as u32;
    let y1 = max_py.clamp(0.0, max_y).ceil() as u32;
    let width = x1.saturating_sub(x0);
    let height = y1.saturating_sub(y0);
    if width == 0 || height == 0 {
        return None;
    }
    Some(image::imageops::crop_imm(image, x0, y0, width, height).to_image())
}

/// 识别预处理：按文字方向摆正（竖排裁切转 90° 逆时针为横排）→ 等比缩放到高 48、宽度按自然比例
/// （自然宽度超过上限时压缩；宽行按更宽的上限）→ 归一化 `(v/255 - 0.5) / 0.5` → NCHW（BGR 通道序）。
///
/// 返回 NCHW 数据与输入宽度（张量形状需要）。摆正方向、通道序、归一化与宽度规则均沿用官方示例。
fn preprocess_region(crop: &image::RgbImage) -> (Vec<f32>, usize) {
    let oriented = if crop.height() > crop.width() {
        image::imageops::rotate270(crop)
    } else {
        crop.clone()
    };
    let (width, height) = oriented.dimensions();
    let natural =
        round_half_to_even(RECOGNITION_INPUT_HEIGHT as f64 * width as f64 / height.max(1) as f64)
            as usize;
    let cap = if natural > RECOGNITION_WIDE_LINE_THRESHOLD {
        RECOGNITION_WIDTH_CAP_WIDE
    } else {
        RECOGNITION_WIDTH_CAP
    };
    let target_width = natural.clamp(RECOGNITION_MIN_WIDTH, cap);
    let resized = resize_bilinear(&oriented, target_width, RECOGNITION_INPUT_HEIGHT);
    let plane = target_width * RECOGNITION_INPUT_HEIGHT;
    let mut data = vec![0f32; 3 * plane];
    for (index, pixel) in resized.iter().enumerate() {
        // BGR 通道序（官方示例按 OpenCV 读入的 BGR 送入模型）
        data[index] = (pixel[2] / 255.0 - 0.5) / 0.5;
        data[plane + index] = (pixel[1] / 255.0 - 0.5) / 0.5;
        data[2 * plane + index] = (pixel[0] / 255.0 - 0.5) / 0.5;
    }
    (data, target_width)
}

/// 识别单个区域裁切图：预处理 → 单次前向得逐位置类别 logits → CTC 贪心解码为文字。
///
/// 推理失败向上传播为不可用。
fn run_recognition(
    session: &mut Session,
    vocab: &[String],
    crop: &image::RgbImage,
) -> Result<String, RecognitionError> {
    let (pixels, width) = preprocess_region(crop);
    let tensor = Tensor::from_array((
        [1usize, 3, RECOGNITION_INPUT_HEIGHT, width],
        pixels.into_boxed_slice(),
    ))
    .map_err(ort_unavailable)?;
    let outputs = session
        .run(ort::inputs![RECOGNITION_INPUT_NAME => tensor])
        .map_err(ort_unavailable)?;
    let (shape, logits) = outputs[RECOGNITION_OUTPUT_NAME]
        .try_extract_tensor::<f32>()
        .map_err(ort_unavailable)?;
    ctc_greedy_decode(shape, logits, vocab)
}

/// CTC 贪心解码：逐步取 argmax 类别，合并相邻重复类别、丢弃 blank，再按字典映射为文字。
///
/// 形状为 `[1, 步数, 类别数]`；形状或数据不足 → 不可用；越界类别忽略。
fn ctc_greedy_decode(
    shape: &[i64],
    logits: &[f32],
    vocab: &[String],
) -> Result<String, RecognitionError> {
    if shape.len() < 3 || shape[1] < 1 || shape[2] < 1 {
        return Err(RecognitionError::Unavailable(
            "识别输出形状非法".to_string(),
        ));
    }
    let steps = shape[1] as usize;
    let classes = shape[2] as usize;
    if logits.len() < steps * classes {
        return Err(RecognitionError::Unavailable(
            "识别输出数据不足".to_string(),
        ));
    }
    let mut text = String::new();
    let mut previous: Option<usize> = None;
    for step in 0..steps {
        let row = &logits[step * classes..(step + 1) * classes];
        let index = row
            .iter()
            .enumerate()
            .max_by(|(_, a), (_, b)| a.partial_cmp(b).unwrap_or(std::cmp::Ordering::Equal))
            .map(|(index, _)| index)
            .ok_or_else(|| RecognitionError::Unavailable("识别输出无类别".to_string()))?;
        let repeated = previous == Some(index);
        previous = Some(index);
        if index != RECOGNITION_BLANK_INDEX && !repeated {
            if let Some(character) = vocab.get(index) {
                text.push_str(character);
            }
        }
    }
    Ok(text)
}

/// 从张量形状取末两维（宽、高）；形状不足返回 `(0, 0)`。
pub(super) fn last_two_dimensions(shape: &[i64]) -> (usize, usize) {
    if shape.len() < 2 {
        return (0, 0);
    }
    let height = shape[shape.len() - 2].max(0) as usize;
    let width = shape[shape.len() - 1].max(0) as usize;
    (width, height)
}

/// 文字框转为文字区域：坐标钳到图片范围内，取四角为近似多边形，带上段分组标记、版面类型与所属有界区域；
/// 原文先留空，由逐区域识别填充。
pub(super) fn box_to_region(
    text_box: TextBox,
    block: usize,
    kind: RegionKind,
    bounded: Option<usize>,
    width: u32,
    height: u32,
) -> TextRegion {
    let max_x = width as f32;
    let max_y = height as f32;
    let x0 = text_box.xmin.clamp(0.0, max_x);
    let y0 = text_box.ymin.clamp(0.0, max_y);
    let x1 = text_box.xmax.clamp(0.0, max_x);
    let y1 = text_box.ymax.clamp(0.0, max_y);
    TextRegion {
        polygon: vec![[x0, y0], [x1, y0], [x1, y1], [x0, y1]],
        text: String::new(),
        block,
        bounded,
        kind,
    }
}

#[cfg(test)]
mod degraded {
    use super::*;
    use crate::services::recognition::test_support::solid_image;

    /// 正常：空白与异常短长判为退化；正常文本、省略号与重复文字的读法不判退化。
    ///
    /// CTC 贪心无自回归生成、不会循环，重复文字的正确读法（如「鑑定鑑定鑑定鑑定ッ」）不应被误判。
    #[test]
    fn degraded_flags_blank_and_length_anomalies() {
        let crop = solid_image(40, 400, [255, 255, 255]);
        assert!(degraded("", &crop), "空白应判退化");
        assert!(degraded("   ", &crop), "空白应判退化");
        assert!(
            degraded("ああああああああああああああああああああああああ", &crop),
            "异常长应判退化"
        );
        assert!(degraded("短い", &crop), "异常短应判退化");
        assert!(!degraded("装備品勝手に着けて", &crop), "正常文本不判退化");
        assert!(!degraded("......", &crop), "纯标点（省略号）不按长度异常处理");
        assert!(
            !degraded("鑑定鑑定鑑定鑑定ッ", &crop),
            "重复文字的正确读法不判退化"
        );
        assert!(
            !degraded("前回に乗ってんじゃねええええっ", &crop),
            "拖音假名不判退化"
        );
    }
}

#[cfg(test)]
mod binarize_crop {
    use super::*;

    /// 正常：Otsu 阈值二值化把裁切按阈值分黑白（暗于阈值置黑、其余置白）。
    #[test]
    fn binarize_crop_applies_otsu_threshold() {
        // 左半暗（50）、右半亮（200）：Otsu 阈值应落在两者之间
        let mut crop = image::RgbImage::new(20, 10);
        for (x, _y, pixel) in crop.enumerate_pixels_mut() {
            let value = if x < 10 { 50 } else { 200 };
            *pixel = image::Rgb([value, value, value]);
        }
        let binarized = binarize_crop(&crop);
        assert_eq!(binarized.get_pixel(2, 5), &image::Rgb([0, 0, 0]), "暗部置黑");
        assert_eq!(
            binarized.get_pixel(15, 5),
            &image::Rgb([255, 255, 255]),
            "亮部置白"
        );
    }
}

#[cfg(test)]
mod better_text {
    use super::*;
    use crate::services::recognition::test_support::solid_image;

    /// 正常：空白主结果被非空重试结果替换；两者均非空时按与预期字数的偏离择取（同分保留主结果）。
    #[test]
    fn better_text_replaces_blank_and_prefers_closer_length() {
        let crop = solid_image(40, 200, [255, 255, 255]);
        assert_eq!(
            better_text("", "鑑定鑑定", &crop),
            "鑑定鑑定",
            "空白主结果应被非空重试结果替换"
        );
        assert_eq!(
            better_text("鑑定鑑定", "", &crop),
            "鑑定鑑定",
            "重试结果空白时保留主结果"
        );
        // 预期字数 5：主结果 2 字（偏离 0.6）劣于重试 5 字（偏离 0）
        assert_eq!(better_text("鑑定", "鑑定鑑定鑑", &crop), "鑑定鑑定鑑");
        // 同分（偏离相同）保留主结果
        assert_eq!(better_text("鑑定鑑定", "鑑定鑑定", &crop), "鑑定鑑定");
    }
}

#[cfg(test)]
mod crop_region {
    use super::*;
    use crate::services::recognition::test_support::solid_image;

    /// 正常：按多边形外接矩形裁切，坐标取整并钳到图片范围，保留区域内容。
    #[test]
    fn crop_region_extracts_bounding_box() {
        let mut img = solid_image(20, 10, [0, 0, 0]);
        img.put_pixel(3, 4, image::Rgb([255, 0, 0]));
        let polygon = [[2.4, 3.2], [6.0, 3.2], [6.0, 7.9], [2.4, 7.9]];
        let crop = crop_region(&img, &polygon).expect("应裁切出区域");
        assert_eq!(crop.dimensions(), (4, 5), "外接矩形取整后为 4×5");
        assert_eq!(
            crop.get_pixel(1, 1),
            &image::Rgb([255, 0, 0]),
            "区域内容应保留"
        );
    }

    /// 异常（边界）：空多边形、或外接矩形完全越界退化为零面积时裁切不出区域。
    #[test]
    fn crop_region_returns_none_for_empty_or_out_of_bounds() {
        let img = solid_image(10, 10, [0, 0, 0]);
        assert!(crop_region(&img, &[]).is_none(), "空多边形应裁切不出");
        assert!(
            crop_region(&img, &[[20.0, 20.0], [30.0, 30.0]]).is_none(),
            "完全越界的区域应裁切不出"
        );
    }
}

#[cfg(test)]
mod preprocess_region {
    use super::*;
    use crate::services::recognition::test_support::solid_image;

    /// 正常：区域预处理把裁切缩放到高 48、宽度按自然比例（上限内），归一化为 NCHW（BGR 通道序）。
    #[test]
    fn preprocess_region_scales_to_height_48_with_natural_width() {
        // 横排 20×10 → 自然宽度 round(48×20/10) = 96 ≤ 上限 → 输入 96×48
        let crop = solid_image(20, 10, [200, 100, 50]);
        let (data, width) = preprocess_region(&crop);
        assert_eq!(width, 96);
        let plane = 96 * RECOGNITION_INPUT_HEIGHT;
        assert_eq!(data.len(), 3 * plane);
        assert!(
            data.iter().all(|&v| (-1.0..=1.0).contains(&v)),
            "归一化像素应落在 -1..1"
        );
        // 通道序 BGR：首通道为像素的蓝色分量（50）
        let blue = (50.0 / 255.0 - 0.5) / 0.5;
        assert!((data[0] - blue).abs() < 1e-6, "首通道应为蓝（BGR 通道序）");
    }

    /// 正常（边界）：竖排裁切先转 90° 逆时针为横排再缩放（自然宽度按旋转后的宽高比）。
    #[test]
    fn preprocess_region_rotates_vertical_crop() {
        let crop = solid_image(10, 20, [10, 20, 30]);
        let (_, width) = preprocess_region(&crop);
        assert_eq!(width, 96, "竖排裁切应先转横排再按自然宽度缩放");
    }

    /// 正常（边界）：自然宽度超过上限时压缩到上限；宽行（自然宽度超过阈值）按更宽的上限。
    #[test]
    fn preprocess_region_caps_width() {
        // 400×10 → 自然宽度 1920（≤ 2000 阈值）→ 压缩到 640
        let long = solid_image(400, 10, [0, 0, 0]);
        assert_eq!(preprocess_region(&long).1, RECOGNITION_WIDTH_CAP);
        // 4000×10 → 自然宽度 19200 > 2000 → 宽行上限 2400
        let wide = solid_image(4000, 10, [0, 0, 0]);
        assert_eq!(preprocess_region(&wide).1, RECOGNITION_WIDTH_CAP_WIDE);
    }
}

#[cfg(test)]
mod ctc_greedy_decode {
    use super::*;

    /// 正常：CTC 贪心解码——逐步取 argmax、合并相邻重复类别、丢弃 blank。
    #[test]
    fn ctc_greedy_decode_merges_repeats_and_skips_blank() {
        // 字典：0=blank、1=あ、2=い；逐步 argmax 序列 1,1,0,2,2,1,0 → 「あいあ」
        let vocab: Vec<String> = ["blank", "あ", "い"]
            .iter()
            .map(|s| s.to_string())
            .collect();
        let logits: Vec<f32> = [
            [0.0, 0.9, 0.1], // → 1（あ）
            [0.0, 0.9, 0.1], // → 1（相邻重复，合并）
            [0.9, 0.1, 0.0], // → 0（blank，丢弃）
            [0.0, 0.1, 0.9], // → 2（い）
            [0.0, 0.1, 0.9], // → 2（合并）
            [0.0, 0.9, 0.1], // → 1（与上一步不同，保留）
            [0.9, 0.0, 0.0], // → 0（丢弃）
        ]
        .iter()
        .flatten()
        .copied()
        .collect();
        assert_eq!(
            ctc_greedy_decode(&[1, 7, 3], &logits, &vocab).unwrap(),
            "あいあ"
        );
    }

    /// 异常：CTC 解码输出形状非法或数据不足 → 不可用；越界类别忽略。
    #[test]
    fn ctc_greedy_decode_errors_and_ignores_out_of_range() {
        let vocab: Vec<String> = ["blank", "あ"].iter().map(|s| s.to_string()).collect();
        assert!(matches!(
            ctc_greedy_decode(&[1, 2], &[0.0, 0.0], &vocab),
            Err(RecognitionError::Unavailable(_))
        ));
        assert!(matches!(
            ctc_greedy_decode(&[1, 2, 2], &[0.0, 0.0], &vocab),
            Err(RecognitionError::Unavailable(_))
        ));
        // 类别 2 超出字典长度（2）→ 忽略，输出为空
        assert_eq!(
            ctc_greedy_decode(&[1, 1, 3], &[0.0, 0.0, 0.9], &vocab).unwrap(),
            ""
        );
    }
}
