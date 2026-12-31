/**
 * Copyright 2026 Arayuz
 * SPDX-License-Identifier: AGPL-3.0-only
 */

/**
 * 分片权重基线 e2e 用例。
 *
 * 能力：分片权重基线的 100 基数基准（其余用例的基值 = 该用例耗时 ÷ 本用例耗时 × 100 取整，基线 = 100）
 *
 * 契约：
 * - 固定工作量：共享只读卷解析、固定次数 API 往返、画廊首屏、阅读器首图加载、页面内固定 CPU 循环
 * - 只读共享组：不建私有根，不改设置
 *
 * 注意：
 * - 无固定等待（无 waitForTimeout、无 sleep），不断言耗时
 * - 分片权重工具（e2e/shard-weights.mjs）以本用例实测耗时为分母
 */
import {
  test,
  expect,
  ensureSharedRoots,
  resolveSharedVolume,
  listVolumes,
  waitImageLoaded,
} from '../fixtures';

/** 后端卷列表 API 固定往返次数 */
const API_ROUND_TRIPS = 20;

/** 页面内固定 CPU 循环的迭代数（固定迭代 = 固定工作量，耗时只反映机器速度） */
const CPU_LOOP_ITERATIONS = 20_000_000;

// 共享数据基线自愈：任何前序用例删光库根后，本文件用例开始前重建共享组根
test.beforeAll(async ({ request }) => {
  await ensureSharedRoots(request);
});

test.describe('分片权重基线', () => {
  /**
   * 正常 - 固定工作量基线应完成固定步骤
   * 场景：解析共享只读卷 sample-one-page → 固定次数卷列表 API 往返 → 画廊首屏 →
   *       阅读器首图加载 → 页面内固定 CPU 循环
   * 预期：各步骤均完成（响应结构有效 / 卡片可见 / 首图 loaded），不断言耗时
   * 覆盖：分片权重基线的 100 基数基准（e2e/shard-weights.mjs）
   */
  test('正常 - 固定工作量基线应完成固定步骤', async ({ page, request }) => {
    const volume = await resolveSharedVolume(request, 'sample-one-page');
    expect(volume.row.id).toBeGreaterThan(0);

    for (let i = 0; i < API_ROUND_TRIPS; i += 1) {
      const list = await listVolumes(request);
      expect(Array.isArray(list.items)).toBe(true);
    }

    await page.goto('/');
    await page.waitForLoadState('networkidle');
    await expect(page.locator('[data-testid="volume-card"]').first()).toBeVisible({ timeout: 10000 });

    await page.goto(`/read/${volume.row.id}`);
    await page.waitForLoadState('networkidle');
    const smartImage = page.locator('[data-testid="smart-image"][data-kind="static"]').first();
    await expect(smartImage).toBeVisible({ timeout: 5000 });
    const img = smartImage.locator('img');
    expect(await waitImageLoaded(img)).toBe(true);

    const acc = await page.evaluate((iterations) => {
      let x = 0x2545f491;
      let acc = 0;
      for (let i = 0; i < iterations; i += 1) {
        x ^= x << 13;
        x |= 0;
        x ^= x >>> 17;
        x ^= x << 5;
        x |= 0;
        acc = (acc + (x & 0xffff)) | 0;
      }
      return acc;
    }, CPU_LOOP_ITERATIONS);
    expect(typeof acc).toBe('number');
  });
});
