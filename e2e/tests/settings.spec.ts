/**
 * Copyright 2026 Arayuz
 * SPDX-License-Identifier: AGPL-3.0-only
 */

/**
 * 设置系统 e2e
 *
 * 覆盖功能域：设置系统
 *
 * 关键点：
 * - 后端设置读取与 schema 只返回已登记的可见字段
 * - 设置服务原样持久化字符串，卷模块负责范围与组合约束校验
 * - 卷页缓存与 IO 句柄生命周期热更新
 * - 前端设置值清洗（sanitizeValues）
 * - 前置：共享组根由 `ensureSharedRoots` 自愈注册
 */
import {
  test,
  expect,
  ensureSharedRoots,
  assertNoStrayRoots,
  seedSettings,
  readSettingRows,
  BASE_URL,
  DATA_DIR,
  type APIRequestContext,
  type SettingDbRow,
} from '../fixtures';
import { join } from 'path';

const DB_PATH = join(DATA_DIR, 'db', 'jiance.db');
const VISIBLE_SETTING_KEYS = [
  'compression_cache.cache_dir',
  'compression_cache.capacity',
  'compression_cache.threshold',
  'volume.thumbnail_max_edge',
  'volume.thumbnail_jpeg_quality',
  'volume.page_cache_max_entries',
  'volume.page_cache_max_bytes',
];
const HIDDEN_SETTING_KEYS = [
  'volume.io_handle_ttl_secs',
  'volume.io_sweep_interval_secs',
];

async function visibleSettings(request: APIRequestContext): Promise<Record<string, string>> {
  const response = await request.get(`${BASE_URL}/api/settings`);
  expect(response.ok()).toBeTruthy();
  return (await response.json()) as Record<string, string>;
}

async function pageCacheStats(request: APIRequestContext): Promise<{
  entries: number;
  total_bytes: number;
  max_entries: number;
  max_bytes: number;
}> {
  const response = await request.get(`${BASE_URL}/api/monitoring/page-cache`);
  expect(response.ok()).toBeTruthy();
  return (await response.json()) as {
    entries: number;
    total_bytes: number;
    max_entries: number;
    max_bytes: number;
  };
}

async function ioCacheStats(request: APIRequestContext): Promise<{
  open_handles: number;
  handle_ttl_secs: number;
  sweep_interval_secs: number;
}> {
  const response = await request.get(`${BASE_URL}/api/monitoring/io-cache`);
  expect(response.ok()).toBeTruthy();
  return (await response.json()) as {
    open_handles: number;
    handle_ttl_secs: number;
    sweep_interval_secs: number;
  };
}

function requiredSettingRows(): SettingDbRow[] {
  const rows = readSettingRows(DB_PATH);
  expect(rows, `e2e 数据目录内应可直读设置行：${DB_PATH}`).not.toBeNull();
  return rows!;
}

function storedValue(rows: SettingDbRow[], fullKey: string): string | null {
  const [module, key] = fullKey.split('.');
  return rows.find((row) => row.module === module && row.key === key)?.value ?? null;
}

// 共享数据基线自愈：任何前序用例删光库根后，本文件用例开始前重建共享组根
test.beforeAll(async ({ request }) => {
  await ensureSharedRoots(request);
});

