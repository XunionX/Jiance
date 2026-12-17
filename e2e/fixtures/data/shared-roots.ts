/**
 * Copyright 2026 Arayuz
 * SPDX-License-Identifier: AGPL-3.0-only
 */

/**
 * 共享组库根注册与基线就绪。
 *
 * 能力：
 * - `ensureSharedRoots`：幂等补齐全部已物化组根 + 触发扫描 + 等待基线卷入库（spec setup 的自愈入口）
 * - `ensureSharedRootsFromBaseUrl`：同一逻辑的裸 fetch 形态，供无请求夹具的启动期使用
 * - `assertNoStrayRoots`：断言当前注册根不超出共享根白名单（供 describe 收尾清理校验）
 *
 * 契约：
 * - 只补不删：不会删除任何既有根；已注册的共享根跳过，重复注册的后端 400 视为已存在
 * - 基线就绪 = 卷总数 ≥ 已物化共享卷数（扫描接口同步返回，轮询仅作兜底）
 * - 期望根集合以 `registry.ts` 的已物化组为准；共享根一旦被用例删除，本助手负责在下一个
 *   setup 边界重建（其余数据状态由完整性校验负责暴露）
 */
import type { APIRequestContext } from '@playwright/test';
import { apiFromBaseUrl, apiFromRequest, listRoots, registerRoot, scanLibrary, listVolumes, type E2eApi } from '../core/api';
import { materializedGroupRoots, materializedVolumes } from './registry';

/** 已物化共享组根（期望注册集合） */
export const SHARED_ROOT_PATHS: readonly string[] = materializedGroupRoots();

/** 已物化共享卷数（基线就绪下限） */
export const SHARED_VOLUME_COUNT: number = materializedVolumes().length;

const BASELINE_WAIT_MS = 30_000;

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function ensureSharedRootsWith(api: E2eApi): Promise<void> {
  const registered = new Set((await listRoots(api)).map((r) => r.path));
  for (const path of SHARED_ROOT_PATHS) {
    if (registered.has(path)) continue;
    const res = await registerRoot(api, path);
    if (!res.ok && res.status !== 400) {
      throw new Error(`注册共享组根失败（${path}）：HTTP ${res.status}`);
    }
  }

  const scan = await scanLibrary(api);
  if (!scan.ok) throw new Error(`共享组基线扫描失败：HTTP ${scan.status}`);

  await waitForSharedBaseline(api);
}

async function waitForSharedBaseline(api: E2eApi): Promise<number> {
  const deadline = Date.now() + BASELINE_WAIT_MS;
  for (;;) {
    const page = await listVolumes(api, { per_page: 1 });
    if (page.total >= SHARED_VOLUME_COUNT) return page.total;
    if (Date.now() >= deadline) {
      throw new Error(
        `共享组基线卷未在 ${BASELINE_WAIT_MS}ms 内就绪（当前 ${page.total} 卷，期望 ≥ ${SHARED_VOLUME_COUNT}）`,
      );
    }
    await delay(250);
  }
}

/** 幂等补齐共享组根、扫描并等待基线卷入库（spec setup 调用）。 */
export async function ensureSharedRoots(request: APIRequestContext): Promise<void> {
  await ensureSharedRootsWith(apiFromRequest(request));
}

/** 与 `ensureSharedRoots` 同逻辑的启动期形态（global-setup 无请求夹具，直接走反代地址）。 */
export async function ensureSharedRootsFromBaseUrl(baseUrl: string): Promise<void> {
  await ensureSharedRootsWith(apiFromBaseUrl(baseUrl));
}

/** 断言当前注册根不超出（共享根 ∪ allow）白名单；超出即抛错并列出未清理的根。 */
export async function assertNoStrayRoots(
  request: APIRequestContext,
  options: { readonly allow?: readonly string[] } = {},
): Promise<void> {
  const allowed = new Set<string>([...SHARED_ROOT_PATHS, ...(options.allow ?? [])]);
  const stray = (await listRoots(apiFromRequest(request))).filter((r) => !allowed.has(r.path));
  if (stray.length > 0) {
    throw new Error(`存在未清理的库根：${stray.map((r) => `${r.path}（id=${r.id}）`).join('、')}`);
  }
}
