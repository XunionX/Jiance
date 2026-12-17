/**
 * Copyright 2026 Arayuz
 * SPDX-License-Identifier: AGPL-3.0-only
 */

/**
 * 译文图层的层契约：固定标识、叠放顺序与层 status 的类型。
 *
 * 能力：
 * - 图层标识与叠放顺序
 * - 层 status 类型：识别结果、译文与呈现参数
 *
 * 契约：
 * - 每张图只有一个译文图层，标识在同图内唯一
 * - status 只放结果与呈现参数：参数比较只看它，生成实现不入 status、不参与比较
 * - `source_units` 顺序即阅读顺序，`translations` 与它同序；识别结果更新时 `translations` 清空
 * - 坐标 = 原图像素：单元坐标与原图像素一一对应，随图片整体缩放
 * - status 原样存入图层，图片不解释其内容
 */
import type { Language } from './language';
import type { Unit } from './recognition';

/** 译文图层的固定标识。 */
export const TRANSLATION_LAYER_ID = 'translation';

/** 译文图层的叠放顺序（小在下）。 */
export const TRANSLATION_LAYER_Z = 10;

/** 译文图层的阶段。 */
export type TranslationPhase = 'RECOGNIZED' | 'READY' | 'FAILED';

/** 层 status：识别结果、译文与呈现参数。 */
export type TranslationStatus = {
  /** 这批译文的目标语言 */
  lang: Language;
  /** 识别区域叠加（呈现参数） */
  show_coverage: boolean;
  /** 识别结果（与目标语言无关） */
  source_units: Unit[];
  /** 译文，与 source_units 同序 */
  translations: string[];
  /** 阶段 */
  phase: TranslationPhase;
  /** 失败原因；无时省略 */
  message?: string;
};
