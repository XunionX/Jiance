/**
 * Copyright 2026 Arayuz
 * SPDX-License-Identifier: AGPL-3.0-only
 */

/**
 * 监控栏 e2e
 *
 * 覆盖功能域：监控栏
 *
 * 关键点：
 * - 监控栏开关对 main 与 Sidebar 布局的影响（grid 文档流）
 * - 行填充模式监控项的注册与注销（ROW_FILL_LAYOUT_TOKEN）
 * - 监控数据与降级；未知监控端点 404
 * - 前置：共享组根由 `ensureSharedRoots` 自愈注册
 */
import {
  test,
  expect,
  ensureSharedRoots,
  openFirstVolume,
  createUniqueFolderVolume,
  seedLibraryFilter,
  collectPageErrors,
  routeTransientFailure,
  BASE_URL,
  FIXTURES,
  DATA_DIR,
} from '../fixtures';

// 共享数据基线自愈：任何前序用例删光库根后，本文件用例开始前重建共享组根
test.beforeAll(async ({ request }) => {
  await ensureSharedRoots(request);
});

test.describe('监控栏开关对 main 与 Sidebar 布局的影响', () => {
  test('正常 - 监控栏关闭时 main 应占满整屏高度', async ({ page }) => {
    await page.setViewportSize({ width: 1280, height: 720 });
    await page.goto('/');
    await page.waitForLoadState('networkidle');

    const monitorBar = page.getByTestId('monitor-bar');
    await expect(monitorBar).toBeHidden();

    const mainH = await page.locator('main').evaluate((el) => el.clientHeight);
    expect(mainH).toBe(720);
  });

  test('正常 - 监控栏关闭时 Sidebar 应固定于视口右侧并占满高度', async ({ page }) => {
    await page.setViewportSize({ width: 1280, height: 720 });
    await page.goto('/');
    await page.waitForLoadState('networkidle');

    const sidebarRect = await page.locator('aside').evaluate((el) => {
      const r = el.getBoundingClientRect();
      const cs = getComputedStyle(el);
      return { x: r.x, y: r.y, w: r.width, h: r.height, position: cs.position };
    });
    expect(sidebarRect.position).toBe('fixed');
    expect(sidebarRect.x).toBe(1230);
    expect(sidebarRect.y).toBe(0);
    expect(sidebarRect.w).toBe(50);
    expect(sidebarRect.h).toBe(720);
  });

  test('正常 - 开启监控栏后 Sidebar 高度应保持不变', async ({ page }) => {
    await page.setViewportSize({ width: 1280, height: 720 });
    await page.goto('/');
    await page.waitForLoadState('networkidle');

    const hClosed = await page.locator('aside').evaluate((el) => el.getBoundingClientRect().height);

    await page.locator('button[title="监控"]').click();
    await expect(page.getByTestId('monitor-bar')).toBeVisible();

    const hOpen = await page.locator('aside').evaluate((el) => el.getBoundingClientRect().height);
    expect(hOpen).toBe(hClosed);
    expect(hOpen).toBe(720);
  });

  test('正常 - 点击监控按钮应显示监控栏且 main 相应让出空间', async ({ page }) => {
    await page.setViewportSize({ width: 1280, height: 720 });
    await page.goto('/');
    await page.waitForLoadState('networkidle');

    await page.locator('button[title="监控"]').click();

    const monitorBar = page.getByTestId('monitor-bar');
    await expect(monitorBar).toBeVisible();

    const barH = await monitorBar.evaluate((el) => el.getBoundingClientRect().height);
    const mainH = await page.locator('main').evaluate((el) => el.clientHeight);
    expect(mainH).toBe(720 - barH);
  });

  test('正常 - 监控栏出现后 main 应位于其下方不被遮挡', async ({ page }) => {
    await page.setViewportSize({ width: 1280, height: 720 });
    await page.goto('/');
    await page.waitForLoadState('networkidle');

    await page.locator('button[title="监控"]').click();
    const monitorBar = page.getByTestId('monitor-bar');
    await expect(monitorBar).toBeVisible();

    const barRect = await monitorBar.evaluate((el) => {
      const r = el.getBoundingClientRect();
      return { y: r.y, height: r.height };
    });
    const mainRect = await page.locator('main').evaluate((el) => el.getBoundingClientRect());

    expect(barRect.y).toBe(0);
    expect(mainRect.y).toBe(barRect.height);
    expect(mainRect.y + mainRect.height).toBe(720);
  });

  test('正常 - 监控栏不应延伸到 Sidebar 区域', async ({ page }) => {
    await page.setViewportSize({ width: 1280, height: 720 });
    await page.goto('/');
    await page.waitForLoadState('networkidle');

    await page.locator('button[title="监控"]').click();
    const monitorBar = page.getByTestId('monitor-bar');
    await expect(monitorBar).toBeVisible();

    const barRect = await monitorBar.evaluate((el) => el.getBoundingClientRect());
    expect(barRect.x).toBe(0);
    expect(barRect.x + barRect.width).toBe(1230);
  });

  test('异常 - 点击关闭按钮后监控栏应消失且 main 恢复整屏高度', async ({ page }) => {
    await page.setViewportSize({ width: 1280, height: 720 });
    await page.goto('/');
    await page.waitForLoadState('networkidle');

    await page.locator('button[title="监控"]').click();
    const monitorBar = page.getByTestId('monitor-bar');
    await expect(monitorBar).toBeVisible();

    await page.locator('button[title="关闭监控"]').click();
    await expect(monitorBar).toBeHidden();

    const mainH = await page.locator('main').evaluate((el) => el.clientHeight);
    expect(mainH).toBe(720);
  });

  test('正常 - 画廊内部滚动不应影响监控栏位置', async ({ page }) => {
    await page.setViewportSize({ width: 1280, height: 720 });
    await page.goto('/');
    await page.waitForLoadState('networkidle');

    await page.locator('button[title="监控"]').click();
    const monitorBar = page.getByTestId('monitor-bar');
    await expect(monitorBar).toBeVisible();

    const yBefore = await monitorBar.evaluate((el) => el.getBoundingClientRect().y);

    const scroller = page.locator('main').locator('[class*="content"]').first();
    if (await scroller.count() > 0) {
      await scroller.evaluate((el) => el.scrollTo({ top: 500 }));
      await page.waitForTimeout(200);
    }

    const yAfter = await monitorBar.evaluate((el) => el.getBoundingClientRect().y);
    expect(yAfter).toBe(yBefore);
    expect(yAfter).toBe(0);
  });

  test('正常 - 开启监控栏后刷新页面应保持开启', async ({ page }) => {
    await page.setViewportSize({ width: 1280, height: 720 });
    await page.goto('/');
    await page.waitForLoadState('networkidle');

    await page.locator('button[title="监控"]').click();
    await expect(page.getByTestId('monitor-bar')).toBeVisible();

    const lsBefore = await page.evaluate(() => localStorage.getItem('jiance-monitor'));
    expect(lsBefore).toBe('1');

    await page.reload({ waitUntil: 'networkidle' });

    await expect(page.getByTestId('monitor-bar')).toBeVisible();
    const lsAfter = await page.evaluate(() => localStorage.getItem('jiance-monitor'));
    expect(lsAfter).toBe('1');
  });

  test('异常 - 关闭监控栏后刷新页面应保持关闭', async ({ page }) => {
    await page.setViewportSize({ width: 1280, height: 720 });
    await page.goto('/');
    await page.waitForLoadState('networkidle');

    await page.locator('button[title="监控"]').click();
    await expect(page.getByTestId('monitor-bar')).toBeVisible();
    await page.locator('button[title="关闭监控"]').click();
    await expect(page.getByTestId('monitor-bar')).toBeHidden();

    const lsBefore = await page.evaluate(() => localStorage.getItem('jiance-monitor'));
    expect(lsBefore).toBe('0');

    await page.reload({ waitUntil: 'networkidle' });

    await expect(page.getByTestId('monitor-bar')).toBeHidden();
  });
});

