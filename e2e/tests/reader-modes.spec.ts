/**
 * Copyright 2026 Arayuz
 * SPDX-License-Identifier: AGPL-3.0-only
 */

/**
 * 阅读器显示模式 e2e
 *
 * 覆盖功能域：阅读器显示模式
 *
 * 关键点：
 * - 显示模式注册架构；双页跨页对齐；行填充行数清洗与面积适配；行数经设置页配置后的本屏重建
 * - 选择器一律用 data-testid / 语义化 aria-label 定位，禁 class*= 模糊匹配（项目 skill project-rules §1.2）
 * - 前置：共享组根由 `ensureSharedRoots` 自愈注册；尺寸组卷由用例自造（area-fit 私有根）
 */
import {
  test,
  expect,
  ensureSharedRoots,
  resolveSharedVolume,
  openFirstVolume,
  openVolumeInReader,
  openAnimVolume,
  waitImageLoaded,
  seedSettings,
  collectPageErrors,
  createPrivateRoot,
  cleanupPrivateRoot,
  cleanupAllPrivateRoots,
  assertNoStrayRoots,
  startScrollTransitionProbe,
  stopScrollTransitionProbe,
  routeTransientFailure,
  type ScrollTransitionSample,
  BASE_URL,
  type APIRequestContext,
  type Page,
  type PrivateRoot,
} from '../fixtures';
import { buildAreaFitZip } from '../fixtures/data/builders';

/** 样本里「页码仍是旧页、且本屏已冻结」的那一段：换屏过渡期（本屏全部页对象处于冻结） */
function transitionSamples(samples: ScrollTransitionSample[], oldLabel: RegExp): ScrollTransitionSample[] {
  return samples.filter((s) => oldLabel.test(s.label) && s.frozenCount > 0);
}

/** 样本里页码标签首次变为目标页的下标（无则 -1） */
function firstSampleOfPage(samples: ScrollTransitionSample[], target: RegExp): number {
  return samples.findIndex((s) => target.test(s.label));
}

// 共享数据基线自愈：任何前序用例删光库根后，本文件用例开始前重建共享组根
test.beforeAll(async ({ request }) => {
  await ensureSharedRoots(request);
});

test.describe('Reader Display Mode Architecture', () => {
  test.beforeAll(async ({ request }) => {
    await ensureSharedRoots(request);
  });

  /**
   * 正常 - 阅读器显示页码标签
   * 场景：打开任一卷
   * 预期：pager-label 文本形如 "1 / N" 或 "1-N / N"
   * 覆盖：PagerNav 渲染、totalPages 落库后的格式化
   */
  test('正常 - 打开卷后应显示页码标签', async ({ page }) => {
    await openFirstVolume(page);

    const pageLabel = page.locator('[data-testid="pager-label"]');
    const text = await pageLabel.textContent();
    expect(text).toBeTruthy();
    expect(text).toMatch(/\d+\s*\/\s*\d+/);
  });

  /**
   * 正常 - ArrowRight/ArrowLeft 翻页
   * 场景：多页卷（fixtures 默认有 3 张 png 的 sample-folder 排第一）
   * 预期：初次 1/N → ArrowRight → 2/N → ArrowLeft → 1/N
   * 覆盖：ReaderView 的 keyboard handler + SingleMode 的 goToPage 及其派生的 nextPage/prevPage
   */
  test('正常 - ArrowRight/ArrowLeft 应能翻页', async ({ page }) => {
    await openFirstVolume(page);

    const pageLabel = page.locator('[data-testid="pager-label"]');
    await expect(pageLabel).toBeVisible({ timeout: 3000 });

    const initialText = (await pageLabel.textContent()) || '';
    const match = initialText.match(/(\d+)\s*\/\s*(\d+)/);
    expect(match).toBeTruthy();
    const initialPage = parseInt(match![1]!);
    const totalPages = parseInt(match![2]!);
    expect(initialPage).toBe(1);

    if (totalPages > 1) {
      await page.keyboard.press('ArrowRight');
      await page.waitForTimeout(300);
      const afterArrowRight = (await pageLabel.textContent()) || '';
      const rightMatch = afterArrowRight.match(/(\d+)\s*\/\s*(\d+)/);
      expect(rightMatch).toBeTruthy();
      expect(parseInt(rightMatch![1]!)).toBe(2);

      await page.keyboard.press('ArrowLeft');
      await page.waitForTimeout(300);
      const afterArrowLeft = (await pageLabel.textContent()) || '';
      const leftMatch = afterArrowLeft.match(/(\d+)\s*\/\s*(\d+)/);
      expect(leftMatch).toBeTruthy();
      expect(parseInt(leftMatch![1]!)).toBe(1);
    }
  });

  /**
   * 正常 - 切到 scroll 显示模式
   * 场景：ReaderChrome 第一个 select 选 "scroll"
   * 预期：模式切换后 pager-label 仍显示数字（scroll 仍要展示页码）
   * 覆盖：displayMode setting 即时生效、ScrollMode 注册的 supportedZoomModes 过滤
   */
  test('正常 - 切到 scroll 显示模式后应仍显示页码', async ({ page }) => {
    await openFirstVolume(page);

    const displaySelect = page.locator('select').first();
    await expect(displaySelect).toBeVisible({ timeout: 3000 });

    await displaySelect.selectOption('scroll');
    await page.waitForTimeout(500);

    const pageLabel = page.locator('[data-testid="pager-label"]');
    await expect(pageLabel).toBeVisible({ timeout: 3000 });
    const text = await pageLabel.textContent();
    expect(text).toMatch(/\d+\s*\/\s*\d+/);
  });

  /**
   * 正常 - 切到 row_fill 显示模式
   * 场景：ReaderChrome 第一个 select 选 "row_fill"
   * 预期：pager-label 仍可见且格式正确
   * 覆盖：RowFillMode 注册 / 行数参数默认 3
   */
  test('正常 - 切到 row_fill 显示模式后应仍显示页码', async ({ page }) => {
    await openFirstVolume(page);

    const displaySelect = page.locator('select').first();
    await expect(displaySelect).toBeVisible({ timeout: 3000 });

    await displaySelect.selectOption('row_fill');
    await page.waitForTimeout(500);

    const pageLabel = page.locator('[data-testid="pager-label"]');
    await expect(pageLabel).toBeVisible({ timeout: 3000 });
    const text = await pageLabel.textContent();
    expect(text).toMatch(/\d+\s*\/\s*\d+/);
  });

  /**
   * 正常 - double 模式下显示双页并翻页
   * 场景：ReaderChrome 第一个 select 选 "double"
   * 预期：displayMode 变为 double，pager-label 仍在，ArrowRight 可翻页
   * 覆盖：DoubleMode 渲染 + 导航
   */
  test('正常 - double 模式应显示双页并支持翻页', async ({ page }) => {
    await openFirstVolume(page);

    const displaySelect = page.locator('select').first();
    await displaySelect.selectOption('double');
    await expect(displaySelect).toHaveValue('double');

    const pageLabel = page.locator('[data-testid="pager-label"]');
    await expect(pageLabel).toBeVisible({ timeout: 3000 });
    const initialText = (await pageLabel.textContent()) || '';
    expect(initialText).toMatch(/\d+\s*\/\s*\d+/);

    await page.keyboard.press('ArrowRight');
    await page.waitForTimeout(500);
    const nextText = (await pageLabel.textContent()) || '';
    expect(nextText).not.toBe(initialText);
  });

  /**
   * 正常 - scroll 模式下 ArrowRight 翻页
   * 场景：先切到 scroll，再按 ArrowRight
   * 预期：pager-label 变为 "2 / N"（多页卷时）
   * 覆盖：ScrollMode 自身的键盘 / scrollToPage 路径
   */
  test('正常 - scroll 模式下按 ArrowRight 应翻页', async ({ page }) => {
    await openFirstVolume(page);

    const displaySelect = page.locator('select').first();
    await displaySelect.selectOption('scroll');
    await page.waitForTimeout(500);

    const pageLabel = page.locator('[data-testid="pager-label"]');
    await expect(pageLabel).toBeVisible({ timeout: 3000 });
    const initialText = (await pageLabel.textContent()) || '';
    const match = initialText.match(/(\d+)\s*\/\s*(\d+)/);
    expect(match).toBeTruthy();
    const totalPages = parseInt(match![2]!);

    if (totalPages > 1) {
      await page.keyboard.press('ArrowRight');
      await page.waitForTimeout(500);
      const text = (await pageLabel.textContent()) || '';
      expect(text).toMatch(/2\s*\/\s*\d+/);
    }
  });

  /**
   * 正常 - scroll 模式切出时中心页已居中，无初始滑入动画
   * 场景：切到 scroll 后 50ms 内测量中心 cell 水平中心
   * 预期：中心 cell 水平中心与容器水平中心偏差 < 2px
   * 覆盖：ScrollMode 首次渲染 useLayoutEffect 同步测量视口
   */
  test('正常 - 切到 scroll 模式时中心页应已居中', async ({ page }) => {
    await openFirstVolume(page);

    const displaySelect = page.locator('select').first();
    await displaySelect.selectOption('scroll');
    await page.waitForTimeout(50);

    const containerBox = await page.locator('[class*="pageContainer"]').boundingBox();
    const centerBox = await page.locator('[data-testid="scroll-center-cell"]').boundingBox();
    expect(containerBox).toBeTruthy();
    expect(centerBox).toBeTruthy();

    const containerCenterX = containerBox!.x + containerBox!.width / 2;
    const centerCellCenterX = centerBox!.x + centerBox!.width / 2;
    expect(Math.abs(containerCenterX - centerCellCenterX)).toBeLessThan(2);
  });

  /**
   * 正常 - scroll 模式中心页按图片真实尺寸 fit_window 渲染，侧页保持槽位尺寸
   * 场景：切到 scroll，等图片加载后测量中心 cell 与侧页 cell
   * 预期：中心 cell 尺寸 = fitWindowSize(vw, vh, 100, 150)；侧页尺寸 = getCellSize(vw, vh, 1) 且小于中心
   * 覆盖：ScrollMode 中心页 fit_window、侧页槽位不变
   */
  test('正常 - scroll 模式中心页应按图片尺寸适配而侧页保持槽位尺寸', async ({ page }) => {
    await openFirstVolume(page);

    const displaySelect = page.locator('select').first();
    await displaySelect.selectOption('scroll');
    await page.waitForTimeout(500);

    const centerCell = page.locator('[data-testid="scroll-center-cell"]');
    const sideCell = page.locator('[data-testid="scroll-side-cell"]:has(img)').first();
    await expect(centerCell).toBeVisible({ timeout: 3000 });
    await expect(sideCell).toBeVisible({ timeout: 3000 });

    // 等待中心图加载完成（naturalWidth 已知后尺寸才会变成 fit_window）
    await waitImageLoaded(centerCell.locator('img'));
    await page.waitForTimeout(200);

    const containerBox = await page.locator('[class*="pageContainer"]').boundingBox();
    expect(containerBox).toBeTruthy();
    const vw = containerBox!.width;
    const vh = containerBox!.height;

    // fixture 图片尺寸 100x150；中心槽为浮点精确盒（盒 = 图，不取整）
    const scale = Math.min(vw / 100, vh / 150);
    const expectedCenterW = 100 * scale;
    const expectedCenterH = 150 * scale;

    const centerBox = await centerCell.boundingBox();
    expect(centerBox).toBeTruthy();
    expect(Math.abs(centerBox!.width - expectedCenterW)).toBeLessThanOrEqual(1);
    expect(Math.abs(centerBox!.height - expectedCenterH)).toBeLessThanOrEqual(1);

    const sideBox = await sideCell.boundingBox();
    expect(sideBox).toBeTruthy();
    expect(sideBox!.width).toBeLessThan(centerBox!.width);
    expect(sideBox!.height).toBeLessThan(centerBox!.height);
  });

  /**
   * 正常 - scroll 模式翻页后新中心页仍按 fit_window 渲染
   * 场景：在 scroll 模式按 ArrowRight
   * 预期：pager-label 变为 2/N，且新中心 cell 尺寸仍为 fitWindowSize(vw, vh, 100, 150)
   * 覆盖：ScrollMode 翻页后尺寸缓存复用
   */
  test('正常 - scroll 模式翻页后新中心页应保持适配尺寸', async ({ page }) => {
    await openFirstVolume(page);

    const displaySelect = page.locator('select').first();
    await displaySelect.selectOption('scroll');
    await page.waitForTimeout(500);

    const pageLabel = page.locator('[data-testid="pager-label"]');
    await expect(pageLabel).toBeVisible({ timeout: 3000 });
    const text = (await pageLabel.textContent()) || '';
    const match = text.match(/(\d+)\s*\/\s*(\d+)/);
    expect(match).toBeTruthy();
    const totalPages = parseInt(match![2]!);

    if (totalPages > 1) {
      await page.keyboard.press('ArrowRight');
      await page.waitForTimeout(600);

      const centerCell = page.locator('[data-testid="scroll-center-cell"]');
      await expect(centerCell).toBeVisible({ timeout: 3000 });
      await waitImageLoaded(centerCell.locator('img'));
      await page.waitForTimeout(200);

      const containerBox = await page.locator('[class*="pageContainer"]').boundingBox();
      expect(containerBox).toBeTruthy();
      const vw = containerBox!.width;
      const vh = containerBox!.height;

      // fixture 图片尺寸 100x150；中心槽为浮点精确盒（盒 = 图，不取整）
      const scale = Math.min(vw / 100, vh / 150);
      const expectedCenterW = 100 * scale;
      const expectedCenterH = 150 * scale;

      const centerBox = await centerCell.boundingBox();
      expect(centerBox).toBeTruthy();
      expect(Math.abs(centerBox!.width - expectedCenterW)).toBeLessThanOrEqual(1);
      expect(Math.abs(centerBox!.height - expectedCenterH)).toBeLessThanOrEqual(1);
    }
  });

  /**
   * 正常 - row_fill 模式可加载
   * 场景：切到 row_fill，pager-label 仍存在
   * 预期：pager-label 匹配数字格式
   * 覆盖：RowFillMode 自身 / 前端布局计算不阻塞前端
   */
  test('正常 - 切到 row_fill 模式后应显示页码', async ({ page }) => {
    await openFirstVolume(page);

    const displaySelect = page.locator('select').first();
    await displaySelect.selectOption('row_fill');
    await page.waitForTimeout(1000);

    const pageLabel = page.locator('[data-testid="pager-label"]');
    await expect(pageLabel).toBeVisible({ timeout: 5000 });
    const text = (await pageLabel.textContent()) || '';
    expect(text).toMatch(/\d+\s*\/\s*\d+/);
  });

  /**
   * 正常 - display mode 切换影响 zoom mode 可选项
   * 场景：single → 4 个 zoom options；scroll → 仅 fit_window
   * 预期：single 时 zoomSelect option 数 ≥ 4；scroll 时 ≤ 1
   * 覆盖：ReaderChrome 的 supportedZoomModes 过滤逻辑
   */
  test('正常 - 切换显示模式后 zoom 可选项应随模式过滤', async ({ page }) => {
    await openFirstVolume(page);

    const displaySelect = page.locator('select').first();
    const zoomSelect = page.locator('select').nth(1);

    await displaySelect.selectOption('single');
    await page.waitForTimeout(300);

    let zoomOptions = await zoomSelect.locator('option').allTextContents();
    expect(zoomOptions.length).toBeGreaterThanOrEqual(4);

    await displaySelect.selectOption('scroll');
    await page.waitForTimeout(500);

    zoomOptions = await zoomSelect.locator('option').allTextContents();
    expect(zoomOptions.length).toBeLessThanOrEqual(1);
  });

  /**
   * 正常 - single 模式下选 fit_width
   * 场景：切到 single + zoom_mode=fit_width
   * 预期：pager-label 仍可见、格式正确
   * 覆盖：zoom_mode setting 写入与回读
   */
  test('正常 - single 模式下选 fit_width 应正常显示页码', async ({ page }) => {
    await openFirstVolume(page);

    const displaySelect = page.locator('select').first();
    await displaySelect.selectOption('single');
    await page.waitForTimeout(300);

    const zoomSelect = page.locator('select').nth(1);
    await zoomSelect.selectOption('fit_width');
    await page.waitForTimeout(300);

    const pageLabel = page.locator('[data-testid="pager-label"]');
    await expect(pageLabel).toBeVisible({ timeout: 3000 });
    const text = (await pageLabel.textContent()) || '';
    expect(text).toMatch(/\d+\s*\/\s*\d+/);
  });

  /**
   * 正常 - 阅读器 Esc 退出后选中状态保留
   * 场景：打开阅读器，按 Esc 回画廊
   * 预期：第一张卡片 data-selected="true"
   * 覆盖：close() 路径下 selectedVolumeId 维持
   */
  test('正常 - 按 Esc 退出阅读器后应保持卷选中', async ({ page }) => {
    await openFirstVolume(page);

    await page.keyboard.press('Escape');
    await page.waitForLoadState('networkidle');

    const cards = page.locator('[data-testid="volume-card"]');
    await cards.first().waitFor({ timeout: 10000 });

    await expect(cards.first()).toHaveAttribute('data-selected', 'true', { timeout: 5000 });
  });
});

