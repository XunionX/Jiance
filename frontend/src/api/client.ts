/**
 * Copyright 2026 Arayuz
 * SPDX-License-Identifier: AGPL-3.0-only
 */

/**
 * HTTP 请求封装与 API 客户端。
 *
 * 能力：
 * - 统一的 request() 请求封装（fetch 包装、JSON Content-Type、非 2xx 错误解析与
 *   HTTP 状态码、外部 AbortSignal 透传）
 * - 按资源分组的 api 对象
 * - 缩略图 URL 生成
 * - 失败卷占位图
 */
import { waitPageReadyRetry } from '@/lib/pageRetry';
import type {
  BrowseResponse,
  LibraryRoot,
  VolumeInfo,
  VolumeListResponse,
  VolumeReindexResponse,
  NeighborResponse,
  PageIndexResponse,
  SettingModuleDef,
  SettingValues,
  ScanResult,
  Task,
  TaskListQuery,
  LabelItem,
  LabelListEntry,
  RecomputeSource,
  RecomputeResult,
  PageCacheStats,
  IOCacheStats,
  VolumeNeighborsResponse,
  OptionItem,
  PageRecognition,
  ModelInfo,
  PageBatchEntry,
  PageBatchResponse,
} from './types';

const BASE_URL = import.meta.env.VITE_API_BASE_URL || '/api';

/// 1x1 透明 GIF：失败卷封面/预览图占位，避免向 /thumbnails/ 发出请求（后端对失败卷返回 500）。
export const TRANSPARENT_IMG =
  'data:image/gif;base64,R0lGODlhAQABAAAAACH5BAEKAAEALAAAAAABAAEAAAICTAEAOw==';

/**
 * 解析缩略图 URL 使用的源（origin）。
 *
 * 三态语义：
 * - `VITE_THUMBNAIL_BASE_URL` 未配置 → 从当前窗口派生（网页版形态，thumb 子域 origin）
 * - 显式配置为非空字符串 → 原样返回（保持既有行为）
 * - 显式配置为空字符串 → 返回 null（禁用 origin 前缀 → root 相对 `/api/...`）
 *
 * 空串形态供桌面 tauri 产物使用：缩略图走 root 相对路径，任意 history 路由
 * （含 /read/:id）下解析结果恒为 `/api/...`，由协议处理器 `/api` 前缀规则
 * 转发后端；避免点相对路径在 /read/:id 下解析为 /read/api/... 而被 SPA 回退吞掉。
 */
function thumbnailOrigin(): string | null {
  const explicit = import.meta.env.VITE_THUMBNAIL_BASE_URL;
  if (explicit === '') return null;
  if (explicit) return explicit;

  const { protocol, hostname, port } = window.location;
  const portSuffix = port ? `:${port}` : '';

  if (/^\d{1,3}\.\d{1,3}\.\d{1,3}\.\d{1,3}$/.test(hostname)) {
    return `${protocol}//thumb.${hostname}.nip.io${portSuffix}`;
  }

  return `${protocol}//thumb.${hostname}${portSuffix}`;
}

/** API 请求失败：保留 HTTP 状态码供调用方分支处理。 */
export class ApiError extends Error {
  readonly status: number;

  constructor(message: string, status: number) {
    super(message);
    this.name = 'ApiError';
    this.status = status;
  }
}

/**
 * 从非 2xx 响应构造 ApiError 并抛出。
 *
 * 消息优先取响应 JSON 的 `error` 字段，正文非 JSON（或缺该字段）时用响应原文；
 * 状态码保留在 `ApiError.status`。
 */
async function throwApiError(response: Response): Promise<never> {
  const body = await response.text();
  let message: string;
  try {
    const parsed = JSON.parse(body);
    message = parsed.error || body;
  } catch {
    message = body;
  }
  throw new ApiError(message, response.status);
}