/**
 * 监控项注册化 + 行填充 layout 耗时 e2e
 *
 * 关键点：
 * - row_fill_layout 监控项通过 ROW_FILL_LAYOUT_TOKEN 识别码控制可见性
 * - 识别码由 RowFillMode 在 mount 时通过 useMonitorToken 启用，unmount 时注销
 * - 切走 row_fill 模式 / 退出阅读器 / 切到单页或横向连页 → RowFillMode 卸载 → token 注销 → 监控项消失
 */
test.describe('行填充模式监控项的注册与注销', () => {
  test.beforeAll(async ({ request }) => {
    await ensureSharedRoots(request);
  });

  test('正常 - row_fill 模式翻页后监控栏应显示行填充 layout 耗时', async ({ page }) => {
    await page.setViewportSize({ width: 1280, height: 720 });
    await openFirstVolume(page);
    await page.locator('button[title="监控"]').click();
    await expect(page.getByTestId('monitor-bar')).toBeVisible();

    const displaySelect = page.locator('select').first();
    await displaySelect.selectOption('row_fill');
    await page.waitForTimeout(1500);

    await expect(page.getByTestId('monitor-bar')).toContainText(/行填充 layout \d+ ms/);
  });

  test('正常 - 单页模式下监控栏不应包含行填充 layout 项', async ({ page }) => {
    await page.setViewportSize({ width: 1280, height: 720 });
    await openFirstVolume(page);
    await page.locator('button[title="监控"]').click();
    await expect(page.getByTestId('monitor-bar')).toBeVisible();

    await expect(page.getByTestId('monitor-bar')).not.toContainText('行填充 layout');
  });

  test('正常 - 切走 row_fill 后监控栏行填充项应消失', async ({ page }) => {
    await page.setViewportSize({ width: 1280, height: 720 });
    await openFirstVolume(page);
    await page.locator('button[title="监控"]').click();

    const displaySelect = page.locator('select').first();
    await displaySelect.selectOption('row_fill');
    await page.waitForTimeout(1500);
    await expect(page.getByTestId('monitor-bar')).toContainText(/行填充 layout \d+ ms/);

    await displaySelect.selectOption('single');
    await page.waitForTimeout(300);
    await expect(page.getByTestId('monitor-bar')).not.toContainText('行填充 layout');
  });

  test('异常 - 多次切走切回 row_fill 不应抛错且最终稳定显示行填充项', async ({ page }) => {
    await page.setViewportSize({ width: 1280, height: 720 });
    await openFirstVolume(page);
    await page.locator('button[title="监控"]').click();

    const errors = collectPageErrors(page);

    const displaySelect = page.locator('select').first();

    for (let i = 0; i < 3; i++) {
      await displaySelect.selectOption('row_fill');
      await page.waitForTimeout(800);
      await displaySelect.selectOption('scroll');
      await page.waitForTimeout(300);
    }

    await displaySelect.selectOption('row_fill');
    await page.waitForTimeout(1500);
    await expect(page.getByTestId('monitor-bar')).toContainText(/行填充 layout \d+ ms/);
    expect(errors).toEqual([]);
  });

  test('正常 - 回到画廊后监控栏不应包含行填充 layout 项', async ({ page }) => {
    await page.setViewportSize({ width: 1280, height: 720 });
    await openFirstVolume(page);
    await page.locator('button[title="监控"]').click();
    await expect(page.getByTestId('monitor-bar')).toBeVisible();

    const displaySelect = page.locator('select').first();
    await displaySelect.selectOption('row_fill');
    await page.waitForTimeout(1500);
    await expect(page.getByTestId('monitor-bar')).toContainText(/行填充 layout \d+ ms/);

    await page.keyboard.press('Escape');
    await page.waitForLoadState('networkidle');
    await page.locator('[data-testid="volume-card"]').first().waitFor({ timeout: 10000 });

    await expect(page.getByTestId('monitor-bar')).not.toContainText('行填充 layout');
  });
});