test.describe('SmartImage 保管复用（跨显示模式）', () => {
  test.beforeAll(async ({ request }) => {
    await ensureSharedRoots(request);
  });

  /**
   * 按页号统计页地址请求次数：注册路由后该页请求必经过路由（开启路由即禁用 HTTP 缓存，
   * 缓存命中不会掩盖重新取页），计数即真实取页次数。返回按页号取计数的函数。
   */
  async function countPageRequests(
    page: Page,
    volumeId: number,
    pageIndices: readonly number[],
  ): Promise<(index: number) => number> {
    const counts = new Map<number, number>(pageIndices.map((index) => [index, 0]));
    for (const index of pageIndices) {
      await page.route(
        (url) => url.pathname === `/api/volumes/${volumeId}/pages/${index}`,
        (route) => {
          counts.set(index, (counts.get(index) ?? 0) + 1);
          return route.continue();
        },
      );
    }
    return (index: number) => counts.get(index) ?? 0;
  }

  /**
   * 正常 - 同一页跨显示模式切换时应该复用已保管本体且该页请求次数不增加
   * 场景：sample-folder（3 页，100×150 PNG）single 模式打开第 1 页并加载完成，切到 double
   *       （第 1、2 页同屏）
   * 预期：第 1 页仍显示且请求次数不增加（复用已保管本体：字节地址不变）；对照项：第 2 页
   *       此前未显示，切换后作为自己取页加载（请求次数增加），其字节地址与第 1 页不同、
   *       显示内容等于 API 返回的第 2 页原图字节（未被当作第 1 页复用）
   * 覆盖：取用是标签查找的使用方（同标签组唯一本体，跨显示模式复用）；不同页标签不同，
   *       不互相复用
   */
  test('正常 - 同一页跨显示模式切换时应该复用已保管本体且该页请求次数不增加', async ({ page }) => {
    const vol = await resolveSharedVolume(page.request, 'sample-folder');
    const volumeId = vol.row.id;
    const pageRequests = await countPageRequests(page, volumeId, [0, 1]);

    await openVolumeInReader(page, volumeId, vol.spec.title);
    const singleImage = page.locator('[data-testid="smart-image"]');
    await expect(singleImage).toHaveCount(1, { timeout: 5000 });
    await expect(singleImage).toHaveAttribute('data-load-state', 'ready', { timeout: 5000 });
    const singleSrc = await singleImage.locator('img').getAttribute('src');
    expect(singleSrc, '单页模式应呈现第 1 页图片地址').not.toBeNull();
    const firstPageRequests = pageRequests(0);
    expect(firstPageRequests, '第 1 页打开时应取页').toBeGreaterThan(0);
    expect(pageRequests(1), '第 2 页未显示不应取页').toBe(0);

    // single → double：第 1 页仍显示，应复用已保管本体（同一字节地址）、不重新取页
    await page.locator('select').first().selectOption('double');
    await expect(page.locator('[data-testid="smart-image"]')).toHaveCount(2, { timeout: 5000 });
    await expect(page.locator('[data-testid="smart-image"][data-load-state="ready"]')).toHaveCount(2, {
      timeout: 5000,
    });
    expect(pageRequests(0), '切到双页后第 1 页仍显示，应复用本体、不重新取页').toBe(firstPageRequests);
    const doubleSrcs = await page
      .locator('[data-testid="smart-image"] img')
      .evaluateAll((images) => images.map((image) => image.getAttribute('src')));
    expect(doubleSrcs, '双页模式应同时呈现第 1、2 页且第 1 页沿用同一字节地址').toContain(singleSrc);

    // 对照（异常面）：第 2 页此前未显示，切换后应作为自己取页加载，而不是被当作第 1 页复用
    expect(pageRequests(1), '第 2 页此前未显示，切换后应作为自己取页').toBeGreaterThan(0);
    const otherSrc = doubleSrcs.find((src) => src !== singleSrc);
    expect(otherSrc, '第 2 页应有独立于第 1 页的字节地址（未被当作第 1 页复用）').toBeTruthy();
    const displayedBytes = await page
      .locator(`[data-testid="smart-image"] img[src="${otherSrc!}"]`)
      .evaluate(async (element) => {
        const response = await fetch((element as HTMLImageElement).src);
        return Array.from(new Uint8Array(await response.arrayBuffer()));
      });
    const apiBytes = await (await page.request.get(`${BASE_URL}/api/volumes/${volumeId}/pages/1`)).body();
    expect(Buffer.from(displayedBytes).equals(apiBytes), '第 2 页显示内容应与其原图字节一致').toBe(true);
  });
});

