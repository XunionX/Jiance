/**
 * Copyright 2026 Arayuz
 * SPDX-License-Identifier: AGPL-3.0-only
 */

/**
 * 监控值通用存储。
 *
 * 能力：
 * - 以监控项 id 为键存储 { value, updatedAt }
 * - record 覆盖写入
 * - clear 清除
 */
import { create } from 'zustand';

type MonitorValue = { value: unknown; updatedAt: number };

interface MonitorState {
  values: Record<string, MonitorValue>;
  /** record 覆盖写入某 id 的值，updatedAt 自动设为当前时间 */
  record: (id: string, value: unknown) => void;
  /** clear 清除某 id 的值（无参时清空全部） */
  clear: (id?: string) => void;
}

export const useMonitorStore = create<MonitorState>((set) => ({
  values: {},
  record: (id, value) =>
    set((s) => ({
      values: { ...s.values, [id]: { value, updatedAt: Date.now() } },
    })),
  clear: (id) =>
    set((s) => {
      if (id === undefined) return { values: {} };
      if (!(id in s.values)) return s;
      const next = { ...s.values };
      delete next[id];
      return { values: next };
    }),
}));
