/**
 * Copyright 2026 Arayuz
 * SPDX-License-Identifier: AGPL-3.0-only
 */

/**
 * 自动翻译的配置字段声明。
 *
 * 能力：
 * - 字段声明：目标语言、识别区域叠加、识别实现与翻译实现
 * - 绑定句柄 `translateSettings`：本模块字段值的读写入口
 * - 参数变化驱动：字段值实际变化时请求一次同步
 *
 * 契约：
 * - 字段值经设置系统统一清洗后使用；越界或非法取值回落默认值
 * - 有效语言取值由语言表（`./language.ts`）给出，`target_lang` 只取其中的可翻译取值（不含未能判定）
 * - 实现取值只接受已声明选项；当前选项集合只有内置实现，外部服务与端点配置预留、尚未实现
 * - 只有字段值实际变化才请求同步；同值写入不动作
 */
import { declareSettingsModule } from '@/stores/settings';
import { getReaderService } from '@/lib/readerService';
import { LANGUAGE_LABELS, TRANSLATABLE_LANGUAGES } from './language';

/** 内置实现标识：识别实现与翻译实现选择的当前唯一取值。 */
export const PROVIDER_BUILTIN = 'builtin';

/** 实现选项清单（识别与翻译共用）。 */
const PROVIDER_OPTIONS = [{ value: PROVIDER_BUILTIN, label: '内置' }];

/** 目标语言选项：取语言表的可翻译取值，排除未能判定。 */
const LANGUAGE_OPTIONS = TRANSLATABLE_LANGUAGES.map((value) => ({
  value,
  label: LANGUAGE_LABELS[value],
}));

export const translateSettings = declareSettingsModule({
  module: 'translate',
  title: '自动翻译',
  order: 40,
  fields: [
    {
      key: 'target_lang',
      label: '目标语言',
      type: 'select',
      default: 'zh',
      storage: 'local',
      visible: true,
      options: LANGUAGE_OPTIONS,
    },
    {
      key: 'show_coverage',
      label: '识别区域叠加',
      type: 'checkbox',
      default: '0',
      storage: 'local',
      visible: true,
    },
    {
      key: 'recognition_provider',
      label: '识别实现',
      type: 'select',
      default: PROVIDER_BUILTIN,
      storage: 'local',
      visible: false,
      options: PROVIDER_OPTIONS,
    },
    {
      key: 'translation_provider',
      label: '翻译实现',
      type: 'select',
      default: PROVIDER_BUILTIN,
      storage: 'local',
      visible: false,
      options: PROVIDER_OPTIONS,
    },
  ],
  // 字段实际变化时请求一次同步：重跑同步后由译文图层按层 status 与新参数的差分流处置；
  // 阅读器不在场时（取不到阅读器服务）静默跳过
  update() {
    try {
      getReaderService().reconcile();
    } catch {
      // 阅读器不在场：无同步目标
    }
  },
});