test.describe('Double mode spread alignment', () => {
  test.beforeAll(async ({ request }) => {
    await ensureSharedRoots(request);
  });

  /**
   * 正常 - 奇数页总卷最后一跨应显示空白占位
   * 场景：3 页卷（zzz_anim_test）double 模式跳转到第 3 页（最后一跨）
   * 预期：最后一跨仅渲染左页 1 张图片，右 dock 为空白占位（无 img）
   * 覆盖：DoubleMode 末跨 hasRight=false → rightBlank 占位渲染
   */
  test('正常 - 奇数页总卷最后一跨应显示空白占位', async ({ page }) => {
    await openAnimVolume(page, { waitPagerLabel: false });

    await page.locator('select').first().selectOption('double');
    await expect(page.locator('select').first()).toHaveValue('double');

    // 跳转到第 3 页（最后一跨 [2,2]，奇数页无右页）
    const pageLabel = page.locator('[data-testid="pager-label"]');
    await expect(pageLabel).toBeVisible({ timeout: 3000 });
    await pageLabel.click();
    await page.locator('[data-testid="pager-input"]').fill('3');
    await page.locator('[data-testid="pager-input"]').press('Enter');
    await expect(pageLabel).toHaveText('3 / 3', { timeout: 3000 });

    // 最后一跨只渲染左页 1 张图片（右 dock 空白占位，不渲染 img）
    await expect(page.locator('[data-testid="reader-view"] img')).toHaveCount(1, { timeout: 3000 });
  });
});

test.describe('Row fill rows sanitize', () => {
  test.beforeAll(async ({ request }) => {
    await ensureSharedRoots(request);
  });

  /**
   * 异常 - row_fill 行数超出 1-10 范围应被钳位
   * 场景：localStorage 预置 row_fill.rows=999（schema min=1 max=10）
   * 预期：sanitizeValues 钳位为 10 → row_fill 布局正常渲染、无 JS 错误；
   *       persist 写回钳位值 '10'
   * 覆盖：sanitizeValues number 越界钳位（row_fill rows 字段）
   */
  test('异常 - row_fill 行数超出 1-10 范围应被钳位', async ({ page }) => {
    const errors = collectPageErrors(page);

    await page.goto('/');
    await page.waitForLoadState('networkidle');
    await seedSettings(page, { 'row_fill.rows': '999' });
    await page.reload({ waitUntil: 'networkidle' });

    const cards = page.locator('[data-testid="volume-card"]');
    await cards.first().waitFor({ timeout: 10000 });
    await cards.first().dblclick();
    await page.waitForLoadState('networkidle');
    await expect(page.locator('[data-testid="reader-info-btn"]')).toHaveAttribute('title', /.+/, { timeout: 5000 });

    await page.locator('select').first().selectOption('row_fill');
    await page.waitForTimeout(1500);

    // 钳位后行数 10 落在 schema 允许范围：布局正常渲染、无 JS 错误
    await expect(page.locator('[data-testid="pager-label"]')).toBeVisible({ timeout: 5000 });
    expect(errors).toEqual([]);

    // persist 已写回钳位值（999 → 10）
    await page.waitForTimeout(300);
    const savedRows = await page.evaluate(() => {
      const raw = localStorage.getItem('jiance-settings');
      if (!raw) return null;
      try {
        return JSON.parse(raw).state?.values?.['row_fill.rows'] ?? null;
      } catch {
        return null;
      }
    });
    expect(savedRows).toBe('10');
  });
});

