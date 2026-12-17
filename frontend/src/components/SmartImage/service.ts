/**
 * Copyright 2026 Arayuz
 * SPDX-License-Identifier: AGPL-3.0-only
 */

/**
 * 动图模块的设置声明与运行态（调试层开关、图片工具栏全局开关）。
 *
 * 能力：
 * - 声明动图模块的设置字段（调试层开关）
 * - 调试层开关的订阅式读取入口
 * - 图片工具栏全局开关的订阅读取入口与写入口
 *
 * 契约：
 * - 设置值变化时本模块的更新回调被调用一次，回调只携带本次真正变化的字段；`debug` 出现时
 *   按取值刷新运行态，未出现则保持原值
 * - 调试层开关的运行态是本模块对外的唯一读取来源：开关取值 'true' / '1' 为开启，其余（含默认 '0'）为关闭
 * - 图片工具栏开关是全局运行态：一个值供所有图片视图读取，默认关闭，不落盘；图片视图读取后
 *   经本图的工具栏开关命令写入自身开关
 */
import { create } from 'zustand';
import { declareSettingsModule } from '@/stores/settings';

/** 调试层开关与图片工具栏开关的运行态。 */
interface SmartImageRuntimeState {
  /** 调试层是否开启 */
  debug: boolean;
  /** 图片工具栏是否开启（全局运行态，默认关闭） */
  toolbar: boolean;
}

const useSmartImageRuntimeStore = create<SmartImageRuntimeState>(() => ({
  debug: false,
  toolbar: false,
}));

export const smartImageSettings = declareSettingsModule({
  module: 'smartimage',
  title: '动图',
  order: 30,
  fields: [
    {
      key: 'debug',
      label: '调试层',
      type: 'checkbox',
      default: '0',
      storage: 'local',
      visible: true,
    },
  ],
  update(changes) {
    const raw = changes.debug;
    if (raw === undefined) return;
    const debug = raw === 'true' || raw === '1';
    if (useSmartImageRuntimeStore.getState().debug !== debug) {
      useSmartImageRuntimeStore.setState({ debug });
    }
  },
});

/** 调试层开关当前值（订阅式读取，值变化时触发重渲染）。 */
export function useSmartImageDebugEnabled(): boolean {
  return useSmartImageRuntimeStore((state) => state.debug);
}

/** 图片工具栏全局开关当前值（订阅式读取，值变化时触发重渲染）。 */
export function useSmartImageToolbarEnabled(): boolean {
  return useSmartImageRuntimeStore((state) => state.toolbar);
}

/**
 * 写图片工具栏的全局运行态：一个值供所有图片视图读取，默认关闭、不落盘；与当前相同不生效。
 * 图片视图订阅该值后经本图的工具栏开关命令写入自身开关。
 */
export function setSmartImageToolbarEnabled(enabled: boolean): void {
  if (useSmartImageRuntimeStore.getState().toolbar === enabled) return;
  useSmartImageRuntimeStore.setState({ toolbar: enabled });
}
