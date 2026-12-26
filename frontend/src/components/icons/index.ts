/**
 * Copyright 2026 Arayuz
 * SPDX-License-Identifier: AGPL-3.0-only
 */

/**
 * 全局复用的内联 SVG 图标组件集合。
 *
 * 能力：
 * - 具名图标组件导出（导航、状态提示、操作按钮、播放控件、侧栏入口等）
 * - 扩展点：新增图标 = 新建图标组件文件 + 在本入口具名导出
 *
 * 契约：
 * - 规格属性由各组件固定：viewBox、aria-hidden、focusable、描边 / 填充规格
 * - 颜色由组件自带默认色（`color` prop 默认值；随上下文变色的图标为 `currentColor`），
 *   需要替换颜色时由调用方传 `color` 覆盖；尺寸由调用方经 className / CSS 决定，组件不内置尺寸
 * - 图标为装饰性图形（aria-hidden、不参与键盘焦点），语义标签由调用方提供
 */
export { ArrowLeftIcon } from './ArrowLeftIcon';
export { ChevronLeftIcon } from './ChevronLeftIcon';
export { ChevronRightIcon } from './ChevronRightIcon';
export { ClearIcon } from './ClearIcon';
export { CloseIcon } from './CloseIcon';
export { DetailIcon } from './DetailIcon';
export { DownloadIcon } from './DownloadIcon';
export { FailedVolumesIcon } from './FailedVolumesIcon';
export { HelpCircleIcon } from './HelpCircleIcon';
export { InfoIcon } from './InfoIcon';
export { LightningIcon } from './LightningIcon';
export { MonitorIcon } from './MonitorIcon';
export { PlayFilledIcon } from './PlayFilledIcon';
export { PlayIcon } from './PlayIcon';
export { PlusIcon } from './PlusIcon';
export { ReadingProgressIcon } from './ReadingProgressIcon';
export { RefreshIcon } from './RefreshIcon';
export { ResetIcon } from './ResetIcon';
export { ScanIcon } from './ScanIcon';
export { SettingsIcon } from './SettingsIcon';
export { TagIcon } from './TagIcon';
export { TaskIcon } from './TaskIcon';
export { ThumbnailIcon } from './ThumbnailIcon';
export { ToolbarIcon } from './ToolbarIcon';
export { TranslateIcon } from './TranslateIcon';
export type { IconProps } from './types';
