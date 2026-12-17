/**
 * Copyright 2026 Arayuz
 * SPDX-License-Identifier: AGPL-3.0-only
 */

/**
 * 全局 toast 消息状态。
 *
 * 能力：
 * - 全局消息写入与自动清除，连续写入重置清除计时
 */

import { create } from 'zustand';

interface ToastState {
  message: string | null;
  showToast: (message: string) => void;
}

let timer: ReturnType<typeof setTimeout> | null = null;

export const useToastStore = create<ToastState>((set) => ({
  message: null,

  showToast: (message: string) => {
    if (timer) clearTimeout(timer);
    set({ message });
    timer = setTimeout(() => {
      set({ message: null });
      timer = null;
    }, 2000);
  },
}));