test.describe('Settings API', () => {
  // 覆盖：GET /settings 只返回已登记模块的可见字段
  test('正常 - 查询 settings 在卷与压缩包缓存模块已登记时应该只返回可见字段', async ({ request }) => {
    const settings = await visibleSettings(request);

    expect(Object.keys(settings).sort()).toEqual([...VISIBLE_SETTING_KEYS].sort());
    for (const key of HIDDEN_SETTING_KEYS) {
      expect(settings).not.toHaveProperty(key);
    }
  });

  // 覆盖：GET /settings/schema 过滤隐藏字段
  test('正常 - 查询 settings schema 在卷与压缩包缓存模块已登记时应该只包含可见字段', async ({ request }) => {
    const response = await request.get(`${BASE_URL}/api/settings/schema`);
    expect(response.ok()).toBeTruthy();
    const schema = (await response.json()) as Array<{
      module: string;
      fields: Array<{ key: string; visible: boolean }>;
    }>;
    const fields = schema.flatMap((module) => module.fields);
    const keys = schema
      .flatMap((module) => module.fields.map((field) => `${module.module}.${field.key}`))
      .sort();

    expect(keys).toEqual([...VISIBLE_SETTING_KEYS].sort());
    expect(fields.every((field) => field.visible)).toBeTruthy();
    for (const key of HIDDEN_SETTING_KEYS) {
      expect(keys).not.toContain(key);
    }
  });

  // 覆盖：合法设置立即返回最新值，并以原始字符串写入 setting 行
  test('正常 - PATCH settings 在提交可见页缓存字段后应该持久化原始字符串并返回最新值', async ({
    request,
  }) => {
    const before = await visibleSettings(request);
    const origEntries = before['volume.page_cache_max_entries']!;
    const origBytes = before['volume.page_cache_max_bytes']!;
    const nextEntries = '0256';
    const nextBytes = '0134217728';
    try {
      const patchRes = await request.patch(`${BASE_URL}/api/settings`, {
        data: {
          'volume.page_cache_max_entries': nextEntries,
          'volume.page_cache_max_bytes': nextBytes,
        },
      });
      expect(patchRes.ok()).toBeTruthy();
      const patched = (await patchRes.json()) as Record<string, string>;
      expect(patched['volume.page_cache_max_entries']).toBe(nextEntries);
      expect(patched['volume.page_cache_max_bytes']).toBe(nextBytes);

      const rows = requiredSettingRows();
      expect(storedValue(rows, 'volume.page_cache_max_entries')).toBe(nextEntries);
      expect(storedValue(rows, 'volume.page_cache_max_bytes')).toBe(nextBytes);

      const after = await visibleSettings(request);
      expect(after['volume.page_cache_max_entries']).toBe(nextEntries);
      expect(after['volume.page_cache_max_bytes']).toBe(nextBytes);
    } finally {
      const restore = await request.patch(`${BASE_URL}/api/settings`, {
        data: {
          'volume.page_cache_max_entries': origEntries,
          'volume.page_cache_max_bytes': origBytes,
        },
      });
      expect(restore.ok()).toBeTruthy();
    }
  });

  // 覆盖：未知完整键与合法变更并存时，注册表在模块应用前拒绝整批
  test('异常 - PATCH settings 在未知键与合法变更并存时应该在模块应用前返回 400', async ({
    request,
  }) => {
    const key = 'volume.page_cache_max_entries';
    const before = await visibleSettings(request);
    const original = before[key]!;
    const rowsBefore = requiredSettingRows();
    const statsBefore = await pageCacheStats(request);
    try {
      const res = await request.patch(`${BASE_URL}/api/settings`, {
        data: { nosuchkey: '1', [key]: '512' },
      });
      expect(res.status()).toBe(400);
      const body = await res.json();
      expect(body.error).toContain('Invalid setting key');

      expect(requiredSettingRows()).toEqual(rowsBefore);
      expect(await pageCacheStats(request)).toEqual(statsBefore);
      expect(await visibleSettings(request)).toEqual(before);
    } finally {
      const current = await visibleSettings(request);
      if (current[key] !== original) {
        const restore = await request.patch(`${BASE_URL}/api/settings`, { data: { [key]: original } });
        expect(restore.ok()).toBeTruthy();
      }
    }
  });

  // 覆盖：volume 模块拒绝越界值，服务不写库且页缓存运行态不变
  test('异常 - PATCH settings 在提交越界设置值时应该由 volume 返回 400 并保持原值', async ({
    request,
  }) => {
    const key = 'volume.page_cache_max_entries';
    const before = await visibleSettings(request);
    const original = before[key]!;
    const rowsBefore = requiredSettingRows();
    const statsBefore = await pageCacheStats(request);
    try {
      const res = await request.patch(`${BASE_URL}/api/settings`, {
        data: { [key]: '999999' },
      });
      expect(res.status()).toBe(400);
      const body = await res.json();
      expect(body.error).toContain('volume.page_cache_max_entries');
      expect(body.error).toContain('超出接受范围');

      expect(requiredSettingRows()).toEqual(rowsBefore);
      expect(await pageCacheStats(request)).toEqual(statsBefore);
      expect((await visibleSettings(request))[key]).toBe(original);
    } finally {
      const current = await visibleSettings(request);
      if (current[key] !== original) {
        const restore = await request.patch(`${BASE_URL}/api/settings`, { data: { [key]: original } });
        expect(restore.ok()).toBeTruthy();
      }
    }
  });

  // 覆盖：volume 模块拒绝非整数字符串，服务不解析且不写库
  test('异常 - PATCH settings 在提交非整数设置值时应该由 volume 返回 400 并保持原值', async ({
    request,
  }) => {
    const key = 'volume.page_cache_max_entries';
    const before = await visibleSettings(request);
    const original = before[key]!;
    const rowsBefore = requiredSettingRows();
    const statsBefore = await pageCacheStats(request);
    try {
      const res = await request.patch(`${BASE_URL}/api/settings`, {
        data: { [key]: 'many' },
      });
      expect(res.status()).toBe(400);
      const body = await res.json();
      expect(body.error).toContain('volume.page_cache_max_entries');
      expect(body.error).toContain('必须是整数');

      expect(requiredSettingRows()).toEqual(rowsBefore);
      expect(await pageCacheStats(request)).toEqual(statsBefore);
      expect((await visibleSettings(request))[key]).toBe(original);
    } finally {
      const current = await visibleSettings(request);
      if (current[key] !== original) {
        const restore = await request.patch(`${BASE_URL}/api/settings`, { data: { [key]: original } });
        expect(restore.ok()).toBeTruthy();
      }
    }
  });

  // 覆盖：隐藏 IO 字段参与全量配置，清扫间隔大于 TTL 时整体拒绝且运行态不变
  test('异常 - PATCH settings 在隐藏字段组合非法时应该由 volume 返回 400 并保持原值', async ({
    request,
  }) => {
    const before = await visibleSettings(request);
    const rowsBefore = requiredSettingRows();
    const statsBefore = await ioCacheStats(request);
    try {
      const res = await request.patch(`${BASE_URL}/api/settings`, {
        data: {
          'volume.io_handle_ttl_secs': '1',
          'volume.io_sweep_interval_secs': '60',
        },
      });
      expect(res.status()).toBe(400);
      const body = await res.json();
      expect(body.error).toContain('volume.io_sweep_interval_secs');
      expect(body.error).toContain('volume.io_handle_ttl_secs');
      expect(body.error).toContain('must be <=');

      expect(requiredSettingRows()).toEqual(rowsBefore);
      expect(await ioCacheStats(request)).toEqual(statsBefore);
      expect(await visibleSettings(request)).toEqual(before);
    } finally {
      const current = await ioCacheStats(request);
      if (
        current.handle_ttl_secs !== statsBefore.handle_ttl_secs ||
        current.sweep_interval_secs !== statsBefore.sweep_interval_secs
      ) {
        const restore = await request.patch(`${BASE_URL}/api/settings`, {
          data: {
            'volume.io_handle_ttl_secs': String(statsBefore.handle_ttl_secs),
            'volume.io_sweep_interval_secs': String(statsBefore.sweep_interval_secs),
          },
        });
        expect(restore.ok()).toBeTruthy();
      }
    }
  });

  // 覆盖：隐藏 IO 字段合法时即时落到句柄生命周期配置，并以原始字符串写库
  test('正常 - 热更新 volume.io_handle_ttl_secs 在合法值时应该即时改变监控统计', async ({
    request,
  }) => {
    const before = await ioCacheStats(request);
    const originalRaw = storedValue(requiredSettingRows(), 'volume.io_handle_ttl_secs');
    const restoreValue = originalRaw ?? String(before.handle_ttl_secs);
    try {
      const patchRes = await request.patch(`${BASE_URL}/api/settings`, {
        data: { 'volume.io_handle_ttl_secs': '45' },
      });
      expect(patchRes.ok()).toBeTruthy();

      const stats = await ioCacheStats(request);
      expect(stats.handle_ttl_secs, '设置改动应即时落到 io 服务缓存').toBe(45);
      expect(stats.sweep_interval_secs).toBe(before.sweep_interval_secs);
      expect(storedValue(requiredSettingRows(), 'volume.io_handle_ttl_secs')).toBe('45');
    } finally {
      const restore = await request.patch(`${BASE_URL}/api/settings`, {
        data: { 'volume.io_handle_ttl_secs': restoreValue },
      });
      expect(restore.ok()).toBeTruthy();
    }

    const restored = await ioCacheStats(request);
    expect(restored.handle_ttl_secs, '恢复原值后统计回到原值').toBe(before.handle_ttl_secs);
    expect(restored.sweep_interval_secs).toBe(before.sweep_interval_secs);
  });

  // 覆盖：合法页缓存全量配置即时更新条目数与字节上限，恢复后回到原值
  test('正常 - 更新 volume 页缓存上限在合法值时应该即时改变页缓存统计', async ({ request }) => {
    const before = await visibleSettings(request);
    const rowsBefore = requiredSettingRows();
    const origEntries = before['volume.page_cache_max_entries']!;
    const origBytes = before['volume.page_cache_max_bytes']!;
    const restoreEntries = storedValue(rowsBefore, 'volume.page_cache_max_entries') ?? origEntries;
    const restoreBytes = storedValue(rowsBefore, 'volume.page_cache_max_bytes') ?? origBytes;
    const nextEntries = 256;
    const nextBytes = 128 * 1024 * 1024;
    try {
      const patchRes = await request.patch(`${BASE_URL}/api/settings`, {
        data: {
          'volume.page_cache_max_entries': String(nextEntries),
          'volume.page_cache_max_bytes': String(nextBytes),
        },
      });
      expect(patchRes.ok()).toBeTruthy();

      const stats = await pageCacheStats(request);
      expect(stats.max_entries, '条目上限应即时落到页缓存').toBe(nextEntries);
      expect(stats.max_bytes, '内存上限应按存储字节即时落到页缓存').toBe(nextBytes);
    } finally {
      const restore = await request.patch(`${BASE_URL}/api/settings`, {
        data: {
          'volume.page_cache_max_entries': restoreEntries,
          'volume.page_cache_max_bytes': restoreBytes,
        },
      });
      expect(restore.ok()).toBeTruthy();
    }

    const restored = await pageCacheStats(request);
    expect(restored.max_entries, '恢复原值后条目上限回到原值').toBe(Number(origEntries));
    expect(restored.max_bytes, '恢复原值后内存上限按存储字节回到原值').toBe(Number(origBytes));
  });
});