test.describe('Row fill area-fit scaling', () => {
  // 素材写入本 describe 的私有根（用完删根）：早前实现的独立 library-root 常驻注册在
  // `.agent-workspace/libraries/` 下、describe 结束无清理，会泄漏到后续 spec 的收尾守卫
  //（`assertNoStrayRoots` / 每用例快照差分）；私有根为唯一合法姿态。
  const AREA_FIT_ROOT_NAME = 'priv-reader-modes__area-fit';
  const AREA_FIT_TITLE = 'area-fit';
  // 卷素材一律经私有根助手写入（自带 mtime 带与跨根唯一命名），无需要用例直接落盘
  let ctx: APIRequestContext;
  let areaFitRoot: PrivateRoot;

  test.beforeAll(async ({ playwright }) => {
    // `request` 夹具不可在 beforeAll 复用 → 私有根走独立请求上下文
    ctx = await playwright.request.newContext({ baseURL: BASE_URL });
    await ensureSharedRoots(ctx);
    areaFitRoot = await createPrivateRoot(ctx, AREA_FIT_ROOT_NAME);
    areaFitRoot.addZipVolume(AREA_FIT_TITLE, { bytes: buildAreaFitZip() });
    await areaFitRoot.sync();
  });

  test.afterAll(async () => {
    await cleanupPrivateRoot(ctx, areaFitRoot);
    // 兜底清理本进程其余私有根 + 校验无残留（与共享根白名单对照）
    await cleanupAllPrivateRoots(ctx);
    await assertNoStrayRoots(ctx);
    await ctx.dispose();
  });

  /**
   * 打开 area-fit 卷并切到 row_fill 模式：
   * - 视口固定 1280×720（页面容器 ≈ 1230×720，侧边栏 50px），rows=3 → rowHeight=240
   * - 断言界面行内容 = [[0,1],[2,3,4,5]]：两张 600×200（宽高比 3）图按行高放不下、
   *   面积放大并入本行（前端行填充面积分支）→ 该行按行高显示超宽
   *   （6×240=1440 > 1230）
   * - 等待全部 6 页加载完成 + 行缩放防抖输出定格
   */
  async function openAreaFitVolumeRowFill(page: Page) {
    await page.setViewportSize({ width: 1280, height: 720 });
    await page.goto('/');
    await page.waitForLoadState('networkidle');
    await page.locator('[data-testid="volume-card"]').first().waitFor({ timeout: 10000 });
    // 卷行按根过滤解析（不依赖列表位置与全局标题唯一性）
    const volId = (await areaFitRoot.resolveVolume(AREA_FIT_TITLE)).id;
    await page.goto(`/read/${volId}`);
    await page.waitForLoadState('networkidle');
    await expect(page.locator('[data-testid="reader-info-btn"]')).toHaveAttribute('title', AREA_FIT_TITLE, { timeout: 5000 });

    const displaySelect = page.locator('select').first();
    await expect(displaySelect).toBeVisible({ timeout: 3000 });
    await displaySelect.selectOption('row_fill');
    // 界面行即布局结果：面积放大场景确认——两张宽图（600×200）并入首行
    const rowsLocator = page.locator('[data-testid="row-fill-row"]');
    await expect(rowsLocator).toHaveCount(2, { timeout: 10000 });
    const rows = await rowsLocator.evaluateAll((els) =>
      els.map((el) =>
        [...el.querySelectorAll('[data-testid="row-fill-page"]')].map((p) => Number(p.getAttribute('data-page'))),
      ),
    );
    expect(rows).toEqual([[0, 1], [2, 3, 4, 5]]);

    await expect(page.locator('[data-testid="smart-image"][data-kind="static"]')).toHaveCount(6, { timeout: 10000 });
    // 等待行缩放防抖（150ms）输出定格
    await page.waitForTimeout(500);
  }

  /**
   * 正常 - 超宽行图片应按行级缩放渲染并垂直居中
   * 场景：area-fit 卷 row_fill 模式（首行 = [0,1] 两张 600×200，sumAspect=6，
   *       rowHeight×6=1440 > 容器宽 → 超宽行）
   * 预期：首行按 scaledH = 容器宽 / 6 缩放渲染——图片实际渲染高度 = scaledH < 行高，
   *       且行内垂直居中（顶部偏移 ≈ (行高 - 图片高) / 2）
   * 覆盖：RowFillMode 超宽行检测（rowHeight × Σ(w/h) > 容器宽）+ scaledH 缩放 +
   *       align-items: center 垂直居中
   */
  test('正常 - 超宽行图片应按行级缩放渲染并垂直居中', async ({ page }) => {
    await openAreaFitVolumeRowFill(page);

    const container = page.locator('[data-testid="row-fill-container"]');
    const probe = await container.evaluate((el: HTMLElement) => ({ width: el.clientWidth, height: el.clientHeight }));
    const rowHeight = probe.height / 3;
    // 首行两张 600×200（宽高比 3）：sumAspect = 6
    const expectedScaledH = probe.width / 6;
    expect(expectedScaledH).toBeLessThan(rowHeight);

    const rows = page.locator('[data-testid="row-fill-row"]');
    await expect(rows).toHaveCount(2, { timeout: 5000 });
    const firstRow = rows.nth(0);
    const firstRowBox = await firstRow.boundingBox();
    expect(firstRowBox).toBeTruthy();
    const firstRowPages = firstRow.locator('[data-testid="row-fill-page"]');
    await expect(firstRowPages).toHaveCount(2, { timeout: 5000 });

    // 缩放定格：等待首行图片渲染高度收敛到 scaledH（< 行高）
    await expect.poll(async () => {
      const box = await firstRowPages.first().locator('img').boundingBox();
      return box ? box.height : 0;
    }, { timeout: 5000 }).toBeLessThan(rowHeight);

    for (let i = 0; i < 2; i++) {
      const img = firstRowPages.nth(i).locator('img');
      const box = await img.boundingBox();
      expect(box).toBeTruthy();
      // 图片实际渲染高度 = scaledH（< 行高）
      expect(Math.abs(box!.height - expectedScaledH)).toBeLessThanOrEqual(2);
      expect(box!.height).toBeLessThan(rowHeight);
      // 垂直居中：顶部偏移 ≈ (行高 - 图片高) / 2
      const offset = box!.y - firstRowBox!.y;
      expect(Math.abs(offset - (rowHeight - box!.height) / 2)).toBeLessThanOrEqual(1.5);
    }
  });

  /**
   * 异常 - 非超宽行图片应撑满行高且无垂直偏移（对照）
   * 场景：同一布局第二行 = [2,3,4,5] 四张 50×200（宽高比 0.25，sumAspect=1，
   *       rowHeight×1=240 ≤ 容器宽 → 非超宽行）
   * 预期：图片渲染高度 == 行高（撑满），行内无垂直偏移（顶部与行顶对齐）
   * 覆盖：非缩放行保持原行为（图片撑满行高）——缩放渲染仅作用于超宽行
   */
  test('异常 - 非超宽行图片应撑满行高且无垂直偏移', async ({ page }) => {
    await openAreaFitVolumeRowFill(page);

    const container = page.locator('[data-testid="row-fill-container"]');
    const probe = await container.evaluate((el: HTMLElement) => ({ width: el.clientWidth, height: el.clientHeight }));
    const rowHeight = probe.height / 3;

    const rows = page.locator('[data-testid="row-fill-row"]');
    await expect(rows).toHaveCount(2, { timeout: 5000 });
    const secondRow = rows.nth(1);
    const secondRowBox = await secondRow.boundingBox();
    expect(secondRowBox).toBeTruthy();
    const secondRowPages = secondRow.locator('[data-testid="row-fill-page"]');
    await expect(secondRowPages).toHaveCount(4, { timeout: 5000 });

    for (let i = 0; i < 4; i++) {
      const img = secondRowPages.nth(i).locator('img');
      await expect(img).toBeVisible({ timeout: 5000 });
      const box = await img.boundingBox();
      expect(box).toBeTruthy();
      // 图片撑满行高：渲染高度 == 行高
      expect(Math.abs(box!.height - rowHeight)).toBeLessThanOrEqual(1.5);
      // 无垂直偏移：顶部与行顶对齐
      expect(Math.abs(box!.y - secondRowBox!.y)).toBeLessThanOrEqual(1.5);
    }
  });

  /**
   * 正常 - 缓存场景下超宽行首帧显示即应为缩放高度（无撑满行高的中间帧）
   * 场景：area-fit 卷 row_fill 模式已加载完成（图片在浏览器缓存中），reload 重进后
   *       图片快速加载（无网络延迟叠加），rAF 轮询首行首图渲染高度
   * 预期：行缩放状态确定前该行图片隐藏（未计算 → 高度 0），状态确定后按最终高度
   *       （scaledH）一次显示——首非 0 采样即 ≈ scaledH，全程无「先撑满行高
   *       （rowHeight）后缩放（scaledH）」的中间帧跳变
   * 覆盖：行图片可见性与行缩放状态绑定（rowScale 未收录 → 隐藏；写入后一次显示）——
   *       缓存场景不再闪现 240px 撑满帧
   */
  test('正常 - 缓存场景下超宽行首帧显示应为缩放高度（无撑满帧）', async ({ page }) => {
    await openAreaFitVolumeRowFill(page);

    // reload 重进：图片从缓存快速加载。若行图片在缩放状态确定前可见，
    // 会闪现「撑满行高 → 缩放」的中间帧。rAF 轮询从布局渲染后立即开始，
    // 全程采样首行首图渲染高度。
    await page.reload();
    await expect(page.locator('[data-testid="reader-info-btn"]')).toHaveAttribute('title', AREA_FIT_TITLE, { timeout: 5000 });
    await expect(page.locator('[data-testid="row-fill-row"]')).toHaveCount(2, { timeout: 8000 });

    const container = page.locator('[data-testid="row-fill-container"]');
    const probe = await container.evaluate((el: HTMLElement) => ({ width: el.clientWidth, height: el.clientHeight }));
    const rowHeight = probe.height / 3;
    // 首行两张 600×200（宽高比 3）：sumAspect = 6
    const expectedScaledH = probe.width / 6;
    expect(expectedScaledH).toBeLessThan(rowHeight);

    // rAF 轮询首行首图 offsetHeight：记录首非 0 采样与全部采样序列；
    // 收敛 = 首非 0 采样已稳定且落在缩放高度附近（连续 5 帧）
    const { firstNonZero, samples } = await page.evaluate((expected) => {
      return new Promise<{ firstNonZero: number; samples: number[] }>((resolve) => {
        const samples: number[] = [];
        let firstNonZero = 0;
        let stable = 0;
        const deadline = performance.now() + 8000;
        const tick = () => {
          const row = document.querySelector('[data-testid="row-fill-row"]');
          const img = row ? row.querySelector('img') : null;
          const h = img ? img.offsetHeight : 0;
          samples.push(h);
          if (h > 0 && firstNonZero === 0) firstNonZero = h;
          if (h > 0 && h === firstNonZero && Math.abs(h - expected) <= 2) {
            stable += 1;
            if (stable >= 5) {
              resolve({ firstNonZero, samples });
              return;
            }
          } else {
            stable = 0;
          }
          if (performance.now() > deadline) {
            resolve({ firstNonZero, samples });
            return;
          }
          requestAnimationFrame(tick);
        };
        requestAnimationFrame(tick);
      });
    }, expectedScaledH);

    // 首非 0 采样即最终缩放高度：无「先撑满行高（rowHeight）后缩放」的中间帧
    expect(Math.abs(firstNonZero - expectedScaledH)).toBeLessThanOrEqual(2);
    // 全部非 0 采样均收敛于缩放高度（无 rowHeight 撑满帧混入）
    const nonzero = samples.filter((h) => h > 0);
    expect(nonzero.length).toBeGreaterThan(0);
    for (const h of nonzero) {
      expect(Math.abs(h - expectedScaledH)).toBeLessThanOrEqual(2);
    }
  });

  /**
   * 正常 - 行间分隔线存在
   * 场景：area-fit 卷 row_fill 模式（非首行 .row 顶部有 3px 半透明白粗线）
   * 预期：非首行 computed box-shadow 非 none，y 偏移 -3px（行顶上方 3px 粗线），
   *       颜色为 rgba(255,255,255,0.16) 等价（rgb ≈ 255/255/255、alpha ≈ 0.16，
   *       容差内）
   * 覆盖：行间分隔线样式（非首行 box-shadow，3px 半透明白）生效
   */
  test('正常 - 非首行应显示行间分隔线', async ({ page }) => {
    await openAreaFitVolumeRowFill(page);

    const rows = page.locator('[data-testid="row-fill-row"]');
    await expect(rows).toHaveCount(2, { timeout: 5000 });

    // 非首行：box-shadow 非 none。Chrome 序列化形如
    // "rgba(255, 255, 255, 0.16) 0px -3px 0px"（颜色在前；偏移也可能在颜色前）——
    // 统一分别提取颜色与偏移
    const shadow = await rows.nth(1).evaluate((el) => getComputedStyle(el).boxShadow);
    expect(shadow).not.toBe('none');
    const colorMatch = shadow.match(/rgba?\(\s*(\d+(?:\.\d+)?)\s*,\s*(\d+(?:\.\d+)?)\s*,\s*(\d+(?:\.\d+)?)\s*(?:,\s*([\d.]+))?\s*\)/);
    expect(colorMatch).toBeTruthy();
    const parts = {
      r: Number(colorMatch![1]),
      g: Number(colorMatch![2]),
      b: Number(colorMatch![3]),
      a: colorMatch![4] === undefined ? 1 : Number(colorMatch![4]),
    };
    const offsetMatch = shadow.match(/(-?\d+(?:\.\d+)?)px\s+(-?\d+(?:\.\d+)?)px/);
    expect(offsetMatch).toBeTruthy();
    // 3px 白粗线：x 偏移 0、y 偏移 -3（行顶上方）、rgb ≈ 255/255/255、alpha ≈ 0.16
    expect(Math.abs(Number(offsetMatch![1]) - 0)).toBeLessThanOrEqual(0.5);
    expect(Math.abs(Number(offsetMatch![2]) - (-3))).toBeLessThanOrEqual(0.5);
    expect(Math.abs(parts.r - 255)).toBeLessThanOrEqual(2);
    expect(Math.abs(parts.g - 255)).toBeLessThanOrEqual(2);
    expect(Math.abs(parts.b - 255)).toBeLessThanOrEqual(2);
    expect(Math.abs(parts.a - 0.16)).toBeLessThanOrEqual(0.02);
  });

  /**
   * 异常 - 首行无顶部分隔线且分隔线不影响图片渲染
   * 场景：area-fit 卷 row_fill 模式（首行无 box-shadow；非首行 box-shadow 仅作装饰）
   * 预期：首行 box-shadow = none；首行图片缩放高度 ≈ scaledH（~205）、
   *       次行图片撑满行高 ≈ rowHeight（~240）且无垂直偏移
   * 覆盖：首行无顶部分隔线 + 分隔线不改变图片渲染尺寸/位置计算
   */
  test('异常 - 首行应无顶部分隔线且分隔线不影响图片渲染', async ({ page }) => {
    await openAreaFitVolumeRowFill(page);

    const container = page.locator('[data-testid="row-fill-container"]');
    const probe = await container.evaluate((el: HTMLElement) => ({ width: el.clientWidth, height: el.clientHeight }));
    const rowHeight = probe.height / 3;
    // 首行两张 600×200（宽高比 3）：sumAspect = 6
    const expectedScaledH = probe.width / 6;
    expect(expectedScaledH).toBeLessThan(rowHeight);

    const rows = page.locator('[data-testid="row-fill-row"]');
    await expect(rows).toHaveCount(2, { timeout: 5000 });

    // 首行无顶部分隔线（box-shadow = none）
    const firstShadow = await rows.nth(0).evaluate((el) => getComputedStyle(el).boxShadow);
    expect(firstShadow).toBe('none');

    // 首行缩放高度 ~205 保持（分隔线不改变超宽行缩放渲染）
    const firstRowPages = rows.nth(0).locator('[data-testid="row-fill-page"]');
    await expect(firstRowPages).toHaveCount(2, { timeout: 5000 });
    await expect.poll(async () => {
      const box = await firstRowPages.first().locator('img').boundingBox();
      return box ? box.height : 0;
    }, { timeout: 5000 }).toBeLessThan(rowHeight);
    const firstImg = await firstRowPages.first().locator('img').boundingBox();
    expect(firstImg).toBeTruthy();
    expect(Math.abs(firstImg!.height - expectedScaledH)).toBeLessThanOrEqual(2);

    // 次行撑满 ~240 且无额外垂直偏移（box-shadow 不参与布局，行内图片位置不受影响）
    const secondRow = rows.nth(1);
    const secondRowBox = await secondRow.boundingBox();
    expect(secondRowBox).toBeTruthy();
    const secondImg = await secondRow.locator('[data-testid="row-fill-page"]').first().locator('img').boundingBox();
    expect(secondImg).toBeTruthy();
    expect(Math.abs(secondImg!.height - rowHeight)).toBeLessThanOrEqual(1.5);
    expect(Math.abs(secondImg!.y - secondRowBox!.y)).toBeLessThanOrEqual(1.5);
  });
});

test.describe('Row fill equivalence', () => {
  test.beforeAll(async ({ request }) => {
    await ensureSharedRoots(request);
  });

  /**
   * 以给定视口打开 sample-folder 并切到 row_fill，等首屏页对象落地。
   * 阅读区可用盒 = 视口宽 − 50px 侧边栏、视口高（布局按可用盒计算）。
   */
  async function openSampleRowFill(page: Page, viewport: { width: number; height: number }) {
    const vol = await resolveSharedVolume(page.request, 'sample-folder');
    await page.setViewportSize(viewport);
    await openVolumeInReader(page, vol.row.id, vol.row.display_title);
    await expect(page.locator('select').first()).toBeVisible({ timeout: 3000 });
    await page.locator('select').first().selectOption('row_fill');
    await expect(page.locator('[data-testid="row-fill-page"]').first()).toBeVisible({ timeout: 10000 });
  }

  /** 本屏行内容：每行的页号清单（DOM 顺序） */
  async function readRows(page: Page): Promise<number[][]> {
    return page.locator('[data-testid="row-fill-row"]').evaluateAll((els) =>
      els.map((el) =>
        [...el.querySelectorAll('[data-testid="row-fill-page"]')].map((p) => Number(p.getAttribute('data-page'))),
      ),
    );
  }

  /**
   * 正常 - 行填充在 sample-folder 与可用盒 250×450 下应该首行含 3 页
   * 场景：sample-folder（3 张 100×150 png，宽高比 2/3）以视口 300×450 打开行填充
   *       （阅读区 = 250×450，rows=3 → rowHeight=150：前两张占 200，
   *       第三张 200+100=300>250 按行高放不下）
   * 预期：面积判断 fit_h=250/2=125 → area_new=125×250=31250 > area_cur=150×200=30000
   *       → 第三张并入第一行：首行页号为 [0,1,2]
   * 覆盖：docs/显示模式.md 行填充「布局由前端按视口与行数计算」的面积判断分支（放入并结束本行）
   */
  test('正常 - 行填充在 sample-folder 与可用盒 250×450 下应该首行含 3 页', async ({ page }) => {
    await openSampleRowFill(page, { width: 300, height: 450 });
    expect(await readRows(page)).toEqual([[0, 1, 2]]);
  });

  /**
   * 异常 - 行填充在 sample-folder 与可用盒 200×450 下应该首行 2 页且第二行 1 页
   * 场景：视口 250×450（阅读区 = 200×450，rows=3 → rowHeight=150）：
   *       前两张恰好铺满 200，第三张 200+100=300>200 放不下
   * 预期：面积判断 fit_h=200/2=100 → area_new=100×200=20000 < area_cur=150×200=30000
   *       → 不并入：首行 [0,1]、第二行 [2]（行空强塞）
   * 覆盖：面积判断不通过时行结束、页进下一行
   */
  test('异常 - 行填充在 sample-folder 与可用盒 200×450 下应该首行 2 页且第二行 1 页', async ({ page }) => {
    await openSampleRowFill(page, { width: 250, height: 450 });
    expect(await readRows(page)).toEqual([[0, 1], [2]]);
  });
});