/**
 * 统一的 fetch 请求封装。
 *
 * 自动添加 JSON Content-Type，并透传调用方传入的 RequestInit（含 AbortSignal）。
 * 非 2xx 响应时解析 `{"error":"..."}` 并以 `error` 字段内容作为 message 抛 ApiError
 * （解析失败则用响应原文），同时保留 HTTP 状态码；网络层失败抛 TypeError。
 * 响应无 JSON content-type 时返回 `undefined`。
 */
async function request<T>(path: string, options?: RequestInit): Promise<T> {
  const url = `${BASE_URL}${path}`;
  const response = await fetch(url, {
    headers: { 'Content-Type': 'application/json' },
    ...options,
  });
  if (!response.ok) {
    await throwApiError(response);
  }
  if (response.headers.get('content-type')?.includes('application/json')) {
    return response.json() as Promise<T>;
  }
  return undefined as T;
}

/**
 * 解析批量取页的二进制分帧响应。
 *
 * 帧格式：小端 u32 页数，随后逐页为小端 u32 页号、小端 u32 字节长度与原始字节。
 * 每页字节经 slice 复制为独立副本，不与整批缓冲区共享内存。
 * 截断、长度越界或尾随字节均抛错，不返回部分结果。
 */
function parsePageBatch(buffer: ArrayBuffer): PageBatchEntry[] {
  const view = new DataView(buffer);
  let offset = 0;

  if (offset + 4 > buffer.byteLength) {
    throw new Error('批量取页响应格式错误：缺少页数');
  }
  const pageCount = view.getUint32(offset, true);
  offset += 4;

  const pages: PageBatchEntry[] = [];
  for (let i = 0; i < pageCount; i++) {
    if (offset + 8 > buffer.byteLength) {
      throw new Error('批量取页响应格式错误：页头不完整');
    }
    const pageIndex = view.getUint32(offset, true);
    offset += 4;
    const length = view.getUint32(offset, true);
    offset += 4;
    if (offset + length > buffer.byteLength) {
      throw new Error('批量取页响应格式错误：页字节长度越界');
    }
    pages.push({ pageIndex, bytes: new Uint8Array(buffer.slice(offset, offset + length)) });
    offset += length;
  }

  if (offset !== buffer.byteLength) {
    throw new Error('批量取页响应格式错误：存在尾随字节');
  }
  return pages;
}

/**
 * 按资源分组的后端 API 客户端。每个方法对应一个后端端点与请求方法。
 */
