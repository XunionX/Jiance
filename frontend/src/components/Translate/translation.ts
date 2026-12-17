/**
 * Copyright 2026 Arayuz
 * SPDX-License-Identifier: AGPL-3.0-only
 */

/**
 * 翻译功能点：把一批原文按目标语言翻译为逐项对应的译文。
 *
 * 能力：
 * - 实现选择：按设置里的翻译实现取值分派，未识别取值按内置实现
 * - 空批次短路：空批次直接返回空数组，不调用实现
 * - 内置实现：提交原文批次与目标语言，返回等长同序的译文
 *
 * 契约：
 * - 入参只有原文批次、目标语言与中止信号；不接收源语言，不含页 / 卷身份
 * - 返回与原文等长且同序的译文；非空原文的译文不为空
 * - 中止以 `AbortError` 拒绝，失败以原错误拒绝；不保存结果
 */
import { api } from '@/api/client';
import type { Language } from './language';
import { PROVIDER_BUILTIN, translateSettings } from './settings';

/** 翻译实现函数形状。 */
type TranslationImplementation = (
  texts: string[],
  targetLang: Language,
  signal?: AbortSignal,
) => Promise<string[]>;

/** 内置实现：提交原文批次与目标语言。 */
async function translateBuiltin(
  texts: string[],
  targetLang: Language,
  signal?: AbortSignal,
): Promise<string[]> {
  return api.translation.translate(texts, targetLang, signal);
}

/** 翻译实现选择表：表外取值（含设置值越界）按内置实现。 */
const implementations: Record<string, TranslationImplementation> = {
  [PROVIDER_BUILTIN]: translateBuiltin,
};

/**
 * 翻译一批原文：返回与原文等长且同序的译文。
 *
 * 空批次直接返回空数组，不调用实现。按设置里的翻译实现取值分派，当前唯一实现为内置。
 * `signal` 放弃时以 `AbortError` 拒绝；引擎不可用或超时时以原错误拒绝。
 */
export async function translate(
  texts: string[],
  targetLang: Language,
  signal?: AbortSignal,
): Promise<string[]> {
  if (texts.length === 0) return [];
  const implementation =
    implementations[translateSettings.get('translation_provider')] ?? translateBuiltin;
  return implementation(texts, targetLang, signal);
}