test.describe('Single mode zoom exact box', () => {
  test.beforeAll(async ({ request }) => {
    await ensureSharedRoots(request);
  });

  /**
   * 打开 single 模式并预置指定 zoom 模式：
   * seedSettings 覆写 reader.display_mode=single 与 reader.zoom_mode，reload 使预置生效，
   * 再打开首个卷（sample-folder，页图 100×150 PNG）并等页图出图。
   */
  async function openSingleZoom(page: Page, zoomMode: string): Promise<void> {
    await page.goto('/');
    await page.waitForLoadState('networkidle');
    await seedSettings(page, { 'reader.display_mode': 'single', 'reader.zoom_mode': zoomMode });
    await page.reload({ waitUntil: 'networkidle' });
    await openFirstVolume(page);

    const smartImage = page.locator('[data-testid="smart-image"]');
    await expect(smartImage).toHaveAttribute('data-kind', 'static', { timeout: 5000 });
    // data-load-state=ready 与 onLoad 加载完成事件属同一批提交：就绪即精确盒已布置
    await expect(smartImage).toHaveAttribute('data-load-state', 'ready', { timeout: 5000 });
    await waitImageLoaded(smartImage.locator('img'));
  }

  /** 量 single 模式可用盒与 SmartImage 精确盒（fixture 图片尺寸 100×150） */
  async function measureBoxes(
    page: Page,
  ): Promise<{ vw: number; vh: number; box: { width: number; height: number } }> {
    const containerBox = await page.locator('[class*="pageContainer"]').boundingBox();
    expect(containerBox).toBeTruthy();
    const imageBox = await page.locator('[data-testid="smart-image"]').boundingBox();
    expect(imageBox).toBeTruthy();
    return { vw: containerBox!.width, vh: containerBox!.height, box: imageBox! };
  }

  /**
   * 正常 - fit_window：SmartImage 盒 = 图片 100×150 按 min(vw/100, vh/150) 等比缩放
   * 场景：single 模式预置 reader.zoom_mode=fit_window，等页图出图
   * 预期：smart-image 渲染盒 = (100×scale, 150×scale)（浮点 ±1px）
   * 覆盖：精确盒模型下 fit_window 的 scale 定义（盒 = 图，无 letterbox 留白）
   */
  test('正常 - single fit_window 应渲染为等比缩放的精确盒', async ({ page }) => {
    await openSingleZoom(page, 'fit_window');

    const { vw, vh, box } = await measureBoxes(page);
    const scale = Math.min(vw / 100, vh / 150);
    expect(Math.abs(box.width - 100 * scale)).toBeLessThanOrEqual(1);
    expect(Math.abs(box.height - 150 * scale)).toBeLessThanOrEqual(1);
  });

  /**
   * 正常 - fit_width：盒宽 = 可用盒宽、盒高 = 盒宽 × (150/100)
   * 场景：single 模式预置 reader.zoom_mode=fit_width，等页图出图
   * 预期：smart-image 宽 = 容器宽（±1px）、高 = 宽×1.5（±1px），宽高比保持 100:150
   * 覆盖：fit_width 的 scale 定义（可用宽/自然宽，盒 = 图）
   */
  test('正常 - single fit_width 应撑满容器宽并按宽高比撑高', async ({ page }) => {
    await openSingleZoom(page, 'fit_width');

    const { vw, box } = await measureBoxes(page);
    expect(Math.abs(box.width - vw)).toBeLessThanOrEqual(1);
    expect(Math.abs(box.height - vw * 1.5)).toBeLessThanOrEqual(1);
    expect(Math.abs(box.width / box.height - 100 / 150)).toBeLessThanOrEqual(0.01);
  });

  /**
   * 正常 - fit_height：盒高 = 可用盒高、盒宽 = 盒高 × (100/150)
   * 场景：single 模式预置 reader.zoom_mode=fit_height，等页图出图
   * 预期：smart-image 高 = 容器高（±1px）、宽 = 高×(100/150)（±1px）
   * 覆盖：fit_height 的 scale 定义（可用高/自然高，盒 = 图）
   */
  test('正常 - single fit_height 应撑满容器高并按宽高比撑宽', async ({ page }) => {
    await openSingleZoom(page, 'fit_height');

    const { vh, box } = await measureBoxes(page);
    expect(Math.abs(box.height - vh)).toBeLessThanOrEqual(1);
    expect(Math.abs(box.width - vh * (100 / 150))).toBeLessThanOrEqual(1);
  });

  /**
   * 正常 - original：盒 = 自然尺寸 100×150（scale=1），不随可用盒缩放
   * 场景：single 模式预置 reader.zoom_mode=original，等页图出图
   * 预期：smart-image 渲染盒 = 100×150（±1px），与容器尺寸无关
   * 覆盖：original 的 scale 定义（自然尺寸 1:1，超出可用盒部分裁切）
   */
  test('正常 - single original 应按自然尺寸 1:1 渲染', async ({ page }) => {
    await openSingleZoom(page, 'original');

    const { box } = await measureBoxes(page);
    expect(Math.abs(box.width - 100)).toBeLessThanOrEqual(1);
    expect(Math.abs(box.height - 150)).toBeLessThanOrEqual(1);
  });
});

test.describe('Row fill jump to page before screen start', () => {
  // 素材写入本 describe 的私有根（用完删根）：行填充的「本屏首端 > 0」需要一屏放不下的长卷，
  // 共享组卷（3-4 页）不满足；私有根为唯一合法姿态（见 project-rules §4）。
  const JUMP_ROOT_NAME = 'priv-reader-modes__rowfill-jump';
  const JUMP_TITLE = 'rowfill-jump';
  /** 卷页数：显著大于一屏可容纳页数，保证能出现「本屏首端 > 0」的屏 */
  const JUMP_PAGES = 60;
  let ctx: APIRequestContext;
  let jumpRoot: PrivateRoot;

  test.beforeAll(async ({ playwright }) => {
    // `request` 夹具不可在 beforeAll 复用 → 私有根走独立请求上下文
    ctx = await playwright.request.newContext({ baseURL: BASE_URL });
    await ensureSharedRoots(ctx);
    jumpRoot = await createPrivateRoot(ctx, JUMP_ROOT_NAME);
    jumpRoot.addFolderVolume(JUMP_TITLE, { pages: JUMP_PAGES });
    await jumpRoot.sync();
  });

  test.afterAll(async () => {
    await cleanupPrivateRoot(ctx, jumpRoot);
    // 兜底清理本进程其余私有根 + 校验无残留（与共享根白名单对照）
    await cleanupAllPrivateRoots(ctx);
    await assertNoStrayRoots(ctx);
    await ctx.dispose();
  });

  /** 打开私有长卷并切到 row_fill，等首屏布局落地（页码标签已带本卷总页数） */
  async function openJumpVolumeRowFill(page: Page) {
    await page.setViewportSize({ width: 1280, height: 720 });
    await page.goto('/');
    await page.waitForLoadState('networkidle');
    await page.locator('[data-testid="volume-card"]').first().waitFor({ timeout: 10000 });
    const volId = (await jumpRoot.resolveVolume(JUMP_TITLE)).id;
    await page.goto(`/read/${volId}`);
    await page.waitForLoadState('networkidle');
    await expect(page.locator('[data-testid="reader-info-btn"]')).toHaveAttribute('title', JUMP_TITLE, {
      timeout: 5000,
    });
    const displaySelect = page.locator('select').first();
    await expect(displaySelect).toBeVisible({ timeout: 3000 });
    await displaySelect.selectOption('row_fill');
    // 首屏布局落地：页码标签变为行填充的多页范围（`a-b / N`）且带本卷总页数
    await expect(page.locator('[data-testid="pager-label"]')).toHaveText(
      new RegExp(`^\\d+\\s*-\\s*\\d+\\s*/\\s*${JUMP_PAGES}$`),
      { timeout: 10000 },
    );
  }

  /** 读页码标签的 0-based 屏范围（标签形如 `a-b / N` 或 `a / N`） */
  async function readScreenRange(page: Page): Promise<{ start: number; end: number }> {
    const text = (await page.locator('[data-testid="pager-label"]').innerText()).trim();
    const m = text.match(/^(\d+)(?:-(\d+))?\s*\/\s*(\d+)$/);
    if (!m) throw new Error(`页码标签格式不符：${text}`);
    const start = Number(m[1]) - 1;
    return { start, end: (m[2] ? Number(m[2]) : Number(m[1])) - 1 };
  }

  /** 经页码内联编辑跳页（PagerNav → onGoTo → 阅读器 goToPage → 模式 goToPage），label 为 1-based 页码；
   *  跳页动作独占执行，等本屏范围真的换到新屏再返回（等待落地，不预设落点） */
  async function jumpToLabel(page: Page, label: number) {
    const before = await readScreenRange(page);
    await page.locator('[data-testid="pager-label"]').click();
    const input = page.locator('[data-testid="pager-input"]');
    await input.fill(String(label));
    await input.press('Enter');
    await page.locator('[data-testid="pager-label"]').waitFor({ timeout: 5000 });
    await expect
      .poll(async () => (await readScreenRange(page)).start, { timeout: 5000 })
      .not.toBe(before.start);
  }

  /**
   * 正常 - 行填充跳页到「本屏首端之前」的页应以该页为首端重建本屏
   * 场景：长卷行填充，先跳到前段得到「本屏首端 > 0」的屏，再跳页到该屏首端的前一页
   * 预期：新屏页码标签首端 = 跳转目标（目标页成为新屏**首端**）
   * 覆盖：goToPage 一律正向、以目标页起铺——不做「目标页在本屏首端之前 → 反向布局」的方向自判
   *      （若按反向布局，后端会「铺到目标页为止」，目标页成为新屏**末端**，跳页退化成往前翻一屏）
   */
  test('正常 - 跳页到本屏首端之前的页应以该页为首端重建本屏', async ({ page }) => {
    await openJumpVolumeRowFill(page);

    // 先跳到前段（不靠末页，保证该屏是整宽屏），得到「本屏首端 > 0」的屏
    const midLabel = Math.floor(JUMP_PAGES / 3) + 1;
    await jumpToLabel(page, midLabel);
    const mid = await readScreenRange(page);
    expect(mid.start).toBe(midLabel - 1);
    expect(mid.start).toBeGreaterThan(0);

    // 跳页到本屏首端的前一页：新屏应以该页为首端（旧实现下该页会变成新屏末端、整屏前移）
    const target = mid.start - 1;
    await jumpToLabel(page, target + 1);
    await expect
      .poll(async () => (await readScreenRange(page)).start, { timeout: 5000 })
      .toBe(target);
    const after = await readScreenRange(page);
    expect(after.start).toBe(target);
  });

  /**
   * 正常 - 行填充换屏应该只经批量取页接口、不发 /layout 请求
   * 场景：长卷行填充首屏就绪后开始监听请求，按 ArrowRight 换到下一屏
   * 预期：换屏期间发出至少一次批量取页（POST /pages），且没有任何 /layout 请求
   * 覆盖：docs/显示模式.md 行填充「按方向批量取页并在前端计算布局」的取图链路
   */
  test('正常 - 行填充换屏应该只经批量取页接口、不发 /layout 请求', async ({ page }) => {
    await openJumpVolumeRowFill(page);
    const before = await readScreenRange(page);

    const batchRequests: string[] = [];
    const layoutRequests: string[] = [];
    page.on('request', (r) => {
      const { pathname } = new URL(r.url());
      if (r.method() === 'POST' && pathname.endsWith('/pages')) batchRequests.push(pathname);
      if (pathname.endsWith('/layout')) layoutRequests.push(pathname);
    });

    await page.keyboard.press('ArrowRight');
    await expect
      .poll(async () => (await readScreenRange(page)).start, { timeout: 10000 })
      .not.toBe(before.start);

    expect(batchRequests.length, '换屏应经批量取页取图').toBeGreaterThan(0);
    expect(layoutRequests, '换屏不应请求已删除的布局接口').toEqual([]);
  });

  /**
   * 正常 - 行填充上一页应该精确回到上一屏
   * 场景：长卷行填充跳到中段得到屏 A，按 ArrowRight 到屏 B，再按 ArrowLeft
   * 预期：回到的屏页范围与 A 完全一致（反向布局铺到请求页前一页为止，不重不漏）
   * 覆盖：docs/显示模式.md 行填充「上一页 = 反向布局…精确回到上一屏」
   */
  test('正常 - 行填充上一页应该精确回到上一屏', async ({ page }) => {
    await openJumpVolumeRowFill(page);
    await jumpToLabel(page, Math.floor(JUMP_PAGES / 3) + 1);
    const screenA = await readScreenRange(page);
    expect(screenA.start).toBeGreaterThan(0);

    await page.keyboard.press('ArrowRight');
    await expect
      .poll(async () => (await readScreenRange(page)).start, { timeout: 10000 })
      .not.toBe(screenA.start);
    const screenB = await readScreenRange(page);
    expect(screenB.start, '下一页从本屏末端后一页起铺').toBe(screenA.end + 1);

    await page.keyboard.press('ArrowLeft');
    await expect.poll(async () => readScreenRange(page), { timeout: 10000 }).toEqual(screenA);
  });
});