test.describe('Settings Persist Sanitize', () => {
  // 覆盖：sanitizeValues 缺失字段补 default_value、persist merge 清洗
  test('正常 - 设置页在 localStorage 缺失字段时应该显示默认值', async ({ page }) => {
    await page.goto('/');
    await page.waitForLoadState('networkidle');

    await seedSettings(page, { 'gallery.hover_delay': '1000' });
    await page.reload();
    await page.waitForLoadState('networkidle');

    await page.locator('button[aria-label="设置"]').click();
    await expect(page.getByLabel('悬停延迟（毫秒）')).toHaveValue('1000', { timeout: 3000 });
    await expect(page.getByLabel('预览缩略图数')).toHaveValue('5');
    await expect(page.getByLabel('导航浮窗侧边')).toHaveValue('left');
  });

  // 覆盖：sanitizeValues number 钳位 + 缺失字段补默认值
  test('异常 - 设置页在 localStorage 越界值与缺失字段并存时应该钳位并补默认值', async ({ page }) => {
    await page.goto('/');
    await page.waitForLoadState('networkidle');

    await seedSettings(page, { 'gallery.hover_delay': '9999' });
    await page.reload();
    await page.waitForLoadState('networkidle');

    await page.locator('button[aria-label="设置"]').click();
    await expect(page.getByLabel('悬停延迟（毫秒）')).toHaveValue('5000', { timeout: 3000 });
    await expect(page.getByLabel('预览缩略图数')).toHaveValue('5');
  });
});

