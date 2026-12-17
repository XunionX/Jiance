/**
 * Copyright 2026 Arayuz
 * SPDX-License-Identifier: AGPL-3.0-only
 */

/**
 * 自动翻译模型管理状态：承载模型清单与状态，并经后端模型接口加载、触发下载、删除。
 *
 * 能力：
 * - 模型清单加载（含状态与下载进度）
 * - 触发后台下载
 * - 删除模型
 *
 * 契约：
 * - 模型状态一律取后端返回值，前端不自行推导；下载进度经列表接口轮询刷新
 * - 请求经 AbortSignal 透传，中止由调用方负责；失败信息经 `error` 暴露
 */
import { create } from 'zustand';
import { api } from '@/api/client';
import type { ModelInfo } from '@/api/types';

interface ModelsState {
  models: ModelInfo[];
  loading: boolean;
  error: string | null;
  fetchModels: (signal?: AbortSignal) => Promise<void>;
  download: (name: string) => Promise<void>;
  remove: (name: string) => Promise<void>;
}

export const useModelsStore = create<ModelsState>((set, get) => ({
  models: [],
  loading: false,
  error: null,

  fetchModels: async (signal?: AbortSignal) => {
    set({ loading: true });
    try {
      const models = await api.models.list(signal);
      set({ models, loading: false, error: null });
    } catch (e) {
      if (e instanceof DOMException && e.name === 'AbortError') return;
      set({ loading: false, error: e instanceof Error ? e.message : '加载模型列表失败' });
    }
  },

  download: async (name: string) => {
    try {
      await api.models.download(name);
      set({ error: null });
    } catch (e) {
      set({ error: e instanceof Error ? e.message : '下载失败' });
    }
    await get().fetchModels();
  },

  remove: async (name: string) => {
    try {
      await api.models.delete(name);
      set({ error: null });
    } catch (e) {
      set({ error: e instanceof Error ? e.message : '删除失败' });
    }
    await get().fetchModels();
  },
}));