test.describe('Row fill field rebuild and layout failure', () => {
  // 私有长卷（用完删根）：一屏放不下的页数才能观察「字段变化 → 本屏重建」的页范围变化
  const FIELD_ROOT_NAME = 'priv-reader-modes__rowfill-field';
  const FIELD_TITLE = 'rowfill-field';
  const FIELD_PAGES = 60;
  let ctx: APIRequestContext;
  let fieldRoot: PrivateRoot;

  test.beforeAll(async ({ playwright }) => {
    ctx = await playwright.request.newContext({ baseURL: BASE_URL });
    await ensureSharedRoots(ctx);
    fieldRoot = await createPrivateRoot(ctx, FIELD_ROOT_NAME);
    fieldRoot.addFolderVolume(FIELD_TITLE, { pages: FIELD_PAGES });
    await fieldRoot.sync();
  });

  test.afterAll(async () => {
    await cleanupPrivateRoot(ctx, fieldRoot);
    await cleanupAllPrivateRoots(ctx);
    await assertNoStrayRoots(ctx);
    await ctx.dispose();
  });

  /**
   * 打开私有长卷并切到 row_fill，等首屏布局落地。
   *
   * `rows` 给出时先经设置快照预置行数再进阅读器（进入阅读器前即生效）；
   * 视口缺省 1280×720。
   */
  async function openFieldVolumeRowFill(
    page: Page,
    options: { rows?: number; viewport?: { width: number; height: number } } = {},
  ) {
    await page.setViewportSize(options.viewport ?? { width: 1280, height: 720 });
    await page.goto('/');
    await page.waitForLoadState('networkidle');
    if (options.rows !== undefined) {
      await seedSettings(page, { 'row_fill.rows': String(options.rows) });
      await page.reload({ waitUntil: 'networkidle' });
    }
    await page.locator('[data-testid="volume-card"]').first().waitFor({ timeout: 10000 });
    const volId = (await fieldRoot.resolveVolume(FIELD_TITLE)).id;
    await page.goto(`/read/${volId}`);
    await page.waitForLoadState('networkidle');
    await expect(page.locator('[data-testid="reader-info-btn"]')).toHaveAttribute('title', FIELD_TITLE, {
      timeout: 5000,
    });
    const displaySelect = page.locator('select').first();
    await expect(displaySelect).toBeVisible({ timeout: 3000 });
    await displaySelect.selectOption('row_fill');
    await expect(page.locator('[data-testid="pager-label"]')).toHaveText(new RegExp(`/ ${FIELD_PAGES}$`), {
      timeout: 10000,
    });
    await expect(page.locator('[data-testid="row-fill-page"]').first()).toBeVisible({ timeout: 10000 });
  }

  /** 页码标签的 0-based 屏范围（标签形如 `a-b / N` 或 `a / N`） */
  async function readRange(page: Page): Promise<{ start: number; end: number }> {
    const text = (await page.locator('[data-testid="pager-label"]').innerText()).trim();
    const m = text.match(/^(\d+)(?:-(\d+))?\s*\/\s*(\d+)$/);
    if (!m) throw new Error(`页码标签格式不符：${text}`);
    return { start: Number(m[1]) - 1, end: (m[2] ? Number(m[2]) : Number(m[1])) - 1 };
  }

  /** 断言行填充本屏各行已可见（行缩放状态已确定：opacity 非 0） */
  async function expectRowsVisible(page: Page, count: number) {
    const rows = page.locator('[data-testid="row-fill-row"]');
    await expect(rows).toHaveCount(count, { timeout: 10000 });
    await expect
      .poll(async () => rows.evaluateAll((els) => els.map((el) => Number(getComputedStyle(el).opacity))), {
        timeout: 15000,
      })
      .toEqual(Array.from({ length: count }, () => 1));
  }

  /** 本屏行内容：每行的页号清单（DOM 顺序） */
  async function readRows(page: Page): Promise<number[][]> {
    return page.locator('[data-testid="row-fill-row"]').evaluateAll((els) =>
      els.map((el) =>
        [...el.querySelectorAll('[data-testid="row-fill-page"]')].map((p) => Number(p.getAttribute('data-page'))),
      ),
    );
  }

  /**
   * 断言本屏已按行数重建且内容自洽：行数 = expectedRowCount 且各行可见、每行非空；
   * 全屏页号从首行首页到末行末页严格连续递增（无缺页 / 无重复，行划分与页序一致）；
   * 页码标签恰为该范围（阅读区不空白）。
   */
  async function expectScreenBuilt(page: Page, expectedRowCount: number) {
    await expectRowsVisible(page, expectedRowCount);
    const rows = await readRows(page);
    expect(rows.length).toBe(expectedRowCount);
    for (const row of rows) expect(row.length, '每行非空').toBeGreaterThan(0);
    const flat = rows.flat();
    expect(flat.length).toBeGreaterThan(0);
    for (let i = 1; i < flat.length; i++) {
      expect(flat[i], `页号应连续（第 ${i} 项）`).toBe(flat[i - 1]! + 1);
    }
    await expect
      .poll(async () => readRange(page), { timeout: 10000 })
      .toEqual({ start: flat[0], end: flat[flat.length - 1] });
  }

  /**
   * 经设置页「行填充 → 行数」数字输入把行数改为 rows 并保存。
   * 保存即生效：设置面板关闭、阅读器以本屏首端重新布局。
   */
  async function setRowsViaSettings(page: Page, rows: number): Promise<void> {
    await page.locator('button[aria-label="设置"]').click();
    const input = page.getByLabel('行数');
    await expect(input).toBeVisible({ timeout: 5000 });
    await input.fill(String(rows));
    await page.getByRole('button', { name: '保存' }).click();
    // 保存后设置面板关闭（回到阅读器）
    await expect(input).not.toBeVisible({ timeout: 5000 });
  }

  /**
   * 正常 - 行填充经设置页调整行数后应该按新布局重建本屏
   * 场景：长卷切到 row_fill（行数 3），设置页「行填充 → 行数」改为 4 并保存，回到阅读器
   * 预期：保存后阅读器以本屏首端重建本屏——行数、各行页对象与页码范围都落到新布局上，
   *       本屏首端保持原值（不翻页），页范围随新布局改变
   * 覆盖：行数字段变化经阅读器跳页动作以本屏首端重建本屏；设置页是行数的唯一配置入口
   */
  test('正常 - 行填充经设置页调整行数后应该按新布局重建本屏', async ({ page }) => {
    await openFieldVolumeRowFill(page);
    const before = await readRange(page);

    await setRowsViaSettings(page, 4);
    await expectScreenBuilt(page, 4);

    const after = await readRange(page);
    expect(after.start, '以本屏首端重建，不跳页').toBe(before.start);
    expect(after.end, '本屏页范围随新布局改变').not.toBe(before.end);
  });

  /**
   * 正常 - 行数从 2 改为 1 保存后阅读区应该立即正常显示
   * 场景：长卷行数预置 2 打开 row_fill，确认两行可见；设置页把行数改为 1 并保存
   * 预期：无需刷新、无需翻页——本屏按 1 行重建且立即可见（该行 opacity 非 0），页对象数量非 0、
   *       页号与页码范围都落到新布局上，总页数不丢（不出现空白阅读区）
   * 覆盖：行数 2→1 触发的本屏重建不留空白（行缩放状态随新布局代次重新收集）
   */
  test('正常 - 行数从 2 改为 1 保存后阅读区应该立即正常显示', async ({ page }) => {
    await openFieldVolumeRowFill(page, { rows: 2 });
    await expectRowsVisible(page, 2);
    const before = await readRange(page);

    await setRowsViaSettings(page, 1);
    await expectScreenBuilt(page, 1);

    expect((await readRange(page)).start, '以本屏首端重建，不跳页').toBe(before.start);
    await expect(page.locator('[data-testid="pager-label"]')).toHaveText(new RegExp(`/ ${FIELD_PAGES}$`));
  });

  /**
   * 正常 - 行数从 1 改为 2 保存后阅读区应该立即正常显示
   * 场景：长卷行数预置 1 打开 row_fill，确认单行可见；设置页把行数改为 2 并保存
   * 预期：无需刷新、无需翻页——本屏按 2 行重建且两行都立即可见（opacity 非 0），页对象数量非 0、
   *       页号与页码范围都落到新布局上（反向变化与 2→1 同样立即正常显示）
   * 覆盖：行数 1→2 触发的本屏重建不留空白（行缩放状态随新布局代次重新收集）
   */
  test('正常 - 行数从 1 改为 2 保存后阅读区应该立即正常显示', async ({ page }) => {
    await openFieldVolumeRowFill(page, { rows: 1 });
    await expectRowsVisible(page, 1);
    const before = await readRange(page);

    await setRowsViaSettings(page, 2);
    await expectScreenBuilt(page, 2);

    expect((await readRange(page)).start, '以本屏首端重建，不跳页').toBe(before.start);
    await expect(page.locator('[data-testid="pager-label"]')).toHaveText(new RegExp(`/ ${FIELD_PAGES}$`));
  });

  /**
   * 正常 - 阅读区视口尺寸往返变化后应该仍然正常显示
   * 场景：1200×800 打开长卷 row_fill（行数默认 3），先缩到 520×620，再恢复 1200×800
   * 预期：每次尺寸变化都按新布局重建本屏且立即可见——行数、各行页对象与页码范围随新布局落定；
   *       恢复原尺寸后行可见、页对象数量非 0、页码不丢（不出现空白阅读区）
   * 覆盖：尺寸变化与行数字段变化走同一条「重建本屏」路径，重建后行缩放状态重新收集
   */
  test('正常 - 阅读区视口尺寸往返变化后应该仍然正常显示', async ({ page }) => {
    await openFieldVolumeRowFill(page, { viewport: { width: 1200, height: 800 } });
    await expectRowsVisible(page, 3);
    const before = await readRange(page);

    // 缩小：行数不变、每行页数变少 → 本屏页范围随新布局改变，本屏首端不动
    await page.setViewportSize({ width: 520, height: 620 });
    await expect.poll(async () => (await readRange(page)).end, { timeout: 10000 }).not.toBe(before.end);
    await expectScreenBuilt(page, 3);
    expect((await readRange(page)).start, '以本屏首端重建，不跳页').toBe(before.start);

    // 恢复原尺寸：本屏回到往返前的页范围
    await page.setViewportSize({ width: 1200, height: 800 });
    await expect.poll(async () => readRange(page), { timeout: 10000 }).toEqual(before);
    await expectScreenBuilt(page, 3);
  });

  /**
   * 异常 - 行填充布局计算失败应提示失败并保持原页范围
   * 场景：批量取页接口返回 500 后经页码跳页
   * 预期：出现「阅读操作失败」条目（详情 = 布局计算失败），本屏页范围不变
   * 覆盖：模式把真实失败作为原因的返回值交给阅读器，阅读器抛错、调用方按失败呈现
   */
  test('异常 - 行填充布局计算失败时应该提示失败并保持原页范围', async ({ page }) => {
    await openFieldVolumeRowFill(page);
    const before = await readRange(page);

    const BATCH_URL = '**/api/volumes/*/pages*';
    await page.route(BATCH_URL, (route) =>
      route.fulfill({ status: 500, contentType: 'application/json', body: JSON.stringify({ error: '布局失败' }) }),
    );

    await page.locator('[data-testid="pager-label"]').click();
    await page.locator('[data-testid="pager-input"]').fill('30');
    await page.locator('[data-testid="pager-input"]').press('Enter');

    const failed = page
      .locator('[data-testid="reader-message"]')
      .filter({ hasText: '阅读操作失败' })
      .last();
    await expect(failed).toHaveAttribute('data-status', 'failed', { timeout: 5000 });
    await failed.getByTestId('reader-message-detail-btn').click();
    await expect(page.getByTestId('reader-message-detail')).toContainText('布局计算失败', { timeout: 3000 });

    // 本屏页范围不变（没有把失败当成一屏空白）
    const after = await readRange(page);
    expect(after.start).toBe(before.start);
    expect(after.end).toBe(before.end);
    await page.unroute(BATCH_URL);
  });

  /**
   * 异常 - 行填充布局失败后本屏应该保持原屏且后续翻页仍可重建本屏
   * 场景：长卷 row_fill 模式，批量取页接口返回 500 后按 ArrowRight；随后撤掉失败注入再按一次
   * ArrowRight
   * 预期：第一次翻页以「阅读操作失败」结束，页范围不变且画面仍是原屏（原行与页面索引仍在）；
   *       同一操作再触发一次（注入仍在）继续以失败结束、画面仍不变；撤掉注入后翻页正常
   *       重建本屏——失败路径上冻结与解冻成对、操作链未被卡住
   * 覆盖：失败保持现场（不清理、不推进、不写状态）；模式交回真实失败时阅读器只解除冻结、
   *       不写状态；在跑标记在失败后已清除（后续翻页不被挡）
   */
  test('异常 - 行填充布局失败后本屏应该保持原屏且后续翻页仍可重建本屏', async ({ page }) => {
    await openFieldVolumeRowFill(page);
    const before = await readRange(page);
    const pagesBefore = await page.locator('[data-testid="row-fill-page"]').evaluateAll((els) =>
      els.map((el) => el.getAttribute('data-page')),
    );
    expect(pagesBefore.length).toBeGreaterThan(0);

    const BATCH_URL = '**/api/volumes/*/pages*';
    await page.route(BATCH_URL, (route) =>
      route.fulfill({ status: 500, contentType: 'application/json', body: JSON.stringify({ error: '布局失败' }) }),
    );

    await page.keyboard.press('ArrowRight');
    await expect(
      page
        .locator('[data-testid="reader-message"]')
        .filter({ hasText: '阅读操作失败' })
        .last(),
    ).toHaveAttribute('data-status', 'failed', {
      timeout: 5000,
    });
    const afterFail = await readRange(page);
    expect(afterFail.start).toBe(before.start);
    expect(afterFail.end).toBe(before.end);
    // 画面仍是原屏：原屏的页面索引一个不少（失败没有清屏）
    const pagesAfterFail = await page.locator('[data-testid="row-fill-page"]').evaluateAll((els) =>
      els.map((el) => el.getAttribute('data-page')),
    );
    expect(pagesAfterFail).toEqual(pagesBefore);

    // 同一操作再触发一次：注入仍在 → 继续失败、画面仍不变（不静默恢复）
    const failures = page.locator('[data-testid="reader-message"]').filter({ hasText: '阅读操作失败' });
    await page.keyboard.press('ArrowRight');
    // 等这一次自己成条（失败消息在操作收尾后才产生）：确认第二次翻页被受理并已收尾，
    // 上一条失败消息不能当作本次的证据
    await expect(failures).toHaveCount(2, { timeout: 5000 });
    await expect(failures.last()).toHaveAttribute('data-status', 'failed', { timeout: 5000 });
    const afterFailAgain = await readRange(page);
    expect(afterFailAgain.start).toBe(before.start);
    expect(afterFailAgain.end).toBe(before.end);

    // 撤掉失败注入后继续翻页：本屏正常重建（说明上一次的冻结已解除、在跑标记已清除）
    await page.unroute(BATCH_URL);
    await page.keyboard.press('ArrowRight');
    await expect
      .poll(async () => (await readRange(page)).start, { timeout: 10000 })
      .not.toBe(before.start);
    await expect(page.locator('[data-testid="row-fill-page"]').first()).toBeVisible({ timeout: 10000 });
  });

  /**
   * 正常 - 换屏在途时切换显示模式 应该整个切换被丢弃且换屏完成后可正常切换
   * 场景：长卷 row_fill 模式，批量取页延迟 1.5s 放行；按 ArrowRight 发起翻页（批量取页在途），
   *       随即切到单页模式；在途换屏跑完后再切一次单页模式
   * 预期：在途期间的那次切换整个被丢弃——模式值仍是 row_fill、页面仍是行填充的按行页面（不跳转、
   *       不产生消息），页码只推进在途换屏的那一屏且此后不再变化；换屏结束后再切照常生效：
   *       行填充页面消失、单页模式按已推进到的页码接管本屏，后续翻页照常推进
   * 覆盖：换屏在途时到达的切显示模式被丢弃（不排队、不补做、不写模式值、不跳转、不产生消息）；
   *       在途换屏照常跑完；操作结束后切模式恢复可用
   */
  test('正常 - 换屏在途时切换显示模式应该整个切换被丢弃且换屏完成后可正常切换', async ({ page }) => {
    await openFieldVolumeRowFill(page);
    const before = await readRange(page);

    const BATCH_URL = '**/api/volumes/*/pages*';
    const restoreRoute = await routeTransientFailure(page, BATCH_URL, { delayMs: 1500 });

    await page.keyboard.press('ArrowRight');
    // 批量取页请求在途：随即切到单页模式（本次切换应被整个丢弃）
    await page.locator('select').first().selectOption('single');

    // 在途换屏照常跑完：本屏推进到下一屏首端（旧换屏不作废，其布局结果照常写入）
    await expect
      .poll(async () => (await readRange(page)).start, { timeout: 10000 })
      .toBe(before.end + 1);

    // 切换被丢弃：模式值仍是 row_fill，行填充的按行页面仍在（没有进入单页模式）
    await expect(page.locator('select').first()).toHaveValue('row_fill', { timeout: 5000 });
    await expect(page.locator('[data-testid="row-fill-page"]').first()).toBeVisible({ timeout: 5000 });
    await expect(
      page.locator('[data-testid="reader-message"]').filter({ hasText: '阅读操作失败' }),
    ).toHaveCount(0);
    // 不排队、不重放：页码停在在途换屏推进到的那一屏
    await page.waitForTimeout(1000);
    expect((await readRange(page)).start, '被丢弃的切换不应在操作结束后重放').toBe(before.end + 1);
    await expect(page.locator('select').first()).toHaveValue('row_fill');

    // 操作结束后切换照常生效：单页模式接管本屏
    await restoreRoute();
    await page.locator('select').first().selectOption('single');
    await expect(page.locator('[data-testid="row-fill-page"]')).toHaveCount(0, { timeout: 10000 });
    await expect(page.locator('[data-testid="smart-image"]')).toHaveCount(1, { timeout: 10000 });
    await expect(page.locator('select').first()).toHaveValue('single');
    const afterSwitch = await readRange(page);
    expect(afterSwitch.start, '模式切换后应停在推进到的那一屏').toBe(before.end + 1);
    expect(afterSwitch.end, '单页模式本屏只有一页').toBe(afterSwitch.start);

    // 后续翻页照常推进
    await page.keyboard.press('ArrowRight');
    await expect
      .poll(async () => (await readRange(page)).start, { timeout: 10000 })
      .toBe(before.end + 2);
  });

  /**
   * 正常 - 阅读区尺寸变化 应该按当前展示页重建本屏
   * 场景：长卷 row_fill 模式，记录本屏覆盖的页数后缩小视口
   * 预期：尺寸变化后本屏按新布局重建（可见页数与页范围随新布局改变）——与监控字段变化走同一条
   *       刷新路径
   * 覆盖：阅读区尺寸变化经建屏唯一路径 `goToPage(当前展示页首端)` 刷新本屏
   */
  test('正常 - 阅读区尺寸变化应该按当前展示页重建本屏', async ({ page }) => {
    await openFieldVolumeRowFill(page);
    const before = await readRange(page);
    const pagesBefore = (await readRows(page)).flat().length;

    await page.setViewportSize({ width: 520, height: 620 });
    // 本屏按新布局重建：可见页数随之改变，页范围落到新布局覆盖的范围
    await expect
      .poll(async () => (await readRows(page)).flat().length, { timeout: 10000 })
      .not.toBe(pagesBefore);
    await expectScreenBuilt(page, 3);
    const after = await readRange(page);
    expect(after.start).toBe(before.start);
    expect(after.end).not.toBe(before.end);
  });
});

