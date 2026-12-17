/**
 * Copyright 2026 Arayuz
 * SPDX-License-Identifier: AGPL-3.0-only
 */

/**
 * 画廊显示模式接口：注册表项与模式组件的对外契约。
 *
 * 能力：
 * - 注册声明：标识、标签、组件、禁用声明与模式自定义设置字段
 * - 容量查询：本模式一屏可显示的卷数
 * - 数据交付：把当前页要绘制的卷列表交给本模式
 * - 模式输入：当前选中卷、选中与打开两个交互回调
 *
 * 契约：
 * - 卷列表不经组件 props 下发：由 `drawPage()` 交给模式，模式写入自身状态、组件订阅后重绘
 * - 每页卷数由模式按自身布局决定，只经 `getPageSize()` 对外提供；尚未测出容量时返回 0
 *   （0 表示容量未知）
 * - 两项能力都操作模式自己的状态，不写入画廊状态
 * - `component` 缺省 = 该模式没有可视化实现；`disabled` 为真（字符串为不可用原因）=
 *   该模式不可选
 * - 自定义设置字段（`fields`）当前没有模式使用
 */
import type { ComponentType } from 'react';
import type { VolumeInfo } from '@/api/types';
import type { GalleryVolume } from '@/components/Gallery/service';

export interface GalleryModeProps {
  selectedVolumeId: number | null;
  onSelectVolume: (id: number) => void;
  onOpenVolume: (vol: VolumeInfo) => void;
}

interface GalleryDisplayModeField {
  key: string;
  label: string;
  fieldType: 'select' | 'number' | 'text' | 'checkbox';
  defaultValue: string;
  visible: boolean;
  min?: number;
  max?: number;
  options?: readonly { value: string; label: string }[];
  loadOptions?: () => Promise<{ value: string; label: string }[]>;
}

export interface GalleryDisplayMode {
  id: string;
  label: string;
  component?: ComponentType<GalleryModeProps>;
  disabled?: boolean | string;
  fields?: GalleryDisplayModeField[];
  /** 本模式一屏可显示的卷数 */
  getPageSize: () => number;
  /** 把当前页要绘制的卷列表交给本模式 */
  drawPage: (volumes: GalleryVolume[]) => void;
}
