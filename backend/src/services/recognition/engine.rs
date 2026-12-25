// Copyright 2026 Arayuz
// SPDX-License-Identifier: AGPL-3.0-only

//! 识别功能点的内置识别引擎：模型路径解析、推理会话懒加载与识别管线编排。
//!
//! 能力：
//! - 内置识别引擎（检测 + 交叉验证 + 文字识别两段管线编排）
//! - 模型就绪检查与推理会话懒加载（固定路径、进程内缓存）
//! - 识别字典加载

use std::path::Path;
use std::sync::{Arc, Mutex};

use async_trait::async_trait;
use ort::session::Session;

use crate::error::RecognitionError;
use crate::models::recognition::PageRecognition;
use crate::services::model_manager::ModelService;
use crate::util::model_usage::{
    ExecutionProvider, InferenceRuntime, ModelUsage, ModelUsageError,
};

use super::bounded::{analyze_bounded_areas, bounded_area_of};
use super::detect::{preprocess, run_detection, DetectionInput};
use super::geometry::{box_thickness, is_vertical};
use super::merge::{absorb_furigana, block_marks, orientation_median_thickness};
use super::ocr::{box_to_region, recognize_regions};
use super::service::OcrEngine;
use super::units::{
    assemble_units, drop_misc_regions, expand_unit_polygons, kind_for, page_language, RegionKind,
    TextRegion,
};

/// 推理并发上限默认值（任务数）。
pub(super) const DEFAULT_MAX_CONCURRENCY: usize = 2;
/// 单次推理超时默认值（秒）。
pub(super) const DEFAULT_TIMEOUT_SECS: u64 = 30;

/// 主检测模型的模型名（内置清单中的标识）。
const DETECTION_MODEL_NAME: &str = "pp-ocrv6-manga-det";
/// 交叉验证模型的模型名（内置清单中的标识）。
const VALIDATION_MODEL_NAME: &str = "comic-text-detector";
/// 文字识别模型的模型名（内置清单中的标识）。
const RECOGNITION_MODEL_NAME: &str = "pp-ocrv6-manga-rec";
/// 模型权重文件名（检测 / 交叉验证 / 识别模型均以此名存于各自模型子目录）。
const MODEL_WEIGHTS_FILE: &str = "model.onnx";
/// 识别字典文件名（相对识别模型子目录；逐行对应类别字符）。
const RECOGNITION_DICT_FILE: &str = "dict.txt";

/// 内置识别引擎：文字检测 + 逐区域文字识别的两段管线。
///
/// 文字检测接入 `pp-ocrv6-manga` 检测模型（ONNX，DB 概率图）检出文字框，经 `comic-text-detector`
/// （ONNX，作为交叉验证信号）过滤非文字误检框；逐区域文字识别接入 `pp-ocrv6-manga-rec`
/// （ONNX，CTC）：对每个区域裁切、单次前向得逐位置类别 logits、CTC 贪心解码为原文。各模型均从
/// 固定路径懒加载。
#[derive(Clone)]
pub(super) struct BuiltinOcrEngine {
    runtime: Arc<InferenceRuntime>,
    /// 模型管理服务；未装配时为 `None`（引擎不可用）。
    models: Option<ModelService>,
    /// 懒加载的推理会话缓存（进程内存，重启即失效）。
    sessions: Arc<Mutex<Option<LoadedSessions>>>,
}

/// 已加载的推理会话：主检测会话、交叉验证会话与识别会话。
pub(super) struct LoadedSessions {
    detection: Session,
    validation: Session,
    recognition: Session,
    /// 字典：下标即类别（首类为 CTC blank，末类为空格，与官方示例一致）。
    vocab: Vec<String>,
}

impl BuiltinOcrEngine {
    /// 装配内置识别引擎：`models` 为模型管理服务，检测 / 交叉验证 / 识别模型按模型名经它解析固定
    /// 子目录；传入 `None` 表示未装配，`recognize` 一律返回不可用（对应降级）。
    pub(super) fn new(runtime: Arc<InferenceRuntime>, models: Option<ModelService>) -> Self {
        Self {
            runtime,
            models,
            sessions: Arc::new(Mutex::new(None)),
        }
    }
}

impl ModelUsage for BuiltinOcrEngine {
    type Loaded = LoadedSessions;

    fn models(&self) -> Option<&ModelService> {
        self.models.as_ref()
    }

    fn runtime(&self) -> &Arc<InferenceRuntime> {
        &self.runtime
    }

    fn cache(&self) -> &Arc<Mutex<Option<Self::Loaded>>> {
        &self.sessions
    }

