/**
 * Copyright 2026 Arayuz
 * SPDX-License-Identifier: AGPL-3.0-only
 */

/**
 * 前端共享的本地展示口径常量。
 *
 * 能力：
 * - 标签类型的「取值 → 样式类名键名」映射
 * - 手动标签类型取值（权限判定用）
 * - localStorage 键名
 *
 * 契约：
 * - 取值清单（标签类型 / 卷类型 / 扫描模式）与显示名一律取自后端固定可选项接口
 *   （`api.options.*` → `stores/labelTypes.ts` / `stores/volumeKinds.ts` / `stores/scanModes.ts`），
 *   本文件不再持有取值清单或显示名
 * - 设置项的选项与显示名归设置注册表（纯前端设置见 `stores/frontendSettings.ts`；
 *   后端设置由后端设置声明经 `GET /settings/schema` 提供），本文件不再持有设置选项
 * - 样式类名是各组件 CSS Modules 中的键名（组件经自身 `styles` 模块解析），故此处只存键名
 */

/**
 * 标签类型取值 → 样式类名键名。
 *
 * 仅保留展示用映射；取值集合与显示名由后端固定可选项接口提供。
 */
const LABEL_TYPE_CLASSNAMES: Record<string, string> = {
  path: 'typePath',
  bracket: 'typeBracket',
  manual: 'typeManual',
};

/** 标签类型的样式类名键名（组件经自身 CSS Modules 解析）；未登记的取值返回空串。 */
export function labelTypeClassName(type: string): string {
  return LABEL_TYPE_CLASSNAMES[type] ?? '';
}

/**
 * 手动创建的标签类型取值。
 *
 * 权限判定用（仅该类型可改名 / 删除）；取值清单本身取自后端固定可选项接口。
 */
export const LABEL_MANUAL = 'manual';

/** localStorage 键名（前端本地持久化数据的唯一来源）。 */
export const STORAGE_KEYS = {
  progress: 'jiance-progress',
  settings: 'jiance-settings',
  library: 'jiance-library',
  monitor: 'jiance-monitor',
  onboarded: 'jiance-onboarded',
} as const;
