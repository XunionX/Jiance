/**
 * Copyright 2026 Arayuz
 * SPDX-License-Identifier: AGPL-3.0-only
 */

/**
 * 卷类型清单来源。
 *
 * 能力：
 * - 持有卷类型可选项清单（后端固定接口已按声明次序排序）
 * - 提供按取值解析显示名的入口
 *
 * 契约：
 * - 清单（取值集合与显示名）的唯一来源是后端固定接口 `GET /api/volume-kinds`，前端不硬编码
 * - 加载失败降级为空清单：取值未声明时显示名解析原样回显取值
 */
import { create } from 'zustand';
import { api } from '@/api/client';
import type { OptionItem } from '@/api/types';
import { optionLabelOf } from '@/lib/optionLabel';

/** 清单缺失时返回的稳定空数组（避免每次渲染新建数组触发无谓重渲染）。 */
const EMPTY_OPTIONS: OptionItem[] = [];

interface VolumeKindsState {
  /** 卷类型可选项（接口已按声明次序排序） */
  options: OptionItem[];
  /** 加载清单（应用启动时调用一次）；接口失败降级为空清单 */
  load: (signal?: AbortSignal) => Promise<void>;
}

export const useVolumeKindsStore = create<VolumeKindsState>()((set) => ({
  options: EMPTY_OPTIONS,

  load: async (signal?: AbortSignal) => {
    try {
      const options = await api.options.volumeKinds(signal);
      if (signal?.aborted) return;
      set({ options });
    } catch {
      if (signal?.aborted) return;
      set({ options: EMPTY_OPTIONS });
    }
  },
}));

/** 订阅卷类型取值 → 显示名的解析器（未登记原样回显取值）。 */
export function useVolumeKindResolver(): (value: string) => string {
  const options = useVolumeKindsStore((s) => s.options);
  return (value) => optionLabelOf(options, value);
}