test.describe('Row fill end screen repeat batch request', () => {
  // 私有约 10 页卷（用完删根）：末屏只是全卷的一段，越界区间可确定为 [10, 29]
  const END_ROOT_NAME = 'priv-reader-modes__rowfill-endscreen';
  const END_TITLE = 'rowfill-endscreen';
  const END_PAGES = 10;
  let ctx: APIRequestContext;
  let endRoot: PrivateRoot;

  test.beforeAll(async ({ playwright }) => {
    ctx = await playwright.request.newContext({ baseURL: BASE_URL });
    await ensureSharedRoots(ctx);
    endRoot = await createPrivateRoot(ctx, END_ROOT_NAME);
    endRoot.addFolderVolume(END_TITLE, { pages: END_PAGES });
    await endRoot.sync();
  });

  test.afterAll(async () => {
    await cleanupPrivateRoot(ctx, endRoot);
    await cleanupAllPrivateRoots(ctx);
    await assertNoStrayRoots(ctx);
    await ctx.dispose();
  });

  /**
   * 窄视口打开私有卷并切到 row_fill，等首屏页对象落地。
   *
   * 视口 250×450：可用盒 = 200×450（视口宽 − 50 侧边栏）、rows=3 → 行高 150，
   * 每页按行高等比缩放后宽 100 → 每行 2 页、一屏 6 页：10 页卷的末屏只是全卷的一段。
   */
  async function openEndVolumeRowFill(page: Page) {
    await page.setViewportSize({ width: 250, height: 450 });
    await page.goto('/');
    await page.waitForLoadState('networkidle');
    await page.locator('[data-testid="volume-card"]').first().waitFor({ timeout: 10000 });
    const volId = (await endRoot.resolveVolume(END_TITLE)).id;
    await page.goto(`/read/${volId}`);
    await page.waitForLoadState('networkidle');
    await expect(page.locator('[data-testid="reader-info-btn"]')).toHaveAttribute('title', END_TITLE, {
      timeout: 5000,
    });
    const displaySelect = page.locator('select').first();
    await expect(displaySelect).toBeVisible({ timeout: 3000 });
    await displaySelect.selectOption('row_fill');
    await expect(page.locator('[data-testid="row-fill-page"]').first()).toBeVisible({ timeout: 10000 });
  }

  /** 页码标签的 0-based 屏范围（标签形如 `a-b / N` 或 `a / N`） */
  async function readRange(page: Page): Promise<{ start: number; end: number }> {
    const text = (await page.locator('[data-testid="pager-label"]').innerText()).trim();
    const m = text.match(/^(\d+)(?:-(\d+))?\s*\/\s*(\d+)$/);
    if (!m) throw new Error(`页码标签格式不符：${text}`);
    return { start: Number(m[1]) - 1, end: (m[2] ? Number(m[2]) : Number(m[1])) - 1 };
  }

  /** 反复下一页直到末屏（本屏末端 = 末页），返回末屏范围 */
  async function advanceToLastScreen(page: Page): Promise<{ start: number; end: number }> {
    for (let i = 0; i < 20; i += 1) {
      const range = await readRange(page);
      if (range.end >= END_PAGES - 1) return range;
      await page.keyboard.press('ArrowRight');
      await expect.poll(async () => (await readRange(page)).start, { timeout: 10000 }).not.toBe(range.start);
    }
    throw new Error('未能走到末屏');
  }

  /**
   * 正常 - 行填充从上一屏回到末屏时应该不再请求越界区间且末屏保持
   * 场景：约 10 页私有卷、窄视口（一屏 6 页）下走到末屏 → 上一页 → 下一页，记录第二次进入末屏
   *       期间的批量取页请求（起止页）
   * 预期：不再出现起始页 ≥ 卷总页数的批量取页请求（如 {start:10,end:29}）；末屏范围与末页保持
   *       （先预置再断言保留）；末屏上下一页仍可用（边界提示）、上一页仍可用（换屏）
   * 覆盖：docs/显示模式.md 行填充的批量取页页流以卷总页数判定触界——越过末页不请求
   */
  test('正常 - 行填充从上一屏回到末屏时应该不再请求越界区间且末屏保持', async ({ page }) => {
    await openEndVolumeRowFill(page);
    // 先预置：走到末屏，记下末屏范围
    const lastRange = await advanceToLastScreen(page);
    expect(lastRange.end).toBe(END_PAGES - 1);

    // 上一页离开末屏
    await page.keyboard.press('ArrowLeft');
    await expect.poll(async () => (await readRange(page)).end, { timeout: 10000 }).not.toBe(lastRange.end);

    // 记录第二次进入末屏期间的批量取页请求（POST /volumes/:id/pages 的起止页）
    const batchRequests: Array<{ start: number; end: number }> = [];
    page.on('request', (r) => {
      if (r.method() !== 'POST' || !new URL(r.url()).pathname.endsWith('/pages')) return;
      const body = r.postDataJSON() as { start: number; end: number };
      batchRequests.push({ start: body.start, end: body.end });
    });

    // 下一页回到末屏
    await page.keyboard.press('ArrowRight');
    await expect.poll(async () => readRange(page), { timeout: 10000 }).toEqual(lastRange);

    // 越界区间（起始页 ≥ 卷总页数）不再被请求
    expect(
      batchRequests.filter((b) => b.start >= END_PAGES),
      `不应请求越界区间，实际请求：${JSON.stringify(batchRequests)}`,
    ).toEqual([]);

    // 末屏保持：末页仍显示、末屏范围不变（断言保留）
    await expect(page.locator(`[data-testid="row-fill-page"][data-page="${END_PAGES - 1}"]`)).toHaveCount(1);
    expect(await readRange(page)).toEqual(lastRange);

    // 末屏的下一页仍可用：边界提示（不换屏、不请求）
    await page.keyboard.press('ArrowRight');
    await expect(
      page.locator('[data-testid="reader-message"]').filter({ hasText: '已到末页' }).last(),
    ).toBeVisible({ timeout: 5000 });

    // 上一页仍可用：回到上一屏
    await page.keyboard.press('ArrowLeft');
    await expect.poll(async () => (await readRange(page)).end, { timeout: 10000 }).not.toBe(lastRange.end);
  });
});

