/**
 * Copyright 2026 Arayuz
 * SPDX-License-Identifier: AGPL-3.0-only
 */

/**
 * e2e 瞬态故障路由注入助手。
 *
 * 能力：
 * - 按 URL 模式注入瞬态故障：延迟放行或返回错误状态码
 * - 返回恢复函数，供用例显式撤销注入
 *
 * 契约：
 * - 只用于瞬态故障注入（延迟 / 错误码），不得用于伪造业务数据语义（如 `next=null`、
 *   改写 `page_count`、伪造卷 / 缩略图 / 列表响应）——数据语义一律以真实 API 为准
 * - 返回的恢复函数撤销本次注入；调用方应在用例内调用以恢复（页面上下文销毁亦会随隔离回收）
 * - `status` 与 `delayMs` 同时给出时先延迟再按 `status` 返回；`method` 限定生效方法（缺省全部）
 */
import type { Page } from '@playwright/test';

export interface TransientFailureOptions {
  /** 以该状态码 fulfill 拦截请求（缺省不 fulfill，仅延迟后放行） */
  readonly status?: number;
  /** fulfill 的响应体（仅 `status` 给出时生效，缺省空串） */
  readonly body?: string;
  /** 延迟毫秒后再放行 */
  readonly delayMs?: number;
  /** 仅对指定 HTTP 方法生效（缺省全部方法） */
  readonly method?: string;
}

/**
 * 注入瞬态故障路由，返回撤销本次注入的恢复函数。
 *
 * 匹配 `pattern` 的请求按 `options` 处理：命中 `method`（未限定则全部）后，先按 `delayMs`
 * 延迟，再按 `status` fulfill（无 `status` 则 `continue`）。
 */
export async function routeTransientFailure(
  page: Page,
  pattern: string,
  options: TransientFailureOptions = {},
): Promise<() => Promise<void>> {
  const handler = async (route: import('@playwright/test').Route) => {
    if (options.method && route.request().method() !== options.method) {
      await route.continue();
      return;
    }
    if (options.delayMs) {
      await new Promise((resolve) => setTimeout(resolve, options.delayMs));
    }
    if (options.status !== undefined) {
      await route.fulfill({ status: options.status, body: options.body ?? '' });
      return;
    }
    await route.continue();
  };
  await page.route(pattern, handler);
  return async () => {
    await page.unroute(pattern, handler);
  };
}
