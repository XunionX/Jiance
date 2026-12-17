/**
 * Copyright 2026 Arayuz
 * SPDX-License-Identifier: AGPL-3.0-only
 */

/**
 * 识别功能点：把一张图片的内容识别为按版面组织好的文字单元与整页语言标记。
 *
 * 能力：
 * - 单元类型：覆盖形状组、文字方向与整句原文（`Unit` / `Polygon` / `Point` / `Direction`）
 *   与整页语言标记（`Language`）
 * - 实现选择：按设置里的识别实现取值分派，未识别取值按内置实现
 * - 内置实现：页图前置压缩后提交识别接口，映射为识别结果
 *
 * 契约：
 * - 入参只有图片内容与中止信号，不含页 / 卷身份
 * - 单元顺序即阅读顺序，调用方不再重排；页面上没有文字时单元列表为空
 * - 坐标与提交图片的像素对齐；同一张图重复提交得到同一口径的结果
 * - 中止以 `AbortError` 拒绝，失败以原错误拒绝；不保存结果
 */
import { api } from '@/api/client';
import type { PageRecognition, TextUnit } from '@/api/types';
import { compressImageForRecognition } from '@/lib/imageCompress';
import { toLanguage, type Language } from './language';
import { PROVIDER_BUILTIN, translateSettings } from './settings';

/** 一个单元的覆盖形状：一串按顺序排列的顶点，单位为提交图片的像素。 */
export interface Polygon {
  /** 顶点序列 */
  points: Point[];
}

/** 覆盖形状的一个顶点，单位为提交图片的像素。 */
export interface Point {
  /** 横坐标，单位为提交图片的像素 */
  x: number;
  /** 纵坐标，单位为提交图片的像素 */
  y: number;
}

/** 文字方向。 */
export type Direction = 'vertical' | 'horizontal';

/** 一个识别单元：覆盖形状组、文字方向与整句原文。 */
export interface Unit {
  /** 覆盖形状组：组内形状按阅读顺序排列，单位为提交图片的像素 */
  polygons: Polygon[];
  /** 文字方向 */
  direction: Direction;
  /** 整句原文；同一气泡或同一文字块内的行列已按阅读顺序拼成一句 */
  text: string;
}

/** 识别结果：单元列表与整页语言标记。 */
export interface RecognitionResult {
  /** 单元列表，顺序即阅读顺序 */
  units: Unit[];
  /** 整页语言标记 */
  language: Language;
}

/** 识别实现函数形状。 */
type RecognitionImplementation = (image: Uint8Array, signal?: AbortSignal) => Promise<RecognitionResult>;

/** 接口返回的单元转为识别单元。 */
function toUnit(unit: TextUnit): Unit {
  return {
    polygons: unit.polygons.map((points) => ({ points: points.map(([x, y]) => ({ x, y })) })),
    direction: unit.direction,
    text: unit.text,
  };
}

/** 接口返回转为识别结果。 */
function toRecognitionResult(page: PageRecognition): RecognitionResult {
  return {
    units: page.units.map(toUnit),
    language: toLanguage(page.language),
  };
}

/** 内置实现：页图前置压缩后提交识别接口。 */
async function recognizeBuiltin(image: Uint8Array, signal?: AbortSignal): Promise<RecognitionResult> {
  const bytes = await compressImageForRecognition(image);
  return toRecognitionResult(await api.recognition.recognize(bytes, signal));
}

/** 识别实现选择表：表外取值（含设置值越界）按内置实现。 */
const implementations: Record<string, RecognitionImplementation> = {
  [PROVIDER_BUILTIN]: recognizeBuiltin,
};

/**
 * 识别一张图片：返回单元列表与整页语言标记。
 *
 * 按设置里的识别实现取值分派，当前唯一实现为内置（前置压缩后提交识别接口）。`signal`
 * 放弃时以 `AbortError` 拒绝；图片非法或引擎不可用时以原错误拒绝。
 */
export async function recognize(image: Uint8Array, signal?: AbortSignal): Promise<RecognitionResult> {
  const implementation =
    implementations[translateSettings.get('recognition_provider')] ?? recognizeBuiltin;
  return implementation(image, signal);
}
