/**
 * Copyright 2026 Arayuz
 * SPDX-License-Identifier: AGPL-3.0-only
 */

/**
 * e2e 取数助手的 HTTP 访问层。
 *
 * 能力：
 * - 统一 API 客户端：Playwright `APIRequestContext` 与裸 `fetch`（启动期无请求夹具）共用同一组域函数
 * - 库根域操作：列表 / 注册 / 删除 / 触发扫描
 * - 卷域操作：列表（按根过滤、翻页取全量）、单卷详情、单方向邻居
 *
 * 契约：
 * - 后端地址取命名端口 `agent-frontend` 解析的 `AGENT_FRONTEND_URL`（`BASE_URL`），与 `playwright.config.ts` 的 baseURL 同源
 * - 域函数只做收发与 JSON 解析，不吞状态码：非预期状态由调用方断言；
 *   注册库根时后端对已存在的路径返回 400，调用方按「已注册」语义处理
 * - 卷列表 `page` 从 0 开始、`per_page` 上限 200
 */
import type { APIRequestContext } from '@playwright/test';
import { resolveE2eEnv } from '../../e2e-env';

export const BASE_URL = resolveE2eEnv().frontendUrl;

export interface JsonResponse {
  readonly ok: boolean;
  readonly status: number;
  readonly body: unknown;
}

/** API 客户端：同一域函数在请求夹具与裸 fetch 两种通道下复用 */
export interface E2eApi {
  readonly label: string;
  getJson(path: string): Promise<JsonResponse>;
  postJson(path: string, data?: unknown): Promise<JsonResponse>;
  deleteJson(path: string): Promise<JsonResponse>;
}

function parseJsonBody(payload: string): unknown {
  try {
    return JSON.parse(payload);
  } catch {
    return null;
  }
}

export function apiFromRequest(request: APIRequestContext, baseUrl: string = BASE_URL): E2eApi {
  return {
    label: baseUrl,
    async getJson(path) {
      const res = await request.get(`${baseUrl}${path}`);
      return { ok: res.ok(), status: res.status(), body: parseJsonBody(await res.text()) };
    },
    async postJson(path, data) {
      const res = data === undefined
        ? await request.post(`${baseUrl}${path}`)
        : await request.post(`${baseUrl}${path}`, { data });
      return { ok: res.ok(), status: res.status(), body: parseJsonBody(await res.text()) };
    },
    async deleteJson(path) {
      const res = await request.delete(`${baseUrl}${path}`);
      return { ok: res.ok(), status: res.status(), body: parseJsonBody(await res.text()) };
    },
  };
}

export function apiFromBaseUrl(baseUrl: string): E2eApi {
  const call = async (method: string, path: string, data?: unknown): Promise<JsonResponse> => {
    const res = await fetch(`${baseUrl}${path}`, {
      method,
      headers: data === undefined ? undefined : { 'Content-Type': 'application/json' },
      body: data === undefined ? undefined : JSON.stringify(data),
    });
    return { ok: res.ok, status: res.status, body: parseJsonBody(await res.text()) };
  };
  return {
    label: baseUrl,
    getJson: (path) => call('GET', path),
    postJson: (path, data) => call('POST', path, data),
    deleteJson: (path) => call('DELETE', path),
  };
}

export interface LibraryRootRow {
  readonly id: number;
  readonly path: string;
}

export interface VolumeRow {
  readonly id: number;
  readonly source_path: string;
  readonly source_kind: string;
  readonly display_title: string;
  readonly page_count: number;
  readonly indexed: boolean;
  readonly failed: boolean;
}

export type VolumeDetail = VolumeRow & { readonly [extra: string]: unknown };

export interface VolumeListPage {
  readonly items: VolumeRow[];
  readonly total: number;
  readonly page: number;
  readonly per_page: number;
}

export interface ScanSummary {
  readonly added: number;
  readonly updated: number;
  readonly removed: number;
}

export interface ScanResult {
  readonly ok: boolean;
  readonly status: number;
  readonly summary: ScanSummary | null;
}

export interface ListVolumesQuery {
  readonly root?: number;
  readonly page?: number;
  readonly per_page?: number;
  readonly sort?: string;
  readonly q?: string;
}

/** 列出已注册库根。 */
export async function listRoots(api: E2eApi): Promise<LibraryRootRow[]> {
  const res = await api.getJson('/api/library-roots');
  if (!res.ok) throw new Error(`查询库根列表失败：HTTP ${res.status}`);
  return res.body as LibraryRootRow[];
}

/** 注册库根；重复注册（400）不抛错，由调用方按「已存在」语义处理。 */
export async function registerRoot(api: E2eApi, path: string): Promise<JsonResponse> {
  return api.postJson('/api/library-roots', { path });
}

/** 删除库根（级联删卷）。 */
export async function deleteRoot(api: E2eApi, rootId: number): Promise<JsonResponse> {
  return api.deleteJson(`/api/library-roots/${rootId}`);
}

/** 触发一次扫描（缺省完整模式）。 */
export async function scanLibrary(api: E2eApi, mode: 'complete' | 'quick' = 'complete'): Promise<ScanResult> {
  const res = await api.postJson('/api/library-roots/scan', { mode });
  const summary = res.ok ? (res.body as ScanSummary) : null;
  return { ok: res.ok, status: res.status, summary };
}

/** 卷列表查询（按根过滤时用 `root`）。 */
export async function listVolumes(api: E2eApi, query: ListVolumesQuery = {}): Promise<VolumeListPage> {
  const res = await api.postJson('/api/volumes', { per_page: 200, ...query });
  if (!res.ok) throw new Error(`查询卷列表失败：HTTP ${res.status}`);
  return res.body as VolumeListPage;
}

/** 翻页取全量卷行（`per_page` 上限 200 的兜底封装）。 */
export async function listAllVolumes(api: E2eApi): Promise<VolumeRow[]> {
  const rows: VolumeRow[] = [];
  for (let page = 0; page < 50; page++) {
    const res = await listVolumes(api, { page, per_page: 200 });
    rows.push(...res.items);
    if (rows.length >= res.total || res.items.length === 0) break;
  }
  return rows;
}

/** 单卷详情（触发后端 `ensure_indexed` 懒索引补齐）。 */
export async function getVolume(api: E2eApi, volumeId: number): Promise<VolumeDetail> {
  const res = await api.getJson(`/api/volumes/${volumeId}`);
  if (!res.ok) throw new Error(`查询卷 ${volumeId} 详情失败：HTTP ${res.status}`);
  return res.body as VolumeDetail;
}

/** 单方向邻居：无可用邻居 / 当前卷不存在 → null。 */
export async function neighborId(
  api: E2eApi,
  volumeId: number,
  direction: 'prev' | 'next',
): Promise<number | null> {
  const res = await api.postJson(`/api/volumes/${volumeId}/${direction}`, {});
  if (!res.ok) throw new Error(`查询卷 ${volumeId} 的 ${direction} 邻居失败：HTTP ${res.status}`);
  return (res.body as { id: number | null }).id;
}
