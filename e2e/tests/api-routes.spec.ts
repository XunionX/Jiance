/**
 * Copyright 2026 Arayuz
 * SPDX-License-Identifier: AGPL-3.0-only
 */

/**
 * 固定路由表 e2e
 *
 * 覆盖功能域：对外 API 路由面（通用字典口子的删除与三个固定字典端点）
 *
 * 关键点：
 * - 通用字典口子 `/api/dict` 不接受任意域参数、已从路由表删除 → 404
 * - 三个固定字典端点各只读一个域，返回 `[{value, label}]`（取值 + 显示名，不暴露库表列）
 * - 三个固定字典端点按域声明次序返回：label-types path → bracket → manual、volume-kinds folder → zip → 7z → rar、scan-modes complete → quick
 * - 字典端点只读库表、不触碰卷数据，无需共享组根前置
 */
import { test, expect, BASE_URL } from '../fixtures';

test.describe('Dictionary routes', () => {
  test('异常 - 通用字典查询路由在口子删除后应该返回 404', async ({ request }) => {
    const res = await request.get(`${BASE_URL}/api/dict?domain=label_type`);
    expect(res.status()).toBe(404);
  });

  test('正常 - 三个固定字典端点在库就绪时应该各返回 200 与 value/label 条目', async ({ request }) => {
    for (const path of ['/api/label-types', '/api/volume-kinds', '/api/scan-modes']) {
      const res = await request.get(`${BASE_URL}${path}`);
      expect(res.status(), `${path} 应返回 200`).toBe(200);
      const items = (await res.json()) as Array<Record<string, unknown>>;
      expect(Array.isArray(items), `${path} 应返回数组`).toBe(true);
      expect(items.length, `${path} 的域应有条目`).toBeGreaterThan(0);
      for (const item of items) {
        expect(typeof item.value, `${path} 每项应含 value`).toBe('string');
        expect(typeof item.label, `${path} 每项应含 label`).toBe('string');
        expect(Object.keys(item).sort(), `${path} 对外形状只含 value / label`).toEqual(['label', 'value']);
      }
    }
  });

  /**
   * 正常 - 三个固定字典端点在库就绪时应该按域声明次序返回条目
   * 场景：依次查询 /api/label-types、/api/volume-kinds、/api/scan-modes
   * 预期：value 序列分别为 path→bracket→manual、folder→zip→7z→rar、complete→quick；每项仍仅 value / label 两键
   * 覆盖：字典域条目按声明 order 升序返回（docs/数据库管理.md）
   */
  test('正常 - 三个固定字典端点在库就绪时应该按域声明次序返回条目', async ({ request }) => {
    const expected: ReadonlyArray<{ path: string; values: string[] }> = [
      { path: '/api/label-types', values: ['path', 'bracket', 'manual'] },
      { path: '/api/volume-kinds', values: ['folder', 'zip', '7z', 'rar'] },
      { path: '/api/scan-modes', values: ['complete', 'quick'] },
    ];
    for (const { path, values } of expected) {
      const res = await request.get(`${BASE_URL}${path}`);
      expect(res.status(), `${path} 应返回 200`).toBe(200);
      const items = (await res.json()) as Array<Record<string, unknown>>;
      expect(items.map((item) => item.value), `${path} 的 value 序列应按域声明次序`).toEqual(values);
      for (const item of items) {
        expect(Object.keys(item).sort(), `${path} 每项对外形状只含 value / label`).toEqual(['label', 'value']);
      }
    }
  });
});
