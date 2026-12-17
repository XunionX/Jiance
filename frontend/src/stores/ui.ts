/**
 * Copyright 2026 Arayuz
 * SPDX-License-Identifier: AGPL-3.0-only
 */

/**
 * 全局 UI 浮层与监控栏显示状态。
 *
 * 能力：
 * - 浮层开关控制
 * - 监控栏显示开关
 * - 监控栏显示状态本地存储持久化
 */

import { create } from 'zustand';
import { STORAGE_KEYS } from '@/constants';

type OverlayType = 'settings' | 'progress' | 'resetData' | 'labelPicker' | 'labelManager' | 'failedVolumes' | 'help' | null;

interface UIState {
  overlay: OverlayType;
  showMonitor: boolean;
  openOverlay: (type: OverlayType) => void;
  closeOverlay: () => void;
  toggleMonitor: () => void;
}

const MONITOR_KEY = STORAGE_KEYS.monitor;

function loadShowMonitor(): boolean {
  if (typeof localStorage === 'undefined') return false;
  try {
    return localStorage.getItem(MONITOR_KEY) === '1';
  } catch {
    return false;
  }
}

function saveShowMonitor(v: boolean): void {
  if (typeof localStorage === 'undefined') return;
  try {
    localStorage.setItem(MONITOR_KEY, v ? '1' : '0');
  } catch {}
}

export const useUIStore = create<UIState>((set) => ({
  overlay: null,
  showMonitor: loadShowMonitor(),
  openOverlay: (type) => set({ overlay: type }),
  closeOverlay: () => set({ overlay: null }),
  toggleMonitor: () =>
    set((s) => {
      const next = !s.showMonitor;
      saveShowMonitor(next);
      return { showMonitor: next };
    }),
}));
