/**
 * Copyright 2026 Arayuz
 * SPDX-License-Identifier: AGPL-3.0-only
 */

/**
 * 阅读器图层表：阅读区内有哪些图层、各叫什么、开关开没开。
 *
 * 能力：
 * - 图层清单：代码里写死的已知图层（图层标识、显示名、图层服务、初始关闭）
 * - 开关状态：按图层标识写入目标开关状态，供呈现侧读取
 * - 表项读取：订阅式读取全部表项（随开关变化重渲染）与当场快照（事件处理时取用）
 *
 * 契约：
 * - 图层清单是代码里写死的已知图层，不是插件注册：新增图层即在清单里加一项
 * - 图层表是「有哪些图层、各叫什么、开关开没开」的唯一来源，不承载呈现内容与图层参数
 * - 同步触发入口 `reconcile` 由阅读器服务提供，图层表不持有它
 * - 开关状态只在运行期存在，不落盘
 * - 图层表不提供丢弃接口：在跑工作的中止只由图片释放触发
 */
import { create } from 'zustand';
import type { SmartImageHandle } from '@/components/SmartImage/SmartImage';
// 运行期单向依赖：译文图层服务对本模块的 `LayerService` 只做类型导入
import { translationLayer } from '@/components/Translate/service';

/** 图层服务：每种附加效果一个，由该效果的图层功能提供。 */
export interface LayerService {
  /** 图层标识：与图片容器内的图层标识一致 */
  readonly layer: string;
  /** 同步一张图：比较、生成与写层都在图层服务内部；发起即返回，调用返回不代表生成完成 */
  sync(image: SmartImageHandle): void;
}

/** 图层表项：一个图层的清单信息与开关状态。 */
export interface LayerEntry {
  /** 图层标识 */
  layer: string;
  /** 显示名 */
  label: string;
  /** 该图层的服务 */
  service: LayerService;
  /** 开关状态（目标状态） */
  visible: boolean;
}

interface LayerTableState {
  /** 全部表项，按清单顺序 */
  entries: LayerEntry[];
}

/** 已知图层清单：图层表项全部在此写死，开关状态以清单里的初始值起算。 */
const LAYER_LIST: readonly LayerEntry[] = [
  { layer: 'translation', label: '自动翻译', service: translationLayer, visible: false },
];

const useLayerTable = create<LayerTableState>(() => ({ entries: [...LAYER_LIST] }));

/** 写入某图层的目标开关状态；标识不在清单里时不动作。 */
export function setLayerVisible(layer: string, visible: boolean): void {
  const entries = useLayerTable.getState().entries;
  const index = entries.findIndex((item) => item.layer === layer);
  if (index < 0) return;
  const current = entries[index];
  if (current === undefined || current.visible === visible) return;
  const next = entries.slice();
  next[index] = { ...current, visible };
  useLayerTable.setState({ entries: next });
}

/** 订阅全部表项（开关变化时重渲染）。 */
export function useLayerEntries(): LayerEntry[] {
  return useLayerTable((state) => state.entries);
}

/** 读取全部表项的当场快照。 */
export function listLayers(): LayerEntry[] {
  return useLayerTable.getState().entries;
}
