/**
 * Copyright 2026 Arayuz
 * SPDX-License-Identifier: AGPL-3.0-only
 */

/**
 * 阅读器导航与卷取数助手。
 *
 * 能力：
 * - 打开首个画廊卷 / 指定卷阅读器 / 共享动图卷（各变体差异以参数表达，含 scroll 模式切换）
 * - 卷列表取数（分页 / 按根 / 全量）与「正常卷」过滤、挑选
 * - 共享卷与按页数挑选卷的解析（经特征表 / 单卷详情懒索引）
 *
 * 契约：
 * - 打开助手统一等待画廊卡片与阅读器信息按钮；`pager-label` 就绪与否由 `waitPagerLabel` 参数控制
 * - 列表取数一律经 `api.ts` 的域函数，不在用例内拼装 URL 或数据目录
 * - 「正常卷」口径 = 非失败且标题不以 `zzz_` 开头的素材卷前缀约定
 */
import type { APIRequestContext, Page } from '@playwright/test';
import { expect } from '@playwright/test';
import {
  BASE_URL,
  apiFromRequest,
  listVolumes as listVolumesPage,
  type ListVolumesQuery,
  type VolumeListPage,
  type VolumeRow,
} from '../core/api';
import { resolveSharedVolume } from '../data/pick';

/** 共享动图测试卷标题（3 页：anim.gif / anim.webp / static.gif） */
const ANIM_VOLUME_TITLE = 'zzz_anim_test';

export interface OpenReaderOptions {
  /** 是否等待 `pager-label` 就绪（默认 true；关闭后由调用方自行断言） */
  readonly waitPagerLabel?: boolean;
}

/**
 * 打开首个画廊卷进入阅读器，返回该卷 id。
 *
 * 流程：画廊加载 → 读首卡 `data-vol-id` → 双击进入 → 等待信息按钮标题就绪
 * （`waitPagerLabel` 为真时再等页码标签）。返回 id 由调用方按需使用。
 */
export async function openFirstVolume(page: Page, options: OpenReaderOptions = {}): Promise<number> {
  await page.goto('/');
  await page.waitForLoadState('networkidle');
  const cards = page.locator('[data-testid="volume-card"]');
  await cards.first().waitFor({ timeout: 10000 });
  const volumeId = Number(await cards.first().getAttribute('data-vol-id'));
  await cards.first().dblclick();
  await page.waitForLoadState('networkidle');
  await expect(page.locator('[data-testid="reader-info-btn"]')).toHaveAttribute('title', /.+/, { timeout: 5000 });
  if (options.waitPagerLabel ?? true) {
    await expect(page.locator('[data-testid="pager-label"]')).toBeVisible({ timeout: 3000 });
  }
  return volumeId;
}

/**
 * 打开指定卷的阅读器并等待就绪。
 *
 * 先加载画廊（保证卡片已渲染），再直达 `/read/<id>`；断言信息按钮标题等于 `title`，
 * `waitPagerLabel` 为真时再等页码标签。
 */
export async function openVolumeInReader(
  page: Page,
  volumeId: number,
  title: string,
  options: OpenReaderOptions = {},
): Promise<void> {
  await page.goto('/');
  await page.waitForLoadState('networkidle');
  await page.locator('[data-testid="volume-card"]').first().waitFor({ timeout: 10000 });
  await page.goto(`/read/${volumeId}`);
  await page.waitForLoadState('networkidle');
  await expect(page.locator('[data-testid="reader-info-btn"]')).toHaveAttribute('title', title, { timeout: 5000 });
  if (options.waitPagerLabel ?? true) {
    await expect(page.locator('[data-testid="pager-label"]')).toBeVisible({ timeout: 3000 });
  }
}

/** 打开共享动图测试卷（zzz_anim_test，默认 single 模式，第 1 页 = anim.gif） */
export async function openAnimVolume(page: Page, options: OpenReaderOptions = {}): Promise<void> {
  const vol = await resolveSharedVolume(page.request, ANIM_VOLUME_TITLE);
  await openVolumeInReader(page, vol.row.id, ANIM_VOLUME_TITLE, options);
}

/**
 * 打开动图卷并切到横向连页（scroll）模式。
 */
