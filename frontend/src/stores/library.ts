/**
 * Copyright 2026 Arayuz
 * SPDX-License-Identifier: AGPL-3.0-only
 */

/**
 * 库根管理与扫描状态。
 *
 * 能力：
 * - 库根管理：读取已注册库根列表、添加库根、移除库根
 * - 触发扫描（模式取值来自扫描模式可选项接口）
 * - 扫描运行态、最近一次扫描结果与失败原因记录、清理
 *
 * 契约：
 * - 扫描结束后经画廊的 `refreshGallery()` 重载卷列表；扫描本身不写卷列表状态
 */
import { create } from 'zustand';
import { api } from '@/api/client';
import { useGallery } from '@/components/Gallery/service';
import type { LibraryRoot, ScanResult } from '@/api/types';

interface LibraryState {
  roots: LibraryRoot[];
  scanning: boolean;
  /** 当前 / 最近一次扫描的模式取值（来自扫描模式可选项接口，用于扫描浮层展示）；
   *  无扫描记录时为 null */
  scanMode: string | null;
  scanResult: ScanResult | null;
  scanError: string | null;

  fetchRoots: (signal?: AbortSignal) => Promise<void>;
  addRoot: (path: string) => Promise<void>;
  removeRoot: (id: number) => Promise<void>;
  triggerScan: (mode?: string) => Promise<ScanResult>;
  clearScanState: () => void;
}

export const useLibraryStore = create<LibraryState>((set, get) => ({
  roots: [],
  scanning: false,
  scanMode: null,
  scanResult: null,
  scanError: null,

  fetchRoots: async (signal?: AbortSignal) => {
    try {
      const roots = await api.libraryRoots.list(signal);
      set({ roots });
    } catch (e) {
      if (e instanceof DOMException && e.name === 'AbortError') return;
    }
  },

  addRoot: async (path: string) => {
    await api.libraryRoots.create(path);
    await get().fetchRoots();
  },

  removeRoot: async (id: number) => {
    await api.libraryRoots.delete(id);
    await get().fetchRoots();
  },

  // 扫描模式取值来自扫描模式可选项接口；未提供时省略 mode，交后端按默认处理。
  triggerScan: async (mode?: string) => {
    set({ scanning: true, scanMode: mode ?? null, scanResult: null, scanError: null });
    try {
      const result = await api.scan.trigger(mode);
      useGallery.getState().refreshGallery();
      set({ scanResult: result });
      return result;
    } catch (e) {
      const msg = e instanceof Error ? e.message : '扫描失败';
      set({ scanError: msg });
      throw e;
    } finally {
      set({ scanning: false });
    }
  },

  clearScanState: () => {
    set({ scanResult: null, scanError: null });
  },
}));