test.describe('换屏时序（过渡动画与状态写入）', () => {
  test.beforeAll(async ({ request }) => {
    await ensureSharedRoots(request);
  });

  /**
   * 正常 - scroll 换屏过渡未播完时页码应该保持旧页且播完才更新
   * 场景：切到 scroll 模式后按 ArrowRight 翻页，页面内逐帧采样（页码 / 中心槽位置 / 冻结状态）
   * 预期：页码只在中心槽位移停止之后才写入新页——过渡期的帧里页码仍是旧页、本屏已冻结；
   *       页码变为新页的那一帧起中心槽位置已到终位且不再移动
   * 覆盖：换页方法等自己那段过渡动画播完才返回（只等 framer-motion 的完成事件），阅读器按返回
   *       结果写状态——状态写入晚于动画，阅读器侧不存在按过渡时长协调的等待
   */
  test('正常 - scroll 换屏过渡未播完时页码应该保持旧页且播完才更新', async ({ page }) => {
    await openFirstVolume(page);

    const displaySelect = page.locator('select').first();
    await expect(displaySelect).toBeVisible({ timeout: 3000 });
    await displaySelect.selectOption('scroll');

    const pageLabel = page.locator('[data-testid="pager-label"]');
    await expect(pageLabel).toHaveText(/^1\s*\/\s*\d+$/, { timeout: 5000 });

    await startScrollTransitionProbe(page);
    await page.keyboard.press('ArrowRight');
    await expect(pageLabel).toHaveText(/^2\s*\/\s*\d+$/, { timeout: 5000 });
    // 等两帧，避免采样窗口在页码变更瞬间关闭（变更后不足两帧时，下面的终位断言没有样本可判）
    await page.evaluate(
      () =>
        new Promise<void>((resolve) => {
          requestAnimationFrame(() => requestAnimationFrame(() => resolve()));
        }),
    );
    const samples = await stopScrollTransitionProbe(page);

    const during = samples.filter((s) => /^1\s*\/\s*\d+$/.test(s.label) && s.frozenCount > 0);
    expect(during.length, '应采到过渡期帧（页码仍是旧页且本屏已冻结）').toBeGreaterThanOrEqual(2);

    // 过渡期帧里中心槽确实在移动（说明页码是在动画进行中保持旧值，而不是根本没播动画）
    const movingX = during.map((s) => s.centerX).filter((x): x is number => x !== null);
    expect(movingX.length, '过渡期应能读到中心槽位置').toBeGreaterThanOrEqual(2);
    expect(new Set(movingX.map((x) => Math.round(x))).size, '过渡期中心槽应在移动').toBeGreaterThan(1);

    // 页码写入新页之后：中心槽已到终位，后续帧不再移动
    const changeAt = firstSampleOfPage(samples, /^2\s*\/\s*\d+$/);
    expect(changeAt, '样本里应出现页码变为新页的那一帧').toBeGreaterThanOrEqual(0);
    const after = samples.slice(changeAt).map((s) => s.centerX).filter((x): x is number => x !== null);
    expect(after.length).toBeGreaterThanOrEqual(2);
    const finalX = after[after.length - 1]!;
    for (const x of after) {
      expect(Math.abs(x - finalX), `页码写入后中心槽应已到终位（实际 ${x} vs ${finalX}）`).toBeLessThanOrEqual(1);
    }
  });
});