export async function openAnimVolumeScroll(page: Page): Promise<void> {
  await openAnimVolume(page);
  const displaySelect = page.locator('select').first();
  await expect(displaySelect).toBeVisible({ timeout: 3000 });
  await displaySelect.selectOption('scroll');
  await page.waitForTimeout(1000);
}

/** 卷列表查询（缺省 `per_page` 200，按根过滤时传 `root`） */
export function listVolumes(request: APIRequestContext, query: ListVolumesQuery = {}): Promise<VolumeListPage> {
  return listVolumesPage(apiFromRequest(request), query);
}

/** 卷列表首屏行（`listVolumes` 的 `items` 便捷取用） */
export async function listVolumeRows(request: APIRequestContext, query: ListVolumesQuery = {}): Promise<VolumeRow[]> {
  return (await listVolumes(request, query)).items;
}

/**
 * 按库根过滤列出卷：改数据用例只关心自己私有根内的卷，
 * 不依赖全库列表的相对位置（共享组根始终在库中）。
 */
export async function listVolumesByRoot(request: APIRequestContext, rootId: number): Promise<VolumeListPage> {
  return listVolumes(request, { root: rootId, per_page: 200 });
}

export interface ListGoodVolumesOptions {
  /** 最小页数（缺省不限制） */
  readonly minPages?: number;
  /** 结果为空时是否抛错（缺省 false） */
  readonly requireNonEmpty?: boolean;
}

/** 列出「正常卷」（非失败、非 `zzz_` 素材卷）；`minPages` 限定最小页数 */
export async function listGoodVolumes(
  request: APIRequestContext,
  options: ListGoodVolumesOptions = {},
): Promise<VolumeRow[]> {
  const goods = (await listVolumeRows(request)).filter(
    (v) =>
      !v.failed &&
      !v.display_title.startsWith('zzz_') &&
      (options.minPages === undefined || v.page_count >= options.minPages),
  );
  if (options.requireNonEmpty && goods.length === 0) {
    throw new Error('库中未找到正常卷（非失败且非 zzz_ 素材卷）');
  }
  return goods;
}

export interface PickGoodVolumeOptions {
  /** 最小页数（缺省 1） */
  readonly minPages?: number;
  /** 需排除的标题（如临时库根内的卷） */
  readonly excludeTitles?: readonly string[];
}

/** 从卷行中挑一个「正常卷」（非失败、非 `zzz_` 素材卷、不在排除标题内、页数达标） */
export function pickGoodVolume(
  vols: readonly VolumeRow[],
  options: PickGoodVolumeOptions = {},
): VolumeRow | undefined {
  const minPages = options.minPages ?? 1;
  const excluded = options.excludeTitles ?? [];
  return vols.find(
    (v) =>
      !v.failed &&
      !v.display_title.startsWith('zzz_') &&
      !excluded.includes(v.display_title) &&
      v.page_count >= minPages,
  );
}

export interface PickedSharedVolume {
  readonly id: number;
  readonly display_title: string;
  readonly page_count: number;
}

/** 解析指定共享卷，返回 id / 标题 / 特征表声明页数 */
export async function pickSharedVolume(
  request: APIRequestContext,
  title: string,
): Promise<PickedSharedVolume> {
  const vol = await resolveSharedVolume(request, title);
  return { id: vol.row.id, display_title: vol.spec.title, page_count: vol.spec.pageCount ?? 0 };
}

/**
 * 从卷列表中挑一个 `page_count >= minPages` 的卷，返回 id 与实际页数。
 *
 * 逐个单卷 GET 触发 `ensure_indexed` 懒索引，让 `page_count` 落库后再判断；
 * 全部卷都不满足时抛错。
 */
export async function pickVolumeWithPages(
  request: APIRequestContext,
  minPages: number,
): Promise<{ id: number; pageCount: number }> {
  for (const item of await listVolumeRows(request, { per_page: 50 })) {
    const getRes = await request.get(`${BASE_URL}/api/volumes/${item.id}`);
    if (!getRes.ok()) continue;
    const vol = await getRes.json();
    if (vol.page_count >= minPages) {
      return { id: vol.id, pageCount: vol.page_count };
    }
  }
  throw new Error(`No volume with page_count >= ${minPages} found in fixtures`);
}
