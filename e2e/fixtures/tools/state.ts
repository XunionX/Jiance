/**
 * Copyright 2026 Arayuz
 * SPDX-License-Identifier: AGPL-3.0-only
 */

/**
 * e2e 前端持久化状态预置助手。
 *
 * 能力：
 * - 设置预置：写入 zustand persist 的设置快照（`jiance-settings`），支持覆盖与合并两种姿态
 * - 阅读进度预置：向进度映射（`jiance-progress`）合并卷阅读记录
 * - 库过滤预置：在页面脚本执行前注入库过滤查询（`jiance-library`）
 *
 * 契约：
 * - 只写入 localStorage 持久化键，不触碰后端数据；调用方按需自行 reload 使预置生效
 * - `seedSettings` 覆盖模式以给定键整体重建 `state.values`（缺失字段由前端 `sanitizeValues` 补默认）；
 *   合并模式在既有快照上覆盖指定键，无既有快照时以给定键初始化
 * - `seedProgress` 在既有进度映射上合并条目；`lastPage` 缺省 1、`lastViewedAt` 缺省当前时间，
 *   `finished` 仅在显式给出时写入（用于模拟无该字段的旧数据）
 * - `seedLibraryFilter` 经 `addInitScript` 注入，必须在页面首次加载前调用
 */
import type { Page } from '@playwright/test';

/** 卷阅读记录（`jiance-progress` 映射的值）；仅显式给出的字段会落盘 */
export interface ProgressEntry {
  readonly lastPage?: number;
  readonly title?: string;
  readonly totalPages?: number;
  readonly lastViewedAt?: number;
  readonly finished?: boolean;
}

export interface SeedSettingsOptions {
  /** 合并进既有设置快照（缺省 false：以给定键整体重建 `state.values`） */
  readonly merge?: boolean;
}

/**
 * 预置设置快照（`jiance-settings`）。
 *
 * 覆盖模式写入 `{ state: { values }, version: 0 }`；合并模式读取既有快照后覆盖指定键
 * （无既有快照时以给定键初始化）。
 */
export async function seedSettings(
  page: Page,
  values: Record<string, string>,
  options: SeedSettingsOptions = {},
): Promise<void> {
  await page.evaluate(
    ({ values, merge }) => {
      if (merge) {
        const saved = localStorage.getItem('jiance-settings');
        const parsed = saved ? JSON.parse(saved) : { state: { values: {} }, version: 0 };
        parsed.state = parsed.state || {};
        parsed.state.values = parsed.state.values || {};
        Object.assign(parsed.state.values, values);
        localStorage.setItem('jiance-settings', JSON.stringify(parsed));
        return;
      }
      localStorage.setItem('jiance-settings', JSON.stringify({ state: { values }, version: 0 }));
    },
    { values, merge: options.merge ?? false },
  );
}

/**
 * 预置卷阅读记录（`jiance-progress`）。
 *
 * 在既有进度映射上合并给定条目；键为卷 id（数字或字符串均可）。`lastPage` 缺省 1、
 * `lastViewedAt` 缺省当前时间，`finished` 仅在显式给出时写入。
 */
export async function seedProgress(
  page: Page,
  entries: Record<string | number, ProgressEntry>,
): Promise<void> {
  await page.evaluate((input) => {
    const saved = localStorage.getItem('jiance-progress');
    const map = saved ? JSON.parse(saved) : {};
    for (const [id, entry] of Object.entries(input)) {
      const record: Record<string, unknown> = {
        lastPage: entry.lastPage ?? 1,
        title: entry.title,
        totalPages: entry.totalPages,
        lastViewedAt: entry.lastViewedAt ?? Date.now(),
      };
      if (entry.finished !== undefined) record.finished = entry.finished;
      map[String(id)] = record;
    }
    localStorage.setItem('jiance-progress', JSON.stringify(map));
  }, entries);
}

/**
 * 在页面脚本执行前注入库过滤查询（`jiance-library`）。
 *
 * 经 `addInitScript` 注入，首次画廊渲染即带过滤加载（用于确保目标卷缩略图从未被请求）。
 */
export async function seedLibraryFilter(page: Page, filterQuery: string): Promise<void> {
  await page.addInitScript((query) => {
    localStorage.setItem(
      'jiance-library',
      JSON.stringify({ state: { filterQuery: query }, version: 0 }),
    );
  }, filterQuery);
}
