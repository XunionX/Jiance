/**
 * Copyright 2026 Arayuz
 * SPDX-License-Identifier: AGPL-3.0-only
 */

/**
 * 监控 Token 活跃状态存储与 useMonitorToken hook。
 *
 * 能力：
 * - 以 Set 维护当前活跃的 Token 集合
 * - enable/disable 切换活跃状态
 * - Token 驱动模式的监控项仅在其 Token 活跃时显示
 */
import { useEffect } from 'react';
import { create } from 'zustand';
import { useMonitorStore } from './monitor';

interface MonitorTokensState {
  active: Set<string>;
  /** enable 激活 Token；幂等，重复调用无副作用 */
  enable: (token: string) => void;
  /** disable 停用 Token，并同步清除对应的监控值，避免旧数据残留 */
  disable: (token: string) => void;
}

export const useMonitorTokens = create<MonitorTokensState>((set, get) => ({
  active: new Set(),
  enable: (token) => {
    if (get().active.has(token)) return;
    const next = new Set(get().active);
    next.add(token);
    set({ active: next });
  },
  disable: (token) => {
    if (!get().active.has(token)) return;
    const next = new Set(get().active);
    next.delete(token);
    set({ active: next });
    useMonitorStore.getState().clear(token);
  },
}));

/**
 * Token 驱动监控项的生命周期 hook：组件 mount 时清除旧值并激活 Token，unmount 时停用。
 */
export function useMonitorToken(token: string): void {
  useEffect(() => {
    useMonitorStore.getState().clear(token);
    useMonitorTokens.getState().enable(token);
    return () => {
      useMonitorTokens.getState().disable(token);
    };
  }, [token]);
}