test.describe('Settings Save Persist', () => {
  test.afterAll(async ({ request }) => {
    await assertNoStrayRoots(request);
  });

  // 覆盖：SettingsPage dirtyValues → saveBatch → sanitize + persist，并在用例结束恢复原值
  test('正常 - 修改设置面板中 visible 设置后应即时保存生效', async ({ page }) => {
    await page.goto('/');
    await page.waitForLoadState('networkidle');
    await page.locator('[data-testid="pager-nav"]').waitFor({ timeout: 10000 });

    const settingsButton = page.locator('button[aria-label="设置"]');
    await settingsButton.click();
    const sideSelect = page.getByLabel('导航浮窗侧边');
    await expect(sideSelect).toBeVisible({ timeout: 3000 });
    const original = await sideSelect.inputValue();
    const next = original === 'right' ? 'left' : 'right';
    try {
      await sideSelect.selectOption(next);
      await page.getByRole('button', { name: '保存' }).click();
      await expect(sideSelect).not.toBeVisible({ timeout: 1000 });

      await expect
        .poll(async () =>
          page.evaluate(() => {
            const raw = localStorage.getItem('jiance-settings');
            if (!raw) return null;
            try {
              return JSON.parse(raw).state?.values?.['reader.navigator_side'] ?? null;
            } catch {
              return null;
            }
          }),
        )
        .toBe(next);

      await settingsButton.click();
      await expect(sideSelect).toHaveValue(next, { timeout: 3000 });
    } finally {
      if (!(await sideSelect.isVisible())) {
        await settingsButton.click();
      }
      const current = await sideSelect.inputValue();
      if (current !== original) {
        await sideSelect.selectOption(original);
        await page.getByRole('button', { name: '保存' }).click();
        await expect(sideSelect).not.toBeVisible({ timeout: 1000 });
      }
    }

    await expect
      .poll(async () =>
        page.evaluate(() => {
          const raw = localStorage.getItem('jiance-settings');
          if (!raw) return null;
          try {
            return JSON.parse(raw).state?.values?.['reader.navigator_side'] ?? null;
          } catch {
            return null;
          }
        }),
      )
      .toBe(original);
  });
});