    fn load(&self, provider: &Arc<dyn ExecutionProvider>) -> Result<Self::Loaded, ModelUsageError> {
        let detection_dir = self.model_dir(DETECTION_MODEL_NAME, "识别检测模型")?;
        let validation_dir = self.model_dir(VALIDATION_MODEL_NAME, "识别交叉验证模型")?;
        let recognition_dir = self.model_dir(RECOGNITION_MODEL_NAME, "识别文字识别模型")?;
        let detection_weights = detection_dir.join(MODEL_WEIGHTS_FILE);
        let validation_weights = validation_dir.join(MODEL_WEIGHTS_FILE);
        let recognition_weights = recognition_dir.join(MODEL_WEIGHTS_FILE);
        let recognition_dict = recognition_dir.join(RECOGNITION_DICT_FILE);
        self.ensure_ready("识别检测模型", &[&detection_weights])?;
        self.ensure_ready("识别交叉验证模型", &[&validation_weights])?;
        self.ensure_ready(
            "识别文字识别模型",
            &[&recognition_weights, &recognition_dict],
        )?;

        // 构建推理会话：注册执行提供器、从固定路径加载主检测、交叉验证与识别模型及字典；
        // 执行提供器注册失败时由 ONNX Runtime 自动回落到 CPU 兜底。
        let detection = self.load_session(provider, &detection_weights)?;
        let validation = self.load_session(provider, &validation_weights)?;
        let recognition = self.load_session(provider, &recognition_weights)?;
        let vocab = load_dict(&recognition_dict)?;
        Ok(LoadedSessions {
            detection,
            validation,
            recognition,
            vocab,
        })
    }
}

#[async_trait]
impl OcrEngine for BuiltinOcrEngine {
    async fn recognize(&self, image: &[u8]) -> Result<PageRecognition, RecognitionError> {
        // 无可用执行提供器 → 运行时不可用，归入识别错误
        let provider = self
            .select_provider()
            .map_err(|e| RecognitionError::Unavailable(e.to_string()))?;

        // 预处理（解码 / 缩放 / 归一化）与推理、模型加载均在阻塞线程池执行
        let engine = self.clone();
        let image = image.to_vec();
        let outcome = tokio::task::spawn_blocking(move || -> Result<PageRecognition, RecognitionError> {
            let input = preprocess(&image)?;
            engine
                .with_loaded(&provider, "识别会话", |loaded| {
                    let DetectionInput {
                        data,
                        input_width,
                        input_height,
                        image,
                    } = input;
                    // 检出 → 注音并入 → 段分组 → 版面类型判定（有界亮区 + 大字过滤）→ 逐区域识别（含退化保护）
                    // → 组织成单元 → 整页语言标记
                    let boxes = run_detection(
                        &mut loaded.detection,
                        &mut loaded.validation,
                        data,
                        input_width,
                        input_height,
                        &image,
                    )?;
                    let boxes = absorb_furigana(boxes);
                    let marks = block_marks(&boxes);
                    let areas = analyze_bounded_areas(&image);
                    let vertical_median = orientation_median_thickness(&boxes, true);
                    let horizontal_median = orientation_median_thickness(&boxes, false);
                    let (width, height) = image.dimensions();
                    let regions: Vec<TextRegion> = boxes
                        .into_iter()
                        .zip(marks)
                        .map(|(text_box, block)| {
                            let bounded = bounded_area_of(&areas, &text_box);
                            let median = if is_vertical(&text_box) {
                                vertical_median
                            } else {
                                horizontal_median
                            };
                            let kind = kind_for(
                                bounded,
                                bounded.is_some_and(|area| areas.is_round(area)),
                                box_thickness(&text_box),
                                median,
                            );
                            box_to_region(text_box, block, kind, bounded, width, height)
                        })
                        .filter(|region| region.kind != RegionKind::Decoration)
                        .collect();
                    let regions = recognize_regions(
                        &mut loaded.recognition,
                        &loaded.vocab,
                        &image,
                        regions,
                    )?;
                    // 文本层面的版面过滤：无界拟声 / 装饰短片与无界纯符号杂项不成单元
                    let regions = drop_misc_regions(regions);
                    let language = page_language(&regions);
                    let mut units = assemble_units(regions);
                    expand_unit_polygons(&mut units);
                    Ok::<_, RecognitionError>(PageRecognition { language, units })
                })
                .map_err(|e| RecognitionError::Unavailable(e.to_string()))?
        })
        .await
        .map_err(|e| RecognitionError::Unavailable(format!("识别任务执行失败：{e}")))??;
        Ok(outcome)
    }
}

/// 读取识别字典：逐行即类别字符，两端补 CTC blank 与空格（与官方示例一致）；读取失败 → 加载失败。
fn load_dict(path: &Path) -> Result<Vec<String>, ModelUsageError> {
    let content = std::fs::read_to_string(path).map_err(|e| {
        ModelUsageError::LoadFailed(format!("识别字典读取失败 {}：{e}", path.display()))
    })?;
    let mut vocab = Vec::with_capacity(content.lines().count() + 2);
    vocab.push("blank".to_string());
    vocab.extend(content.lines().map(|line| line.to_string()));
    vocab.push(" ".to_string());
    Ok(vocab)
}
