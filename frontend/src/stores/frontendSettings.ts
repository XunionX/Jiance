/**
 * Copyright 2026 Arayuz
 * SPDX-License-Identifier: AGPL-3.0-only
 */

/**
 * 纯前端设置模块注册入口（不传后端，仅前端本地持有）。
 *
 * 能力：
 * - FrontendSettingDef / FrontendSettingModule 类型定义
 * - 纯前端设置的取值枚举（ZoomMode / NavigatorSide / GallerySortKey / TranslateProvider）与显示名映射
 * - frontendModules 注册表，由 settings store 的 mergeSchemas 并入最终 schema
 *   （同 module extend fields）
 * - 纯前端设置的字段声明（含可选项、显示名与缺省值）
 *
 * 契约：
 * - 完整设置键为「模块名.字段名」字面量（如 `reader.zoom_mode`）
 * - 设置项的取值清单与显示名归本设置注册表（前端不再经共享常量文件散落声明）；
 *   同一取值集合若被设置之外的代码（如显示模式声明）复用，从本模块导出引用
 * - 注册的设置值经 sanitizeValues 清洗后使用
 */
interface FrontendSettingDef {
  key: string;
  label: string;
  fieldType: 'select' | 'number' | 'text' | 'checkbox';
  defaultValue: string;
  visible: boolean;
  min?: number;
  max?: number;
  options?: readonly { value: string; label: string }[];
}

interface FrontendSettingModule {
  module: string;
  title: string;
  order: number;
  fields: FrontendSettingDef[];
}

/** 阅读器缩放模式。 */
export enum ZoomMode {
  FitWindow = 'fit_window',
  FitWidth = 'fit_width',
  FitHeight = 'fit_height',
  Original = 'original',
}

/** 卷导航浮窗侧边。 */
export enum NavigatorSide {
  Left = 'left',
  Right = 'right',
  Top = 'top',
  Bottom = 'bottom',
}

/** 画廊排序键。 */
export enum GallerySortKey {
  Mtime = 'mtime',
  Title = 'title',
  Path = 'path',
}

/** 识别 / 翻译 provider 取值（v1 仅内置实现：调用后端端点）。 */
export enum TranslateProvider {
  Builtin = 'builtin',
}

/** 缩放模式 → 显示名。 */
export const ZOOM_MODE_LABELS: Record<ZoomMode, string> = {
  fit_window: '适应窗口',
  fit_width: '适应宽度',
  fit_height: '适应高度',
  original: '原始大小',
};

/** 导航侧边 → 显示名。 */
export const NAVIGATOR_SIDE_LABELS: Record<NavigatorSide, string> = {
  left: '左侧',
  right: '右侧',
  top: '顶部',
  bottom: '底部',
};

/** 画廊排序键 → 显示名。 */
export const GALLERY_SORT_LABELS: Record<GallerySortKey, string> = {
  mtime: '修改时间',
  title: '标题',
  path: '路径',
};

/** provider → 显示名。 */
const TRANSLATE_PROVIDER_LABELS: Record<TranslateProvider, string> = {
  builtin: '内置',
};

/** 由取值清单与显示名映射生成设置项数组（保持清单次序）。 */
function toOptions<T extends string>(
  values: readonly T[],
  labels: Record<T, string>,
): { value: T; label: string }[] {
  return values.map((value) => ({ value, label: labels[value] }));
}

export const frontendModules: FrontendSettingModule[] = [
  {
    module: 'translate',
    title: '自动翻译',
    order: 40,
    fields: [
      {
        key: 'enabled',
        label: '启用自动翻译',
        fieldType: 'checkbox',
        defaultValue: '0',
        visible: false,
      },
      {
        key: 'target_lang',
        label: '目标语言',
        fieldType: 'text',
        defaultValue: 'zh',
        visible: true,
      },
      {
        key: 'recognition_provider',
        label: '识别 provider',
        fieldType: 'select',
        defaultValue: TranslateProvider.Builtin,
        visible: false,
        options: toOptions([TranslateProvider.Builtin], TRANSLATE_PROVIDER_LABELS),
      },
      {
        key: 'translation_provider',
        label: '翻译 provider',
        fieldType: 'select',
        defaultValue: TranslateProvider.Builtin,
        visible: false,
        options: toOptions([TranslateProvider.Builtin], TRANSLATE_PROVIDER_LABELS),
      },
      {
        key: 'show_coverage',
        label: '显示识别覆盖范围',
        fieldType: 'checkbox',
        defaultValue: '0',
        visible: true,
      },
    ],
  },
];
