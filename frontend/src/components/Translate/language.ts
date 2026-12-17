/**
 * Copyright 2026 Arayuz
 * SPDX-License-Identifier: AGPL-3.0-only
 */

/**
 * 语言取值表：识别结果的整页语言标记与目标语言共用的唯一来源。
 *
 * 能力：
 * - 语言取值 `Language` 与各取值的显示名
 * - 可翻译取值清单（排除未能判定），供设置页生成选项
 * - 接口返回的语言字符串收敛到本表：集合外按未能判定
 *
 * 边界：
 * - 某种语言是否可用由所接入实现的能力决定，不在本表中表达
 */

/** 语言取值：识别结果的整页语言标记与目标语言共用；`unknown` 只出现在识别结果（未能判定），不作为目标语言。 */
export type Language = 'ja' | 'zh' | 'latin' | 'unknown';

/** 语言取值全集：接口返回的语言字符串按此收敛，集合外按未能判定。 */
const LANGUAGES: readonly Language[] = ['ja', 'zh', 'latin', 'unknown'];

/** 语言取值 → 显示名。 */
export const LANGUAGE_LABELS: Record<Language, string> = {
  ja: '日文',
  zh: '中文',
  latin: '拉丁字母',
  unknown: '未能判定',
};

/** 可翻译取值清单：排除未能判定，供设置页生成选项。 */
export const TRANSLATABLE_LANGUAGES: readonly Language[] = ['ja', 'zh', 'latin'];

/** 把接口返回的语言字符串收敛到语言表：集合外按未能判定。 */
export function toLanguage(language: string): Language {
  return LANGUAGES.find((known) => known === language) ?? 'unknown';
}
