/**
 * Copyright 2026 Arayuz
 * SPDX-License-Identifier: AGPL-3.0-only
 */

/**
 * 监控栏开启后画廊内容区不应出现纵向滚动条（回归）
 *
 * 覆盖功能域：监控栏
 *
 * 关键点：
 * - CoverGrid 计算 card 高度时 V_CARD_EXTRA/H_CARD_EXTRA 必须和 CSS 一致。
 *   之前 V_CARD_EXTRA 少算 2px（caption 高度），导致多行时 grid 内容超出容器，
 *   打开监控栏后 .content 出现纵向滚动条。
 * - 每页条数 = 一屏实际容量（面积占比布局求解，无下限钳位；经 POST /volumes 请求体
 *   动态读取，不硬编码布局常数）。本测试构造总卷数 > 一屏容量（800x600）的多行压缩
 *   场景；打开监控栏后容器变矮，容量重算后网格仍不超容器。
 */
import { test, expect, ensureSharedRoots, BASE_URL, FIXTURES, DATA_DIR, createUniqueFolderVolumes } from '../fixtures';
import path from 'path';

// 共享数据基线自愈：任何前序用例删光库根后，本文件用例开始前重建共享组根
test.beforeAll(async ({ request }) => {
  await ensureSharedRoots(request);
});

test.describe('监控栏开启后画廊内容区无纵向滚动条', () => {
  const MON_ROOT = path.join(DATA_DIR, 'e2e-monitor-root');
  let monRootId: number;
  // 全部目录总卷数：beforeAll 实测（fixtures 存量卷 + 临时 monitor 卷），消除对 fixtures 卷数的硬编码假设
  let allTotalVolumes = 0;

  test.beforeAll(async ({ request }) => {
    await ensureSharedRoots(request);

    // 16 个内容唯一的 folder 卷：与 fixtures 存量卷合计的总卷数由 beforeAll 实测（不硬编码）；
    // 800x600 视口下一屏容量由布局推导，总卷数 > 容量 → 第一页渲染容量卷数且为多行。同内容指纹去重
    // 生效后同一 zip 的 N 份副本会被折叠为一个卷，故用「同图不同文件名」的 folder 卷
    createUniqueFolderVolumes(MON_ROOT, 'monitor', 16, path.join(FIXTURES, 'sample-folder', 'page_001.png'));
    const create = await request.post(`${BASE_URL}/api/library-roots`, { data: { path: MON_ROOT } });
    expect(create.ok()).toBeTruthy();
    monRootId = (await create.json()).id;
    const scanRes = await request.post(`${BASE_URL}/api/library-roots/scan`);
    expect(scanRes.ok()).toBeTruthy();
    await new Promise((r) => setTimeout(r, 2500));

    // 读取全部目录总卷数（以实测为准，已含刚入库的 16 个 monitor 卷），供首屏卡片数断言使用
    const allRes = await request.post(`${BASE_URL}/api/volumes`, { data: { page: 0, per_page: 1 } });
    expect(allRes.ok()).toBeTruthy();
    allTotalVolumes = (await allRes.json()).total;
  });

  test.afterAll(async ({ request }) => {
    // 删除临时 root 级联删除其卷，不影响后续用例
    await request.delete(`${BASE_URL}/api/library-roots/${monRootId}`);
  });

  test('正常 - 多行布局下打开监控栏后画廊内容区无纵向滚动条', async ({ page }) => {
    // 监听 POST /volumes 请求体中的 per_page，动态获得一屏实际容量（不硬编码布局常数）
    const perPageRequests: number[] = [];
    page.on('request', (req) => {
      if (req.method() === 'POST' && req.url().endsWith('/api/volumes')) {
        try {
          const body = req.postDataJSON() as { per_page?: number };
          if (typeof body?.per_page === 'number') perPageRequests.push(body.per_page);
        } catch { /* 非 JSON 请求体忽略 */ }
      }
    });

    await page.setViewportSize({ width: 800, height: 600 });
    await page.goto('/');
    await page.waitForLoadState('networkidle');

    const cards = page.locator('[data-testid="volume-card"]');
    await cards.first().waitFor({ timeout: 10000 });

    // 每页条数 = 一屏实际容量（无下限，允许 <10）。冷启动时容器尺寸可能尚未稳定，
    // 容量重算会连发多次请求（首个请求的 per_page 未必是最终一屏容量）——等待每页
    // 条数请求序列稳定（连续 500ms 无新增）后，以最近一次请求的 per_page 为最终容量
    // 断言，而非首个请求值。
    await expect
      .poll(
        async () => {
          const before = perPageRequests.length;
          await new Promise((r) => setTimeout(r, 500));
          return perPageRequests.length === before;
        },
        { timeout: 8000 }
      )
      .toBe(true);

    const stablePerPage = perPageRequests.at(-1)!;
    expect(stablePerPage).toBeGreaterThan(0);
    expect(stablePerPage).toBeLessThanOrEqual(200);
    await expect.poll(async () => cards.count(), { timeout: 8000 }).toBe(Math.min(allTotalVolumes, stablePerPage));

    // 多行确认：存在位于第一张卡片下方的卡片（回归场景需要多行渲染）
    const boxes = await cards.evaluateAll((els) =>
      els.map((el) => {
        const r = el.getBoundingClientRect();
        return { y: r.y, height: r.height };
      })
    );
    const firstBottom = boxes[0]!.y + boxes[0]!.height;
    expect(boxes.some((b) => b.y > firstBottom), '应至少有两行卡片').toBeTruthy();

    // 打开监控栏：容器变矮触发容量重算（防抖后），渲染随布局元数据更新
    await page.locator('button[title="监控"]').click();
    await expect(page.getByTestId('monitor-bar')).toBeVisible();
    await page.waitForTimeout(500);

    const content = page.locator('main').locator('[class*="content"]').first();
    const info = await content.evaluate((el: HTMLElement) => ({
      clientHeight: el.clientHeight,
      scrollHeight: el.scrollHeight,
      gridScrollHeight: el.firstElementChild?.scrollHeight,
    }));
    expect(info.scrollHeight).toBeLessThanOrEqual(info.clientHeight);
  });
});