// =====================================================================
// 以下为功能补录用例（监控数据与降级）
// =====================================================================

test.describe('监控数据与降级', () => {
  test.beforeAll(async ({ request }) => {
    await ensureSharedRoots(request);
  });

  /** 读取监控栏 IO 句柄项数字（未获取到数据时返回 null） */
  async function readOpenHandles(page: import('@playwright/test').Page): Promise<number | null> {
    const text = await page.locator('[data-monitor-id="io_handles"]').textContent();
    if (!text) return null;
    const m = text.match(/打开 (\d+)/);
    return m ? parseInt(m[1]!, 10) : null;
  }

  /**
   * 正常 - 打开卷后监控栏 IO 句柄数应增加
   * 场景：构造临时卷（filterQuery 经 addInitScript 在首次画廊加载前注入并持久化，
   *       临时卷被过滤不渲染 → 缩略图从未请求 → 句柄未打开）；阅读器直达读页
   * 预期：打开前记录句柄数 N1（open_handles = io cache 句柄数，缩略图文件已缓存时画廊渲染不触达 io，
   *       基线可为 0，故仅要求有数值）→ 打开临时卷读页后轮询值 > N1
   *       （读页页缓存未命中必走 io.open 使新卷句柄入缓存，计数 +1）
   * 覆盖：卷 IO handle 缓存 + 监控 io-cache 轮询联动
   */
  test('正常 - 打开卷后监控栏 IO 句柄数应增加', async ({ page, request }) => {
    const path = require('path');
    const probeRoot = path.join(DATA_DIR, 'e2e-io-probe-root');
    let probeRootId: number | null = null;

    // 冻结 IO 句柄 TTL 至上限，避免前序用例遗留句柄在测试窗口内被扫除导致基线下降
    const ioCacheRes = await request.get(`${BASE_URL}/api/monitoring/io-cache`);
    expect(ioCacheRes.status()).toBe(200);
    const originalTtl: number = (await ioCacheRes.json()).handle_ttl_secs;
    const freezeRes = await request.patch(`${BASE_URL}/api/settings`, {
      data: { 'volume.io_handle_ttl_secs': '3600' },
    });
    expect(freezeRes.ok()).toBeTruthy();

    try {
      // 构造一个未被画廊缩略图打开的临时卷（mtime 1990 排列表末尾）。同内容指纹去重生效后
      // 同内容 zip 副本会被折叠，故用内容唯一的 folder 卷；目录名 io_probe_volume 即 display_title
      createUniqueFolderVolume(probeRoot, 'io_probe_volume', path.join(FIXTURES, 'sample-folder', 'page_001.png'));
      const create = await request.post(`${BASE_URL}/api/library-roots`, { data: { path: probeRoot } });
      expect(create.ok()).toBeTruthy();
      probeRootId = (await create.json()).id;
      const scanRes = await request.post(`${BASE_URL}/api/library-roots/scan`);
      expect(scanRes.ok()).toBeTruthy();
      await new Promise((r) => setTimeout(r, 2000));

      const listRes = await request.post(`${BASE_URL}/api/volumes`, { data: { per_page: 100 } });
      const list = await listRes.json();
      const probeVol = list.items.find((v: any) => v.display_title === 'io_probe_volume');
      expect(probeVol, '临时卷应已扫描入库').toBeDefined();

      // 画廊：addInitScript 在页面任何脚本执行前注入 persist 的 filterQuery（jiance-library），
      // 首次 goto('/') 即带过滤加载——临时卷 display_title 为 io_probe_volume（不含 test_comic）
      // 被过滤不渲染 → 缩略图从未请求 → 句柄未打开。
      // 前置条件：过滤必须在首次画廊渲染之前生效；若先无过滤加载再注入并 reload，
      // 初始渲染已请求临时卷缩略图并打开句柄（读页时 io.open 命中缓存，句柄不再增长）
      await seedLibraryFilter(page, 'test_comic');
      await page.goto('/');
      await page.waitForLoadState('networkidle');
      await page.locator('[data-testid="volume-card"]').first().waitFor({ timeout: 10000 });

      // 开监控栏，读打开前句柄数（等待首轮轮询完成；缩略图缓存命中时基线可为 0）
      await page.locator('button[title="监控"]').click();
      await expect(page.getByTestId('monitor-bar')).toBeVisible();
      await expect.poll(async () => readOpenHandles(page), { timeout: 10000 }).not.toBeNull();
      const before = (await readOpenHandles(page))!;

      // 直达打开临时卷读页 → io.open 将句柄入缓存
      await page.goto(`/read/${probeVol.id}`);
      await page.waitForLoadState('networkidle');
      await expect(page.locator('[data-testid="reader-info-btn"]')).toHaveAttribute('title', /.+/, { timeout: 5000 });

      // 等待监控轮询（2s 周期）反映句柄数增加
      await expect.poll(async () => readOpenHandles(page), { timeout: 10000 }).toBeGreaterThan(before);
    } finally {
      if (probeRootId !== null) {
        await request.delete(`${BASE_URL}/api/library-roots/${probeRootId}`);
      }
      // 恢复原 TTL：PATCH 必发；soft 断言失败不掩盖用例主体错误
      const restoreRes = await request.patch(`${BASE_URL}/api/settings`, {
        data: { 'volume.io_handle_ttl_secs': String(originalTtl) },
      });
      expect.soft(restoreRes.ok(), 'TTL 恢复 PATCH 应成功').toBeTruthy();
      const restoredRes = await request.get(`${BASE_URL}/api/monitoring/io-cache`);
      expect.soft(restoredRes.status(), '恢复后 io 缓存统计应可读取').toBe(200);
      expect.soft((await restoredRes.json()).handle_ttl_secs, '用例结束 TTL 应恢复为原值').toBe(originalTtl);
    }
  });

  /**
   * 正常 - 监控 API 不可用时监控栏应优雅降级
   * 场景：拦截 /api/monitoring/* 返回 500 → poll 失败被静默捕获（不 record）
   * 预期：监控栏不崩溃（无 JS 错误）、IO 句柄项保持加载占位（...）、画廊仍可用
   * 覆盖：MonitorBar poll 失败静默 + 未获取数据时显示 LoadingIndicator 占位
   */
  test('正常 - 监控 API 不可用时监控栏应优雅降级', async ({ page }) => {
    const errors = collectPageErrors(page);

    const restoreRoute = await routeTransientFailure(page, '**/api/monitoring/**', { status: 500, body: 'err' });

    await page.goto('/');
    await page.waitForLoadState('networkidle');
    await page.locator('[data-testid="volume-card"]').first().waitFor({ timeout: 10000 });

    await page.locator('button[title="监控"]').click();
    await expect(page.getByTestId('monitor-bar')).toBeVisible();

    // 等至少一轮轮询失败（2s 周期）
    await page.waitForTimeout(2500);

    // 监控项保持加载占位、栏不崩溃、画廊仍可用
    await expect(page.locator('[data-monitor-id="io_handles"]')).toContainText('...');
    await expect(page.locator('[data-monitor-id="page_cache"]')).toContainText('...');
    await expect(page.locator('[data-testid="volume-card"]').first()).toBeVisible();

    await restoreRoute();
    expect(errors).toEqual([]);
  });
});
test.describe('Monitoring API', () => {
  test('异常 - 请求未知监控端点应返回 404', async ({ request }) => {
    // 监控路由仅注册 /monitoring/page-cache 与 /monitoring/io-cache
    const res = await request.get(`${BASE_URL}/api/monitoring/unknown`);
    expect(res.status()).toBe(404);
  });
});