export const api = {
  browseDirectory: (path?: string, signal?: AbortSignal) => {
    const params = path ? `?path=${encodeURIComponent(path)}` : '';
    return request<BrowseResponse>(`/browse-directory${params}`, { signal });
  },

  libraryRoots: {
    list: (signal?: AbortSignal) => request<LibraryRoot[]>('/library-roots', { signal }),
    create: (path: string) => request<LibraryRoot>('/library-roots', {
      method: 'POST',
      body: JSON.stringify({ path }),
    }),
    delete: (id: number) => request<{ deleted: boolean }>(`/library-roots/${id}`, {
      method: 'DELETE',
    }),
  },

  tasks: {
    list: (query?: TaskListQuery, signal?: AbortSignal) =>
      request<Task[]>('/tasks/query', {
        method: 'POST',
        body: JSON.stringify(query ?? {}),
        signal,
      }),
    get: (taskId: string, signal?: AbortSignal) =>
      request<Task>(`/tasks/${encodeURIComponent(taskId)}`, { signal }),
  },

  volumes: {
    list: (params?: { root?: number; q?: string; sort?: string; page?: number; per_page?: number; label?: number[]; failed?: boolean }, signal?: AbortSignal) => {
      return request<VolumeListResponse>('/volumes', {
        method: 'POST',
        body: JSON.stringify(params ?? {}),
        signal,
      });
    },
    get: (id: number, signal?: AbortSignal) => request<VolumeInfo>(`/volumes/${id}`, { signal }),
    /**
     * 单卷重新索引：不带请求体，200 返回可辨识结果（成功携带更新后的卷条目 / 失败携带本次原因文本）。
     * 卷不存在 404、系统故障按非 2xx 解析 `{"error": ...}` 抛 ApiError。
     */
    reindex: (id: number) => request<VolumeReindexResponse>(`/volumes/${id}/reindex`, { method: 'POST' }),
    getPrevNeighbor: (id: number, params?: { root?: number; q?: string; sort?: string; label?: number[] }) => {
      return request<NeighborResponse>(`/volumes/${id}/prev`, {
        method: 'POST',
        body: JSON.stringify(params ?? {}),
      });
    },
    getNextNeighbor: (id: number, params?: { root?: number; q?: string; sort?: string; label?: number[] }) => {
      return request<NeighborResponse>(`/volumes/${id}/next`, {
        method: 'POST',
        body: JSON.stringify(params ?? {}),
      });
    },
    getNeighbors: (id: number, params: { count: number; direction: 'around' | 'prev' | 'next'; root?: number; q?: string; sort?: string; label?: number[] }) => {
      return request<VolumeNeighborsResponse>(`/volumes/${id}/neighbors`, {
        method: 'POST',
        body: JSON.stringify(params),
      });
    },
    getPageIndex: (id: number, params?: { root?: number; q?: string; sort?: string; per_page?: number; label?: number[] }, signal?: AbortSignal) => {
      return request<PageIndexResponse>(`/volumes/${id}/page-index`, {
        method: 'POST',
        body: JSON.stringify(params ?? {}),
        signal,
      });
    },
    /**
     * 批量取页：按闭区间一次取多页原图字节。
     *
     * 200 返回解析后的页序列；202（压缩缓存未就绪）按固定间隔重试同一请求直到拿到页批或失败；
     * 非 2xx 抛 ApiError，中止信号原样透传、中止时抛 AbortError；不设最大重试次数。
     */
    getPagesBatch: async (
      id: number,
      params: { start: number; end: number },
      signal?: AbortSignal,
    ): Promise<PageBatchResponse> => {
      const send = () =>
        fetch(`${BASE_URL}/volumes/${id}/pages`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(params),
          signal,
        });
      let response = await send();
      while (response.status === 202) {
        await waitPageReadyRetry(signal);
        response = await send();
      }
      if (!response.ok) {
        await throwApiError(response);
      }
      const buffer = await response.arrayBuffer();
      return { pages: parsePageBatch(buffer) };
    },
    getPageUrl: (id: number, page: number) => `${BASE_URL}/volumes/${id}/pages/${page}`,
    /** 缩略图 URL：origin 为 null（空串构建参数）时返回 root 相对 `/api/...`，否则拼接绝对 origin */
    getThumbnailUrl: (id: number, num: number) => {
      const path = `${BASE_URL}/volumes/${id}/thumbnails/${num}`;
      const origin = thumbnailOrigin();
      return origin ? `${origin}${path}` : path;
    },
    generateThumbnails: () =>
      request<{ message: string }>('/volumes/thumbnails/generate', { method: 'POST' }),
  },

  settings: {
    getSchema: (signal?: AbortSignal) => request<SettingModuleDef[]>('/settings/schema', { signal }),
    get: (signal?: AbortSignal) => request<SettingValues>('/settings', { signal }),
    update: (changes: Record<string, string>) => request<SettingValues>('/settings', {
      method: 'PATCH',
      body: JSON.stringify(changes),
    }),
  },

  options: {
    /** 标签类型可选项（固定域 `label_type`） */
    labelTypes: (signal?: AbortSignal) => request<OptionItem[]>('/label-types', { signal }),
    /** 卷类型可选项（固定域 `volume_kind`） */
    volumeKinds: (signal?: AbortSignal) => request<OptionItem[]>('/volume-kinds', { signal }),
    /** 扫描模式可选项（固定域 `scan_mode`） */
    scanModes: (signal?: AbortSignal) => request<OptionItem[]>('/scan-modes', { signal }),
  },

  labels: {
    list: (params?: { q?: string; type?: string; disabled?: number }, signal?: AbortSignal) => {
      const searchParams = new URLSearchParams();
      if (params?.q) searchParams.set('q', params.q);
      if (params?.type) searchParams.set('type', params.type);
      if (params?.disabled !== undefined) searchParams.set('disabled', String(params.disabled));
      const qs = searchParams.toString();
      return request<LabelListEntry[]>(`/labels${qs ? `?${qs}` : ''}`, { signal });
    },
    create: (name: string) =>
      request<LabelItem>('/labels', {
        method: 'POST',
        body: JSON.stringify({ name }),
      }),
    rename: (id: number, name: string) =>
      request<LabelItem>(`/labels/${id}/rename`, {
        method: 'PUT',
        body: JSON.stringify({ name }),
      }),
    setDisabled: (id: number, disabled: boolean) =>
      request<LabelItem>(`/labels/${id}/disabled`, {
        method: 'PUT',
        body: JSON.stringify({ disabled }),
      }),
    delete: (id: number) =>
      request<void>(`/labels/${id}`, { method: 'DELETE' }),
    sources: (signal?: AbortSignal) =>
      request<RecomputeSource[]>('/labels/sources', { signal }),
    recompute: (sources: string[]) =>
      request<RecomputeResult[]>('/labels/recompute', {
        method: 'POST',
        body: JSON.stringify({ sources }),
      }),
  },

  reset: (data: { clear_index: boolean; clear_labels: boolean; clear_thumbnails: boolean }) =>
    request<{ cleared: boolean }>('/reset', {
      method: 'POST',
      body: JSON.stringify(data),
    }),

  scan: {
    /** 触发扫描；`mode` 取值来自字典域 `scan_mode`，省略时后端按默认（完整扫描）处理 */
    trigger: (mode?: string) => request<ScanResult>('/library-roots/scan', {
      method: 'POST',
      body: JSON.stringify(mode ? { mode } : {}),
    }),
  },

  monitoring: {
    pageCache: (signal?: AbortSignal) => request<PageCacheStats>('/monitoring/page-cache', { signal }),
    ioCache: (signal?: AbortSignal) => request<IOCacheStats>('/monitoring/io-cache', { signal }),
  },

  /** 识别功能点：提交图片内容（原始字节），返回区域列表（含段标记）与整页语言标记；引擎不可用 → 503。 */
  recognition: {
    recognize: (image: Uint8Array, signal?: AbortSignal) =>
      request<PageRecognition>('/recognition', {
        method: 'POST',
        headers: { 'Content-Type': 'application/octet-stream' },
        body: image as BodyInit,
        signal,
      }),
  },

  /** 翻译功能点：提交原文文本批次与目标语言，返回等长译文列表；引擎不可用 → 503。 */
  translation: {
    translate: (texts: string[], targetLang: string, signal?: AbortSignal) =>
      request<string[]>('/translation', {
        method: 'POST',
        body: JSON.stringify({ texts, target_lang: targetLang }),
        signal,
      }),
  },

  /** 自动翻译模型管理：列表与状态查询、触发下载、删除。 */
  models: {
    list: (signal?: AbortSignal) => request<ModelInfo[]>('/models', { signal }),
    /** 触发后台下载：立即返回（状态转下载中）；未知模型 404、已在下载中 409。 */
    download: (name: string) =>
      request<ModelInfo>(`/models/${encodeURIComponent(name)}/download`, { method: 'POST' }),
    /** 删除模型；未知模型 404、下载中 409。 */
    delete: (name: string) =>
      request<ModelInfo>(`/models/${encodeURIComponent(name)}`, { method: 'DELETE' }),
  },
};
