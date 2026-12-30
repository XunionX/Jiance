/**
 * Copyright 2026 Arayuz
 * SPDX-License-Identifier: AGPL-3.0-only
 */

/**
 * 标签 e2e
 *
 * 覆盖功能域：标签
 *
 * 关键点：
 * - 标签 CRUD / 类型与权限 / 禁用与启用语义
 * - 画廊标签过滤；标签管理面板；path 标签随扫描同步
 * - 来源标签维护：移动 / 改名 / 删卷联动重算与清理，manual 标签不在来源清理范围内
 * - 标签重算：来源清单、非法请求无副作用、全库幂等对齐、补建与未选来源隔离、禁用标签保留、前端重算弹窗正常与失败提示
 * - 前置：共享组根由 `ensureSharedRoots` 自愈注册；改数据用例只在私有根内构造数据（用完删根）
 */
import {
  test,
  expect,
  ensureSharedRoots,
  assertNoStrayRoots,
  collectPageErrors,
  createPrivateRoot,
  cleanupPrivateRoot,
  cleanupAllPrivateRoots,
  countVolumeLabelMappings,
  DATA_DIR,
  PRIVATE_ROOTS_BASE,
  createUniqueFolderVolume,
  FOLDER_PAGE_SOURCE,
  BASE_URL,
  routeTransientFailure,
  type APIRequestContext,
  type PrivateRoot,
} from '../fixtures';
import * as fs from 'fs';
import { join } from 'path';

// 共享数据基线自愈：任何前序用例删光库根后，本文件用例开始前重建共享组根
test.beforeAll(async ({ request }) => {
  await ensureSharedRoots(request);
});

test.describe('Labels API', () => {
  test('正常 - 查询 labels 应返回数组', async ({ request }) => {
    const response = await request.get(`${BASE_URL}/api/labels`);
    expect(response.ok()).toBeTruthy();
    const labels = await response.json();
    expect(Array.isArray(labels)).toBeTruthy();
  });

  /**
   * `GET /labels` 列表行携带后端算好的 `can_disable`：已注册自动来源（path / bracket）= true，manual = false。
   * 未注册类型（如 repeated text recognition）不可经 API 构造，其 can_disable 判定不在 e2e 可观测范围内。
   */
  test('正常 - labels 列表行应带 can_disable 且取值随来源注册表', async ({ request }) => {
    const { label: pathLabel, priv } = await ensurePathLabel(request);
    const created = await request.post(`${BASE_URL}/api/labels`, { data: { name: 'can-disable-check' } });
    expect(created.ok()).toBeTruthy();
    const manualLabel = (await created.json()) as { id: number };
    try {
      const list = (await (await request.get(`${BASE_URL}/api/labels`)).json()) as Array<{
        id: number;
        type: string;
        can_disable: boolean;
      }>;
      list.forEach((l) => expect(typeof l.can_disable).toBe('boolean'));
      expect(list.find((l) => l.id === pathLabel.id)?.can_disable).toBe(true);
      expect(list.find((l) => l.id === manualLabel.id)?.can_disable).toBe(false);
    } finally {
      await request.delete(`${BASE_URL}/api/labels/${manualLabel.id}`);
      if (priv) await cleanupPrivateRoot(request, priv);
    }
  });

  test('正常 - 创建 manual 标签应返回其名称与类型', async ({ request }) => {
    const res = await request.post(`${BASE_URL}/api/labels`, { data: { name: 'e2e-test' } });
    expect(res.ok()).toBeTruthy();
    const label = await res.json();
    try {
      expect(label.name).toBe('e2e-test');
      expect(label.type).toBe('manual');
      expect(label.disabled).toBe(false);
    } finally {
      await request.delete(`${BASE_URL}/api/labels/${label.id}`);
    }
  });

  test('正常 - 重命名 manual 标签应返回新名称', async ({ request }) => {
    const created = await request.post(`${BASE_URL}/api/labels`, { data: { name: 'e2e-rename-src' } });
    expect(created.ok()).toBeTruthy();
    const target = await created.json();
    try {
      const res = await request.put(`${BASE_URL}/api/labels/${target.id}/rename`, { data: { name: 'e2e-renamed' } });
      expect(res.ok()).toBeTruthy();
      const label = await res.json();
      expect(label.name).toBe('e2e-renamed');
    } finally {
      await request.delete(`${BASE_URL}/api/labels/${target.id}`);
    }
  });

  test('异常 - 重命名标签为空名应返回 400', async ({ request }) => {
    const created = await request.post(`${BASE_URL}/api/labels`, { data: { name: 'e2e-empty-rename' } });
    expect(created.ok()).toBeTruthy();
    const target = await created.json();
    try {
      const res = await request.put(`${BASE_URL}/api/labels/${target.id}/rename`, { data: { name: '' } });
      expect(res.status()).toBe(400);
    } finally {
      await request.delete(`${BASE_URL}/api/labels/${target.id}`);
    }
  });

  test('异常 - 重命名标签与其他标签重名应返回 409', async ({ request }) => {
    const created = await request.post(`${BASE_URL}/api/labels`, { data: { name: 'e2e-collide-target' } });
    expect(created.ok()).toBeTruthy();
    const target = await created.json();
    try {
      // create another label to collide with
      await request.post(`${BASE_URL}/api/labels`, { data: { name: 'collider' } });
      const res = await request.put(`${BASE_URL}/api/labels/${target.id}/rename`, { data: { name: 'collider' } });
      expect(res.status()).toBe(409);
    } finally {
      await request.delete(`${BASE_URL}/api/labels/${target.id}`);
      // clean up
      const list = await (await request.get(`${BASE_URL}/api/labels`)).json();
      const collider = list.find((l: any) => l.name === 'collider');
      if (collider) await request.delete(`${BASE_URL}/api/labels/${collider.id}`);
    }
  });

  test('异常 - 禁用 manual 标签应返回 400', async ({ request }) => {
    const created = await request.post(`${BASE_URL}/api/labels`, { data: { name: 'e2e-disable-target' } });
    expect(created.ok()).toBeTruthy();
    const target = await created.json();
    try {
      const res = await request.put(`${BASE_URL}/api/labels/${target.id}/disabled`, { data: { disabled: true } });
      expect(res.status()).toBe(400);
    } finally {
      await request.delete(`${BASE_URL}/api/labels/${target.id}`);
    }
  });

  test('正常 - 删除 manual 标签后列表应不再包含它', async ({ request }) => {
    const created = await request.post(`${BASE_URL}/api/labels`, { data: { name: 'e2e-delete-target' } });
    expect(created.ok()).toBeTruthy();
    const target = await created.json();
    try {
      const res = await request.delete(`${BASE_URL}/api/labels/${target.id}`);
      expect(res.ok()).toBeTruthy();
      // verify gone
      const getRes = await request.get(`${BASE_URL}/api/labels`);
      const labels = await getRes.json();
      expect(labels.find((l: any) => l.id === target.id)).toBeUndefined();
    } finally {
      await request.delete(`${BASE_URL}/api/labels/${target.id}`);
    }
  });

  test('正常 - 按类型过滤 labels 应只返回该类型', async ({ request }) => {
    const res = await request.get(`${BASE_URL}/api/labels?type=manual`);
    expect(res.ok()).toBeTruthy();
    const labels = await res.json();
    labels.forEach((l: any) => expect(l.type).toBe('manual'));
  });

  test('正常 - 按禁用状态过滤 labels 应只返回已禁用项', async ({ request }) => {
    const res = await request.get(`${BASE_URL}/api/labels?disabled=1`);
    expect(res.ok()).toBeTruthy();
    const labels = await res.json();
    labels.forEach((l: any) => expect(l.disabled).toBe(true));
  });

  test('正常 - 按名称搜索 labels 应返回名称包含关键词的项', async ({ request }) => {
    const res = await request.get(`${BASE_URL}/api/labels?q=e2e`);
    expect(res.ok()).toBeTruthy();
    const labels = await res.json();
    labels.forEach((l: any) => expect(l.name).toContain('e2e'));
  });

  /**
   * 确保存在一个 path 类型标签（"系列A"），不存在则用私有根构造：
   * 私有根下建 `<root>/系列A/<唯一命名 folder 卷>` 并扫描（路径段扫描联动生成 path 标签）。
   * 私有卷内部文件名带根名前缀，与共享卷内容互异——避免拷贝共享卷被内容指纹去重折叠。
   * 返回 { label, priv }；priv 非空时由调用方负责 `cleanupPrivateRoot`（构造中途异常由本函数自行回收）。
   */
  async function ensurePathLabel(request: APIRequestContext) {
    let target = (await (await request.get(`${BASE_URL}/api/labels?type=path`)).json()).find(
      (l: any) => l.name === '系列A',
    );
    if (target) return { label: target, priv: null as PrivateRoot | null };

    const priv = await createPrivateRoot(request, 'priv-api__path-label');
    try {
      priv.addFolderVolume('label_vol', { segment: '系列A' });
      await priv.sync();
      target = (await (await request.get(`${BASE_URL}/api/labels?type=path`)).json()).find(
        (l: any) => l.name === '系列A',
      );
      expect(target, '应存在可用的 path 类型标签').toBeDefined();
      return { label: target, priv };
    } catch (error) {
      await cleanupPrivateRoot(request, priv);
      throw error;
    }
  }

  test('正常 - 扫描含路径段的库根后应自动生成 path 类型标签', async ({ request }) => {
    const { label, priv } = await ensurePathLabel(request);
    try {
      expect(label.type).toBe('path');
    } finally {
      if (priv) await cleanupPrivateRoot(request, priv);
    }
  });

  test('正常 - 禁用 path 标签后应生效且列表过滤掉禁用项', async ({ request }) => {
    const { label, priv } = await ensurePathLabel(request);
    try {
      const putRes = await request.put(`${BASE_URL}/api/labels/${label.id}/disabled`, {
        data: { disabled: true },
      });
      expect(putRes.ok()).toBeTruthy();
      const updated = await putRes.json();
      expect(updated.disabled).toBe(true);

      const disabledList = await (await request.get(`${BASE_URL}/api/labels?disabled=1`)).json();
      expect(disabledList.some((l: any) => l.id === label.id)).toBeTruthy();
      const enabledList = await (await request.get(`${BASE_URL}/api/labels?disabled=0`)).json();
      expect(enabledList.some((l: any) => l.id === label.id)).toBeFalsy();
    } finally {
      // 恢复为启用，避免影响其他用例
      await request.put(`${BASE_URL}/api/labels/${label.id}/disabled`, { data: { disabled: false } });
      if (priv) await cleanupPrivateRoot(request, priv);
    }
  });

  test('异常 - 创建重复 type+name 标签应返回 409', async ({ request }) => {
    const name = 'dup-409-check';
    const first = await request.post(`${BASE_URL}/api/labels`, { data: { name } });
    expect(first.ok()).toBeTruthy();
    const label = await first.json();
    try {
      const dup = await request.post(`${BASE_URL}/api/labels`, { data: { name } });
      expect(dup.status()).toBe(409);
    } finally {
      await request.delete(`${BASE_URL}/api/labels/${label.id}`);
    }
  });

  test('异常 - 删除不存在的标签应返回 404', async ({ request }) => {
    const res = await request.delete(`${BASE_URL}/api/labels/99999999`);
    expect(res.status()).toBe(404);
  });

  test('异常 - 切换不存在标签的禁用状态应返回 404', async ({ request }) => {
    const res = await request.put(`${BASE_URL}/api/labels/99999999/disabled`, { data: { disabled: true } });
    expect(res.status()).toBe(404);
  });

  /**
   * 异常 - 自动来源 path 标签改名与删除应该返回 400 且标签保留
   * 场景：确保存在 path 标签「系列A」→ 尝试重命名为新名、再尝试删除
   * 预期：两个请求均返回 400；标签仍在列表中且名称与类型不变
   * 覆盖：标签类型权限（manual 可改名 / 删除，自动来源不可改名 / 删除，docs/标签.md）
   */
  test('异常 - 自动来源 path 标签改名与删除应该返回 400 且标签保留', async ({ request }) => {
    const { label, priv } = await ensurePathLabel(request);
    try {
      const renameRes = await request.put(`${BASE_URL}/api/labels/${label.id}/rename`, {
        data: { name: '系列A-不可改名' },
      });
      expect(renameRes.status()).toBe(400);

      const deleteRes = await request.delete(`${BASE_URL}/api/labels/${label.id}`);
      expect(deleteRes.status()).toBe(400);

      const labels = (await (await request.get(`${BASE_URL}/api/labels`)).json()) as Array<{
        id: number;
        type: string;
        name: string;
      }>;
      const kept = labels.find((l) => l.id === label.id);
      expect(kept, '自动来源标签实体应保留').toBeDefined();
      expect(kept!.name).toBe(label.name);
      expect(kept!.type).toBe('path');
    } finally {
      if (priv) await cleanupPrivateRoot(request, priv);
    }
  });

  /**
   * 正常 - 多标签过滤在卷分别命中不同选中标签时应该返回并集
   * 场景：私有根下构造三个带路径段的 folder 卷（并集甲段 / 并集乙段 / 并集丙段）并扫描生成 path 标签 →
   *       以 [并集甲段, 并集乙段] 两标签过滤查询
   * 预期：total 为 2，仅返回 union_vol_a 与 union_vol_b（并集，不命中 union_vol_c）
   * 覆盖：POST /api/volumes 多标签任一命中语义（docs/标签.md「画廊标签过滤」）；清理后无残留库根 / 标签
   */
  test('正常 - 多标签过滤在卷分别命中不同选中标签时应该返回并集', async ({ request }) => {
    const priv = await createPrivateRoot(request, 'priv-labels__multi-union');
    try {
      priv.addFolderVolume('union_vol_a', { segment: '并集甲段' });
      priv.addFolderVolume('union_vol_b', { segment: '并集乙段' });
      priv.addFolderVolume('union_vol_c', { segment: '并集丙段' });
      await priv.sync();

      const labels = (await (await request.get(`${BASE_URL}/api/labels?type=path`)).json()) as Array<{
        id: number;
        name: string;
      }>;
      const labelA = labels.find((l) => l.name === '并集甲段');
      expect(labelA, '扫描应生成 path 标签「并集甲段」').toBeDefined();
      const labelB = labels.find((l) => l.name === '并集乙段');
      expect(labelB, '扫描应生成 path 标签「并集乙段」').toBeDefined();

      const res = await request.post(`${BASE_URL}/api/volumes`, {
        data: { root: priv.rootId, label: [labelA!.id, labelB!.id], per_page: 200 },
      });
      expect(res.ok()).toBeTruthy();
      const body = (await res.json()) as { total: number; items: Array<{ display_title: string }> };
      expect(body.total, '两标签并集过滤应命中甲、乙两卷').toBe(2);
      expect(body.items.map((v) => v.display_title).sort()).toEqual(['union_vol_a', 'union_vol_b']);
    } finally {
      await cleanupPrivateRoot(request, priv);
    }
  });

  test.afterAll(async ({ request }) => {
    await assertNoStrayRoots(request);
  });
});

test.describe('Gallery Label Filter', () => {
  let ctx: APIRequestContext;
  const TAG_ROOT = join(PRIVATE_ROOTS_BASE, 'priv-gallery__label-filter');
  const TAG_SEG = join(TAG_ROOT, '系列A');
  let tagRootId: number;
  // 全部目录总卷数：beforeAll 实测（共享组卷 + 私有「系列A」卷），消除对 fixtures 卷数的硬编码假设
  let allTotalVolumes = 0;

  test.beforeAll(async ({ playwright }) => {
    // 构造含路径段「系列A」的私有库根：folder 卷目录置于 系列A/ 之下，其父目录相对路径即
    // 「系列A」→ 扫描自动生成 path 标签并关联该卷。同内容指纹去重生效后同内容副本会被
    // 折叠，故用目录名 / 内部图片文件名均唯一的 folder 卷保证真实入库
    ctx = await playwright.request.newContext({ baseURL: BASE_URL });
    fs.rmSync(TAG_ROOT, { recursive: true, force: true });
    createUniqueFolderVolume(TAG_SEG, 'series_volume_01', FOLDER_PAGE_SOURCE);
    const create = await ctx.post(`${BASE_URL}/api/library-roots`, { data: { path: TAG_ROOT } });
    expect(create.ok()).toBeTruthy();
    tagRootId = (await create.json()).id;
    const scanRes = await ctx.post(`${BASE_URL}/api/library-roots/scan`);
    expect(scanRes.ok()).toBeTruthy();
    await new Promise((r) => setTimeout(r, 2500));

    // 读取全部目录总卷数（以实测为准，已含刚入库的「系列A」卷），供「清空筛选恢复全部」断言使用
    const allRes = await ctx.post(`${BASE_URL}/api/volumes`, { data: { page: 0, per_page: 1 } });
    expect(allRes.ok()).toBeTruthy();
    allTotalVolumes = (await allRes.json()).total;

    // 防御：确保「系列A」标签处于启用状态（其他 spec 可能残留禁用）
    const labels = await (await ctx.get(`${BASE_URL}/api/labels?type=path`)).json();
    const target = labels.find((l: any) => l.name === '系列A');
    expect(target, '扫描应生成 path 标签「系列A」').toBeDefined();
    if (target.disabled) {
      await ctx.put(`${BASE_URL}/api/labels/${target.id}/disabled`, { data: { disabled: false } });
    }
  });

  test.afterAll(async () => {
    // 删除私有 root：走扫描删卷同一变更联动清来源标签关联与无引用标签；再回收目录
    await ctx.delete(`${BASE_URL}/api/library-roots/${tagRootId}`);
    fs.rmSync(TAG_ROOT, { recursive: true, force: true });
    await assertNoStrayRoots(ctx);
    await ctx.dispose();
  });

  /**
   * 正常 - 点击标签应过滤出对应卷
   * 场景：标签筛选面板勾选「系列A」→ 保存 → 画廊刷新
   * 预期：仅系列A 目录下的卷被过滤出（1 卷）；清空筛选后恢复全部卷（beforeAll 实测总卷数，不硬编码）
   * 覆盖：LabelPicker 选择 + setFilterLabels + refreshGallery 标签过滤
   */
  test('正常 - 点击标签应过滤出对应卷', async ({ page }) => {
    await page.goto('/');
    await page.waitForLoadState('networkidle');
    const cards = page.locator('[data-testid="volume-card"]');
    await cards.first().waitFor({ timeout: 10000 });

    // 打开标签筛选面板并勾选「系列A」
    await page.locator('button[title="标签筛选"]').click();
    await expect(page.getByRole('heading', { name: '选择标签' })).toBeVisible({ timeout: 3000 });
    await page.getByRole('button', { name: /系列A/ }).click();
    await page.getByRole('button', { name: '保存' }).click();

    // 仅带「系列A」标签的卷被过滤出
    await expect(cards).toHaveCount(1, { timeout: 5000 });

    // 清空筛选恢复全部（beforeAll 实测的全部目录总卷数，随 fixtures 卷数变化不再 off-by-one）
    await page.locator('button[title="清空筛选条件"]').click();
    await expect(cards).toHaveCount(allTotalVolumes, { timeout: 5000 });
  });
});

test.describe('Bracket Label Source', () => {
  let ctx: APIRequestContext;
  let priv: PrivateRoot;

  // folder 卷目录名即 display_title；开头括号组被自动提取为 bracket 标签。
  // 仅私有根内构造含括号标题的卷：一个有效标注、一个嵌套括号（整组跳过）、一个未闭合。
  test.beforeAll(async ({ playwright }) => {
    ctx = await playwright.request.newContext({ baseURL: BASE_URL });
    priv = await createPrivateRoot(ctx, 'priv-bracket__auto-tag');
    priv.addFolderVolume('[作者Z] 括号卷');
    priv.addFolderVolume('[嵌套[A]组]');
    priv.addFolderVolume('[未闭合');
    await priv.sync();
  });

  test.afterAll(async () => {
    // cleanupPrivateRoot 经删库根链路清来源标签关联与无引用标签，并回收目录
    await cleanupPrivateRoot(ctx, priv);
    await assertNoStrayRoots(ctx);
    await ctx.dispose();
  });

  test('正常 - 扫描含括号标题的卷后应该自动生成并关联 bracket 标签且可被标签过滤', async () => {
    const labels = (await (await ctx.get(`${BASE_URL}/api/labels?type=bracket`)).json()) as Array<{
      id: number;
      type: string;
      name: string;
      can_disable: boolean;
    }>;
    const tag = labels.find((l) => l.name === '作者Z');
    expect(tag, '扫描应自动生成 bracket 标签「作者Z」').toBeDefined();
    expect(tag!.type).toBe('bracket');
    expect(tag!.can_disable, 'bracket 为已注册来源，可禁用').toBe(true);

    // 画廊标签过滤：仅带该标签的卷被筛出
    const filtered = (await (
      await ctx.post(`${BASE_URL}/api/volumes`, { data: { label: [tag!.id], page: 0, per_page: 200 } })
    ).json()) as { total: number; items: Array<{ id: number; display_title: string }> };
    expect(filtered.total).toBe(1);
    const volume = filtered.items[0]!;
    expect(volume.display_title).toBe('[作者Z] 括号卷');

    // 卷详情带该 bracket 标签
    const detail = (await (await ctx.get(`${BASE_URL}/api/volumes/${volume.id}`)).json()) as {
      labels: Array<{ id: number; type: string }>;
    };
    expect(detail.labels.some((l) => l.id === tag!.id && l.type === 'bracket')).toBeTruthy();
  });

  test('正常 - 禁用 bracket 标签后读路径应该即时隐藏且启用后无需重扫即时恢复', async () => {
    const labels = (await (await ctx.get(`${BASE_URL}/api/labels?type=bracket`)).json()) as Array<{
      id: number;
      name: string;
    }>;
    const tag = labels.find((l) => l.name === '作者Z');
    expect(tag, '前置 bracket 标签「作者Z」缺失').toBeDefined();

    const before = (await (
      await ctx.post(`${BASE_URL}/api/volumes`, { data: { label: [tag!.id], page: 0, per_page: 200 } })
    ).json()) as { items: Array<{ id: number }> };
    const volumeId = before.items[0]!.id;

    try {
      const put = await ctx.put(`${BASE_URL}/api/labels/${tag!.id}/disabled`, { data: { disabled: true } });
      expect(put.ok()).toBeTruthy();

      // 标签选择器（disabled=0）即时不含禁用标签
      const visible = (await (await ctx.get(`${BASE_URL}/api/labels?type=bracket&disabled=0`)).json()) as Array<{
        id: number;
      }>;
      expect(visible.some((l) => l.id === tag!.id)).toBeFalsy();

      // 画廊过滤即时返回 0（根删除期间无重扫）
      const filtered = (await (
        await ctx.post(`${BASE_URL}/api/volumes`, { data: { label: [tag!.id], page: 0, per_page: 200 } })
      ).json()) as { total: number };
      expect(filtered.total).toBe(0);

      // 卷详情即时隐藏
      const detail = (await (await ctx.get(`${BASE_URL}/api/volumes/${volumeId}`)).json()) as {
        labels: Array<{ id: number }>;
      };
      expect(detail.labels.some((l) => l.id === tag!.id)).toBeFalsy();
    } finally {
      await ctx.put(`${BASE_URL}/api/labels/${tag!.id}/disabled`, { data: { disabled: false } });
    }

    // 启用后无需重扫即时恢复
    const restored = (await (
      await ctx.post(`${BASE_URL}/api/volumes`, { data: { label: [tag!.id], page: 0, per_page: 200 } })
    ).json()) as { total: number };
    expect(restored.total).toBe(1);
    const detail = (await (await ctx.get(`${BASE_URL}/api/volumes/${volumeId}`)).json()) as {
      labels: Array<{ id: number }>;
    };
    expect(detail.labels.some((l) => l.id === tag!.id)).toBeTruthy();
  });

  test('异常 - 标题含嵌套括号或未闭合括号时应该不生成 bracket 标签', async () => {
    const labels = (await (await ctx.get(`${BASE_URL}/api/labels?type=bracket`)).json()) as Array<{ name: string }>;
    const names = labels.map((l) => l.name);
    expect(names).not.toContain('嵌套');
    expect(names).not.toContain('未闭合');

    for (const title of ['[嵌套[A]组]', '[未闭合']) {
      const page = (await (
        await ctx.post(`${BASE_URL}/api/volumes`, { data: { q: title, page: 0, per_page: 200 } })
      ).json()) as { items: Array<{ id: number; display_title: string }> };
      const volume = page.items.find((v) => v.display_title === title);
      expect(volume, `卷「${title}」应已入库`).toBeDefined();
      const detail = (await (await ctx.get(`${BASE_URL}/api/volumes/${volume!.id}`)).json()) as {
        labels: Array<{ type: string }>;
      };
      expect(detail.labels.filter((l) => l.type === 'bracket').length, `卷「${title}」不应带 bracket 标签`).toBe(0);
    }
  });
});

test.describe('Bracket Rename Relabel', () => {
  let ctx: APIRequestContext;
  let priv: PrivateRoot;

  // 同目录原地改名：卷目录名（display_title）变化、目录内清单不变 → 完整扫描经内容指纹兜底
  // 按指纹匹配更新卷记录（卷 id 延续），bracket 标签按新标题重算。两个卷分别覆盖有括号新标题与无括号新标题。
  test.beforeAll(async ({ playwright }) => {
    ctx = await playwright.request.newContext({ baseURL: BASE_URL });
    priv = await createPrivateRoot(ctx, 'priv-labels__bracket-rename');
    priv.addFolderVolume('[旧名作者] 正常卷');
    priv.addFolderVolume('[要改名作者] 空标签卷');
    await priv.sync();
  });

  test.afterAll(async () => {
    // cleanupPrivateRoot 经删库根链路清来源标签关联与无引用标签，并回收目录
    await cleanupPrivateRoot(ctx, priv);
    await assertNoStrayRoots(ctx);
    await ctx.dispose();
  });

  /** 读单卷详情的 bracket 标签名（读路径已过滤禁用标签）。 */
  async function bracketTagNames(volumeId: number): Promise<string[]> {
    const detail = (await (await ctx.get(`${BASE_URL}/api/volumes/${volumeId}`)).json()) as {
      labels: Array<{ type: string; name: string }>;
    };
    return detail.labels.filter((l) => l.type === 'bracket').map((l) => l.name);
  }

  test('正常 - 同目录原地改名后完整扫描应该延续卷 id 并按新标题更新 bracket 标签', async () => {
    const before = await priv.resolveVolume('[旧名作者] 正常卷');

    // 仅改目录名（同父目录）：目录内文件名不变 → 内容指纹不变 → 完整扫描经兜底指纹匹配
    fs.renameSync(
      join(priv.dir, '[旧名作者] 正常卷'),
      join(priv.dir, '[新名作者] 正常卷'),
    );
    await priv.sync();

    const after = await priv.resolveVolume('[新名作者] 正常卷');
    expect(after.id, '原地改名经指纹兜底匹配，卷 id 应延续').toBe(before.id);

    const names = await bracketTagNames(after.id);
    expect(names, '卷详情 bracket 标签应更新为新标题提取结果').toContain('新名作者');
    expect(names, '旧标题的 bracket 标签不应再关联该卷').not.toContain('旧名作者');

    const labels = (await (await ctx.get(`${BASE_URL}/api/labels?type=bracket`)).json()) as Array<{
      name: string;
    }>;
    const all = labels.map((l) => l.name);
    expect(all, '改名后无引用的旧 bracket 标签实体应被删除').not.toContain('旧名作者');
    expect(all, '新 bracket 标签实体应存在').toContain('新名作者');
  });

  test('异常 - 改名后新标题无可提取括号组时应该清空该卷 bracket 标签', async () => {
    const before = await priv.resolveVolume('[要改名作者] 空标签卷');

    fs.renameSync(
      join(priv.dir, '[要改名作者] 空标签卷'),
      join(priv.dir, '无括号新名'),
    );
    await priv.sync();

    const after = await priv.resolveVolume('无括号新名');
    expect(after.id, '原地改名经指纹兜底匹配，卷 id 应延续').toBe(before.id);
    expect(await bracketTagNames(after.id), '无括号新标题不应再带任何 bracket 标签').toEqual([]);
  });
});

test.describe('Source Label Maintenance', () => {
  let ctx: APIRequestContext;

  test.beforeAll(async ({ playwright }) => {
    ctx = await playwright.request.newContext({ baseURL: BASE_URL });
  });

  test.afterAll(async () => {
    await cleanupAllPrivateRoots(ctx);
    await assertNoStrayRoots(ctx);
    await ctx.dispose();
  });

  /** 单卷详情中指定类型的标签名（读路径已过滤禁用标签）。 */
  async function tagNames(volumeId: number, type: string): Promise<string[]> {
    const detail = (await (await ctx.get(`${BASE_URL}/api/volumes/${volumeId}`)).json()) as {
      labels: Array<{ type: string; name: string }>;
    };
    return detail.labels.filter((l) => l.type === type).map((l) => l.name);
  }

  /** 全库指定类型的标签名。 */
  async function labelNames(type: string): Promise<string[]> {
    const labels = (await (await ctx.get(`${BASE_URL}/api/labels?type=${type}`)).json()) as Array<{ name: string }>;
    return labels.map((l) => l.name);
  }

  /**
   * 正常 - 移动卷到新路径目录后重扫应该按新路径重算 path 标签并删除无引用旧标签
   * 场景：私有根下 旧目录/移动卷 扫描生成 path 标签「旧目录」→ 卷目录移到 新目录/ 下重扫
   * 预期：卷 id 延续；卷详情 path 标签变为「新目录」；全库 path 标签不再含无引用的「旧目录」，「新目录」已补建
   * 覆盖：移动事件联动 path 标签按新路径重算 + 无引用标签清理
   */
  test('正常 - 移动卷到新路径目录后重扫应该按新路径重算 path 标签并删除无引用旧标签', async () => {
    const priv = await createPrivateRoot(ctx, 'priv-labels__path-move');
    try {
      const volumeDir = priv.addFolderVolume('移动卷', { segment: '旧目录' });
      await priv.sync();
      const before = await priv.resolveVolume('移动卷');
      expect(await tagNames(before.id, 'path'), '前置：扫描应生成 path 标签「旧目录」').toEqual(['旧目录']);

      fs.mkdirSync(join(priv.dir, '新目录'), { recursive: true });
      fs.renameSync(volumeDir, join(priv.dir, '新目录', '移动卷'));
      await priv.sync();

      const after = await priv.resolveVolume('移动卷');
      expect(after.id, '移动经指纹匹配，卷 id 应延续').toBe(before.id);
      expect(await tagNames(after.id, 'path'), 'path 标签应按新路径重算').toEqual(['新目录']);
      const all = await labelNames('path');
      expect(all, '无引用的旧路径标签实体应被删除').not.toContain('旧目录');
      expect(all, '新路径分段标签实体应存在').toContain('新目录');
    } finally {
      await cleanupPrivateRoot(ctx, priv);
    }
  });

  /**
   * 正常 - 移动卷到库根直属后重扫应该清空该卷 path 标签并保留仍被引用的标签
   * 场景：私有根下 子目录/根级卷 与 子目录/留守卷 扫描生成 path 标签「子目录」→ 仅把 根级卷 移到库根下重扫
   * 预期：根级卷 详情无 path 标签；「子目录」因仍被 留守卷 引用而保留，留守卷 关联不变
   * 覆盖：移动到无分段路径（差集全删）+ 有引用标签不删
   */
  test('正常 - 移动卷到库根直属后重扫应该清空该卷 path 标签并保留仍被引用的标签', async () => {
    const priv = await createPrivateRoot(ctx, 'priv-labels__path-move-root');
    try {
      const movedDir = priv.addFolderVolume('根级卷', { segment: '子目录' });
      priv.addFolderVolume('留守卷', { segment: '子目录' });
      await priv.sync();
      const before = await priv.resolveVolume('根级卷');
      expect(await tagNames(before.id, 'path')).toEqual(['子目录']);

      fs.renameSync(movedDir, join(priv.dir, '根级卷'));
      await priv.sync();

      const after = await priv.resolveVolume('根级卷');
      expect(after.id, '移动经指纹匹配，卷 id 应延续').toBe(before.id);
      expect(await tagNames(after.id, 'path'), '库根直属卷不应带 path 标签').toEqual([]);
      expect(await labelNames('path'), '仍被其他卷引用的标签实体应保留').toContain('子目录');
      const kept = await priv.resolveVolume('留守卷');
      expect(await tagNames(kept.id, 'path'), '其他卷的 path 关联不受影响').toEqual(['子目录']);
    } finally {
      await cleanupPrivateRoot(ctx, priv);
    }
  });

  /**
   * 正常 - 禁用中的 path 标签在移动重算后应该仍与该卷关联
   * 场景：私有根下 禁用段/静态卷 扫描生成 path 标签「禁用段」并禁用 → 待移动卷 从库根移入 禁用段/ 重扫 → 启用该标签
   * 预期：禁用期间读路径过滤掉该标签；启用后 待移动卷 详情带「禁用段」（移动重算纳入禁用标签）
   * 覆盖：移动事件联动 path 关联范围为该来源全部标签（含禁用），软禁用只由读路径过滤承担
   */
  test('正常 - 禁用中的 path 标签在移动重算后应该仍与该卷关联', async () => {
    const priv = await createPrivateRoot(ctx, 'priv-labels__path-move-disabled');
    try {
      priv.addFolderVolume('静态卷', { segment: '禁用段' });
      const pendingDir = priv.addFolderVolume('待移动卷');
      await priv.sync();

      const labels = (await (await ctx.get(`${BASE_URL}/api/labels?type=path`)).json()) as Array<{
        id: number;
        name: string;
      }>;
      const target = labels.find((l) => l.name === '禁用段');
      expect(target, '前置：扫描应生成 path 标签「禁用段」').toBeDefined();
      const disable = await ctx.put(`${BASE_URL}/api/labels/${target!.id}/disabled`, { data: { disabled: true } });
      expect(disable.ok()).toBeTruthy();

      fs.mkdirSync(join(priv.dir, '禁用段'), { recursive: true });
      fs.renameSync(pendingDir, join(priv.dir, '禁用段', '待移动卷'));
      await priv.sync();

      const pending = await priv.resolveVolume('待移动卷');
      expect(await tagNames(pending.id, 'path'), '禁用标签在读路径被过滤').toEqual([]);

      const enable = await ctx.put(`${BASE_URL}/api/labels/${target!.id}/disabled`, { data: { disabled: false } });
      expect(enable.ok()).toBeTruthy();
      expect(await tagNames(pending.id, 'path'), '移动重算应已把禁用标签关联到该卷').toEqual(['禁用段']);
    } finally {
      await cleanupPrivateRoot(ctx, priv);
    }
  });

  /**
   * 异常 - 删除卷后重扫应该清理其来源标签关联并保留 manual 标签
   * 场景：私有根下 删除段/[作者E] 删除卷 扫描生成 path 与 bracket 标签 → 删除卷目录后重扫
   * 预期：removed=1；该卷标签关联行清零（DB 直读）；无引用的 path / bracket 标签实体被删除；manual 标签仍在
   * 覆盖：删除卷联动各来源清自身关联 + 无引用标签清理，manual 不在来源清理范围内
   */
  test('异常 - 删除卷后重扫应该清理其来源标签关联并保留 manual 标签', async () => {
    const priv = await createPrivateRoot(ctx, 'priv-labels__source-delete');
    const created = await ctx.post(`${BASE_URL}/api/labels`, { data: { name: 'source-delete-manual' } });
    expect(created.ok()).toBeTruthy();
    const manual = (await created.json()) as { id: number };
    try {
      const volumeDir = priv.addFolderVolume('[作者E] 删除卷', { segment: '删除段' });
      await priv.sync();
      const vol = await priv.resolveVolume('[作者E] 删除卷');
      expect(await tagNames(vol.id, 'path')).toEqual(['删除段']);
      expect(await tagNames(vol.id, 'bracket')).toEqual(['作者E']);

      fs.rmSync(volumeDir, { recursive: true, force: true });
      const scan = await ctx.post(`${BASE_URL}/api/library-roots/scan`, { data: {} });
      expect(scan.ok()).toBeTruthy();
      expect(((await scan.json()) as { removed: number }).removed).toBe(1);

      const mappingRows = countVolumeLabelMappings(join(DATA_DIR, 'db', 'jiance.db'), vol.id);
      if (mappingRows !== null) {
        expect(mappingRows, '已删卷的标签关联应全部清理').toBe(0);
      }
      expect(await labelNames('path'), '无引用的 path 标签实体应被删除').not.toContain('删除段');
      expect(await labelNames('bracket'), '无引用的 bracket 标签实体应被删除').not.toContain('作者E');
      const all = (await (await ctx.get(`${BASE_URL}/api/labels`)).json()) as Array<{ id: number }>;
      expect(
        all.some((l) => l.id === manual.id),
        'manual 标签实体不受来源清理影响',
      ).toBeTruthy();
    } finally {
      await ctx.delete(`${BASE_URL}/api/labels/${manual.id}`);
      await cleanupPrivateRoot(ctx, priv);
    }
  });

  /**
   * 正常 - 改名后旧 bracket 标签仍被其他卷引用时应该保留标签实体
   * 场景：私有根下两个卷标题都以 [共用作者] 开头 → 仅把 甲（位于 共用目录/ 下）原地改名为 [新作者] 甲 后重扫
   * 预期：甲 的 bracket 标签更新为「新作者」、path 标签「共用目录」不变；「共用作者」因仍被 乙 引用而保留；乙 关联不变
   * 覆盖：改名事件联动 bracket 差集重算 + 有引用标签不删 + 其他来源关联不受影响
   */
  test('正常 - 改名后旧 bracket 标签仍被其他卷引用时应该保留标签实体', async () => {
    const priv = await createPrivateRoot(ctx, 'priv-labels__bracket-shared');
    try {
      priv.addFolderVolume('[共用作者] 甲', { segment: '共用目录' });
      priv.addFolderVolume('[共用作者] 乙');
      await priv.sync();
      const before = await priv.resolveVolume('[共用作者] 甲');
      expect(await tagNames(before.id, 'bracket')).toEqual(['共用作者']);

      fs.renameSync(join(priv.dir, '共用目录', '[共用作者] 甲'), join(priv.dir, '共用目录', '[新作者] 甲'));
      await priv.sync();

      const after = await priv.resolveVolume('[新作者] 甲');
      expect(after.id, '原地改名经指纹兜底匹配，卷 id 应延续').toBe(before.id);
      expect(await tagNames(after.id, 'bracket'), 'bracket 标签应按新标题重算').toEqual(['新作者']);
      expect(await tagNames(after.id, 'path'), '改名不影响 path 标签关联').toEqual(['共用目录']);
      expect(await labelNames('bracket'), '仍被其他卷引用的旧标签实体应保留').toContain('共用作者');
      const other = await priv.resolveVolume('[共用作者] 乙');
      expect(await tagNames(other.id, 'bracket'), '其他卷的 bracket 关联不受影响').toEqual(['共用作者']);
    } finally {
      await cleanupPrivateRoot(ctx, priv);
    }
  });
});

test.describe('Label Manager Panel', () => {
  test.afterAll(async ({ request }) => {
    await assertNoStrayRoots(request);
  });

  /**
   * 正常 - 标签管理面板应能打开与关闭
   * 场景：侧边栏「标签管理」按钮打开面板，按 Esc 关闭
   * 预期：面板标题「标签管理」可见、内容区可见；Esc 后面板关闭
   * 覆盖：Sidebar openOverlay('labelManager') + Overlay Esc 关闭
   */
  test('正常 - 标签管理面板应能打开与关闭', async ({ page }) => {
    await page.goto('/');
    await page.waitForLoadState('networkidle');
    await page.locator('[data-testid="pager-nav"]').waitFor({ timeout: 10000 });

    await page.locator('button[aria-label="标签管理"]').click();
    await expect(page.getByRole('heading', { name: '标签管理' })).toBeVisible({ timeout: 3000 });
    await expect(page.locator('input[placeholder="搜索标签..."]')).toBeVisible();

    await page.keyboard.press('Escape');
    await expect(page.getByRole('heading', { name: '标签管理' })).not.toBeVisible({ timeout: 1000 });
  });

  /**
   * 正常 - 无标签时标签管理面板应显示空状态
   * 场景：面板内搜索一个必然不存在的名称（库中标签状态不可控，无法稳定构造零标签）
   * 预期：列表显示空状态「没有匹配的标签」
   * 覆盖：LabelManager 空态渲染分支（无匹配标签时 empty 行）
   */
  test('正常 - 无标签时标签管理面板应显示空状态', async ({ page }) => {
    await page.goto('/');
    await page.waitForLoadState('networkidle');
    await page.locator('[data-testid="pager-nav"]').waitFor({ timeout: 10000 });

    await page.locator('button[aria-label="标签管理"]').click();
    await expect(page.getByRole('heading', { name: '标签管理' })).toBeVisible({ timeout: 3000 });

    await page.locator('input[placeholder="搜索标签..."]').fill('__nonexistent_label__');
    await expect(page.getByText('没有匹配的标签')).toBeVisible({ timeout: 3000 });

    await page.keyboard.press('Escape');
  });
});

test.describe('Fixed label-type option endpoint', () => {
  test.afterAll(async ({ request }) => {
    await assertNoStrayRoots(request);
  });

  /**
   * 正常 - 标签管理面板的类型显示名应该来自 /api/label-types
   * 场景：创建 manual 标签后打开标签管理面板
   * 预期：类型过滤器选项与标签行徽标显示该接口返回的显示名（「手动」等），而非原始取值
   * 覆盖：GET /api/label-types → 可选项 store → LabelManager 类型清单与显示名
   */
  test('正常 - 标签管理面板的类型显示名应该来自 /api/label-types', async ({ page, request }) => {
    const created = await request.post(`${BASE_URL}/api/labels`, { data: { name: 'dict-labels-e2e' } });
    expect(created.ok()).toBeTruthy();
    const label = (await created.json()) as { id: number };
    try {
      const labelTypes = page.waitForResponse('**/api/label-types');
      await page.goto('/');
      await labelTypes;
      await page.waitForLoadState('networkidle');
      await page.locator('[data-testid="pager-nav"]').waitFor({ timeout: 10000 });

      await page.locator('button[aria-label="标签管理"]').click();
      await expect(page.getByRole('heading', { name: '标签管理' })).toBeVisible({ timeout: 3000 });

      // 类型过滤器选项显示名为字典提供的文案（非原始取值 path / bracket / manual）
      const typeFilter = page.getByTestId('label-type-filter');
      await expect(typeFilter).toContainText('路径目录');
      await expect(typeFilter).toContainText('括号识别');
      await expect(typeFilter).toContainText('手动');

      // 手动标签行的类型徽标显示「手动」，而非原始取值 manual
      const row = page.locator('tr', { hasText: 'dict-labels-e2e' });
      await expect(row.getByTestId('label-type-badge')).toHaveText('手动');

      await page.keyboard.press('Escape');
    } finally {
      await request.delete(`${BASE_URL}/api/labels/${label.id}`);
    }
  });

  /**
   * 正常 - 标签选择器里的类型显示名应该来自 /api/label-types
   * 场景：创建 manual 标签后打开标签筛选选择器
   * 预期：该标签行的类型标签显示接口返回的显示名「手动」，而非原始取值 manual
   * 覆盖：GET /api/label-types → 可选项 store → LabelPicker 类型显示名
   */
  test('正常 - 标签选择器里的类型显示名应该来自 /api/label-types', async ({ page, request }) => {
    const created = await request.post(`${BASE_URL}/api/labels`, { data: { name: 'picker-type-e2e' } });
    expect(created.ok()).toBeTruthy();
    const label = (await created.json()) as { id: number };
    try {
      const labelTypes = page.waitForResponse('**/api/label-types');
      await page.goto('/');
      await labelTypes;
      await page.waitForLoadState('networkidle');
      await page.locator('[data-testid="pager-nav"]').waitFor({ timeout: 10000 });

      await page.locator('button[title="标签筛选"]').click();
      await expect(page.getByRole('heading', { name: '选择标签' })).toBeVisible({ timeout: 3000 });

      // 手动标签行的类型标签显示接口提供的显示名「手动」，而非原始取值 manual
      const item = page.getByRole('button', { name: /picker-type-e2e/ });
      await expect(item).toContainText('手动');

      await page.keyboard.press('Escape');
    } finally {
      await request.delete(`${BASE_URL}/api/labels/${label.id}`);
    }
  });

  /**
   * 异常 - /api/label-types 不可用时标签管理面板应该降级回显原始取值且不报错
   * 场景：Playwright 拦截 `GET /api/label-types` 注入 500（瞬态故障），再打开标签管理面板
   * 预期：面板不崩、可用（搜索框可见），类型徽标回显原始取值 manual，页面无未捕获 JS 异常
   * 覆盖：可选项 store 单接口失败降级路径 + LabelManager 兜底渲染
   */
  test('异常 - /api/label-types 不可用时标签管理面板应该降级回显原始取值且不报错', async ({ page, request }) => {
    const created = await request.post(`${BASE_URL}/api/labels`, { data: { name: 'dict-fallback-e2e' } });
    expect(created.ok()).toBeTruthy();
    const label = (await created.json()) as { id: number };

    const errors = collectPageErrors(page);
    await page.route('**/api/label-types', (route) =>
      route.fulfill({
        status: 500,
        contentType: 'application/json',
        body: '{"error":"label-types unavailable"}',
      }),
    );
    try {
      await page.goto('/');
      await page.waitForLoadState('networkidle');
      await page.locator('[data-testid="pager-nav"]').waitFor({ timeout: 10000 });

      await page.locator('button[aria-label="标签管理"]').click();
      await expect(page.getByRole('heading', { name: '标签管理' })).toBeVisible({ timeout: 3000 });

      // 面板可用（搜索框可见）；字典不可用时类型过滤器只剩「全部类型」
      await expect(page.locator('input[placeholder="搜索标签..."]')).toBeVisible();
      await expect(page.getByTestId('label-type-filter')).toContainText('全部类型');

      // 降级：标签行回显原始取值 manual
      const row = page.locator('tr', { hasText: 'dict-fallback-e2e' });
      await expect(row.getByTestId('label-type-badge')).toHaveText('manual');

      // 无未捕获 JS 异常（collectPageErrors 基于 pageerror，不受浏览器网络日志影响）
      expect(errors).toEqual([]);

      await page.keyboard.press('Escape');
    } finally {
      await page.unroute('**/api/label-types');
      await request.delete(`${BASE_URL}/api/labels/${label.id}`);
    }
  });
});

test.describe('Label Recompute', () => {
  test.afterAll(async ({ request }) => {
    await cleanupAllPrivateRoots(request);
    await assertNoStrayRoots(request);
  });

  /**
   * 正常 - 查询可重算来源清单应该返回已登记自动来源及显示名
   * 场景：GET /api/labels/sources
   * 预期：200，恰 2 项按登记次序 path「路径目录」、bracket「括号识别」，每项仅 type / display_name 两键
   * 覆盖：GET /api/labels/sources 来源清单契约（docs/标签.md「标签重算」）
   */
  test('正常 - 查询可重算来源清单应该返回已登记自动来源及显示名', async ({ request }) => {
    const res = await request.get(`${BASE_URL}/api/labels/sources`);
    expect(res.status()).toBe(200);
    const sources = (await res.json()) as Array<Record<string, unknown>>;
    expect(sources.length, '可重算来源应恰为已登记自动来源 2 项').toBe(2);
    expect(sources.map((s) => ({ type: s.type, display_name: s.display_name }))).toEqual([
      { type: 'path', display_name: '路径目录' },
      { type: 'bracket', display_name: '括号识别' },
    ]);
    for (const source of sources) {
      expect(Object.keys(source).sort(), '来源条目对外形状只含 type / display_name').toEqual([
        'display_name',
        'type',
      ]);
    }
  });

  /**
   * 异常 - 重算请求来源非法时应该返回 400 且不产生副作用
   * 场景：私有根造含路径段与括号标题的卷并扫描 → 依次发出空数组 / 未知类型 / manual / 合法+manual 混合的重算请求
   * 预期：均返回 400；标签集合与所涉卷的关联行数（DB 只读直读）前后不变
   * 覆盖：POST /api/labels/recompute 入口校验（空列表 / 未登记来源含 manual 与未知类型整体拒绝，任何写操作前拒绝）
   */
  test('异常 - 重算请求来源非法时应该返回 400 且不产生副作用', async ({ request }) => {
    const priv = await createPrivateRoot(request, 'priv-labels__recompute-invalid');
    try {
      priv.addFolderVolume('[校验作者] 校验卷', { segment: '校验目录' });
      await priv.sync();
      const volume = await priv.resolveVolume('[校验作者] 校验卷');

      const snapshotLabels = async () =>
        ((await (await request.get(`${BASE_URL}/api/labels`)).json()) as Array<{
          id: number;
          type: string;
          name: string;
          disabled: boolean;
        }>)
          .map((l) => ({ id: l.id, type: l.type, name: l.name, disabled: l.disabled }))
          .sort((a, b) => a.id - b.id);

      const dbPath = join(DATA_DIR, 'db', 'jiance.db');
      const labelsBefore = await snapshotLabels();
      const mappingsBefore = countVolumeLabelMappings(dbPath, volume.id);
      expect(mappingsBefore, '应可只读直读卷标签关联行数').not.toBeNull();

      for (const sources of [[], ['unknown'], ['manual'], ['path', 'manual']]) {
        const res = await request.post(`${BASE_URL}/api/labels/recompute`, { data: { sources } });
        expect(res.status(), `sources=${JSON.stringify(sources)} 应返回 400`).toBe(400);
      }

      expect(await snapshotLabels(), '非法重算请求不应改变标签集合').toEqual(labelsBefore);
      expect(
        countVolumeLabelMappings(dbPath, volume.id),
        '非法重算请求不应改变卷标签关联行数',
      ).toBe(mappingsBefore);
    } finally {
      await cleanupPrivateRoot(request, priv);
    }
  });

  /**
   * 正常 - 全库重算选中来源应该按请求次序返回摘要且重复执行幂等
   * 场景：私有根造带路径段与括号标题的卷并扫描 + manual 标签 → 首次重算 ['path','bracket'] → 再次同来源重算 → 重算 ['path','path']
   * 预期：结果 2 条按请求次序 path / bracket，每条 volume_count 等于全库卷总数；二次重算差集计数均为 0；manual 标签保留；去重请求返回 1 条 path
   * 覆盖：POST /api/labels/recompute 全库对齐、幂等与按请求次序去重返回摘要，manual 不受影响（docs/标签.md「标签重算」）
   */
  test('正常 - 全库重算选中来源应该按请求次序返回摘要且重复执行幂等', async ({ request }) => {
    const priv = await createPrivateRoot(request, 'priv-labels__recompute-full');
    const created = await request.post(`${BASE_URL}/api/labels`, { data: { name: 'recompute-full-manual' } });
    expect(created.ok()).toBeTruthy();
    const manual = (await created.json()) as { id: number };
    try {
      priv.addFolderVolume('[重算作者] 重算卷', { segment: '重算目录' });
      await priv.sync();

      const totalRes = await request.post(`${BASE_URL}/api/volumes`, { data: { page: 0, per_page: 1 } });
      expect(totalRes.ok()).toBeTruthy();
      const totalVolumes = ((await totalRes.json()) as { total: number }).total;

      const firstRes = await request.post(`${BASE_URL}/api/labels/recompute`, {
        data: { sources: ['path', 'bracket'] },
      });
      expect(firstRes.status()).toBe(200);
      const first = (await firstRes.json()) as Array<{
        type: string;
        volume_count: number;
        added_count: number;
        removed_count: number;
        order_updated_count: number;
      }>;
      expect(first.map((r) => r.type), '结果应按请求次序返回').toEqual(['path', 'bracket']);
      for (const result of first) {
        expect(result.volume_count, `${result.type} 的 volume_count 应等于全库卷总数`).toBe(totalVolumes);
      }

      const secondRes = await request.post(`${BASE_URL}/api/labels/recompute`, {
        data: { sources: ['path', 'bracket'] },
      });
      expect(secondRes.status()).toBe(200);
      const second = (await secondRes.json()) as typeof first;
      expect(second.map((r) => r.type)).toEqual(['path', 'bracket']);
      for (const result of second) {
        expect(
          {
            added: result.added_count,
            removed: result.removed_count,
            order: result.order_updated_count,
          },
          `${result.type} 幂等重算应无差集变更`,
        ).toEqual({ added: 0, removed: 0, order: 0 });
        expect(result.volume_count).toBe(totalVolumes);
      }

      const labels = (await (await request.get(`${BASE_URL}/api/labels`)).json()) as Array<{ id: number }>;
      expect(labels.some((l) => l.id === manual.id), '重算不应清理 manual 标签').toBeTruthy();

      const dedupRes = await request.post(`${BASE_URL}/api/labels/recompute`, {
        data: { sources: ['path', 'path'] },
      });
      expect(dedupRes.status()).toBe(200);
      const dedup = (await dedupRes.json()) as Array<{ type: string }>;
      expect(dedup.map((r) => r.type), '重复来源应去重保序').toEqual(['path']);
    } finally {
      await request.delete(`${BASE_URL}/api/labels/${manual.id}`);
      await cleanupPrivateRoot(request, priv);
    }
  });

  /**
   * 正常 - 重置清空自动来源标签后按来源逐个重算应该仅补回选中来源并保留 manual
   * 场景：私有根造含路径段与括号标题的卷 + manual 标签 → POST /api/reset 清标签 → 仅重算 ['path'] → 再重算 ['bracket']
   * 预期：重置后自动来源标签清空、manual 与卷保留；仅重算 path 结果 1 条且 added_count ≥ 1，path 标签含「重建目录」而 bracket 保持清空；再重算 bracket 后卷详情可查到该 bracket 标签；清理后重算恢复全库基线
   * 覆盖：重算补建缺失标签、未选来源隔离、manual 与卷不受重置清标签影响（docs/标签.md「标签重算」）
   */
  test('正常 - 重置清空自动来源标签后按来源逐个重算应该仅补回选中来源并保留 manual', async ({ request }) => {
    const priv = await createPrivateRoot(request, 'priv-labels__recompute-rebuild');
    const created = await request.post(`${BASE_URL}/api/labels`, { data: { name: 'recompute-rebuild-manual' } });
    expect(created.ok()).toBeTruthy();
    const manual = (await created.json()) as { id: number };
    try {
      priv.addFolderVolume('[重建作者] 重建卷', { segment: '重建目录' });
      await priv.sync();

      const reset = await request.post(`${BASE_URL}/api/reset`, {
        data: { clear_index: false, clear_labels: true, clear_thumbnails: false },
      });
      expect(reset.ok()).toBeTruthy();

      const pathAfterReset = (await (await request.get(`${BASE_URL}/api/labels?type=path`)).json()) as Array<{
        name: string;
      }>;
      expect(pathAfterReset, '重置清标签后 path 标签应清空').toEqual([]);
      const bracketAfterReset = (await (await request.get(`${BASE_URL}/api/labels?type=bracket`)).json()) as Array<{
        name: string;
      }>;
      expect(bracketAfterReset, '重置清标签后 bracket 标签应清空').toEqual([]);
      const labelsAfterReset = (await (await request.get(`${BASE_URL}/api/labels`)).json()) as Array<{ id: number }>;
      expect(labelsAfterReset.some((l) => l.id === manual.id), '重置清标签后 manual 标签应保留').toBeTruthy();
      const volume = await priv.resolveVolume('[重建作者] 重建卷');
      expect(volume.id, '重置不清卷索引，私有卷应仍在').toBeGreaterThan(0);

      const pathRes = await request.post(`${BASE_URL}/api/labels/recompute`, { data: { sources: ['path'] } });
      expect(pathRes.status()).toBe(200);
      const pathResults = (await pathRes.json()) as Array<{ type: string; added_count: number }>;
      expect(pathResults.map((r) => r.type), '仅重算 path 应返回 1 条 path 摘要').toEqual(['path']);
      expect(pathResults[0]!.added_count, '仅重算 path 应补建缺失的 path 关联').toBeGreaterThanOrEqual(1);

      const pathLabels = (await (await request.get(`${BASE_URL}/api/labels?type=path`)).json()) as Array<{
        name: string;
      }>;
      expect(pathLabels.map((l) => l.name), 'path 标签应按卷路径补建').toContain('重建目录');
      const bracketLabels = (await (await request.get(`${BASE_URL}/api/labels?type=bracket`)).json()) as Array<{
        name: string;
      }>;
      expect(bracketLabels, '未选来源 bracket 的标签应保持清空').toEqual([]);
      const labelsAfterPath = (await (await request.get(`${BASE_URL}/api/labels`)).json()) as Array<{ id: number }>;
      expect(labelsAfterPath.some((l) => l.id === manual.id), 'manual 标签应保留').toBeTruthy();

      const bracketRes = await request.post(`${BASE_URL}/api/labels/recompute`, { data: { sources: ['bracket'] } });
      expect(bracketRes.status()).toBe(200);
      const bracketResults = (await bracketRes.json()) as Array<{ type: string; added_count: number }>;
      expect(bracketResults.map((r) => r.type), '仅重算 bracket 应返回 1 条 bracket 摘要').toEqual(['bracket']);
      expect(bracketResults[0]!.added_count, '重算 bracket 应补建缺失的 bracket 关联').toBeGreaterThanOrEqual(1);

      const detail = (await (await request.get(`${BASE_URL}/api/volumes/${volume.id}`)).json()) as {
        labels: Array<{ type: string; name: string }>;
      };
      expect(
        detail.labels.some((l) => l.type === 'bracket' && l.name === '重建作者'),
        '重算 bracket 后卷详情应可查到补回的 bracket 标签',
      ).toBeTruthy();
      expect(
        detail.labels.some((l) => l.type === 'path' && l.name === '重建目录'),
        'path 标签关联应保持',
      ).toBeTruthy();
    } finally {
      await request.delete(`${BASE_URL}/api/labels/${manual.id}`);
      await cleanupPrivateRoot(request, priv);
      // 重置清空过全库自动来源标签：清理后经重算恢复共享组卷的 path / bracket 基线
      const restore = await request.post(`${BASE_URL}/api/labels/recompute`, {
        data: { sources: ['path', 'bracket'] },
      });
      expect(restore.status()).toBe(200);
    }
  });

  /**
   * 正常 - reset 指定 clear_labels=true 后应清自动来源标签并保留 manual
   * 场景：创建 manual 标签（连同扫描生成的 path 标签一起存在于库中）→ reset(clear_labels=true)
   * 预期：GET /api/labels 不再含 path / bracket 标签，manual 标签仍在且 type 为 manual
   * 覆盖：reset clear_labels 按生成来源清空（自动来源清关联与标签，manual 不在重置范围内）
   *       清理后经重算恢复共享组卷的自动来源标签基线
   */
  test('正常 - reset 指定 clear_labels=true 后应清自动来源标签并保留 manual', async ({ request }) => {
    const create = await request.post(`${BASE_URL}/api/labels`, { data: { name: 'reset-label-check' } });
    expect(create.ok()).toBeTruthy();
    const manual = (await create.json()) as { id: number };

    try {
      const resetRes = await request.post(`${BASE_URL}/api/reset`, {
        data: { clear_index: false, clear_labels: true, clear_thumbnails: false },
      });
      expect(resetRes.ok()).toBeTruthy();

      const after = (await (await request.get(`${BASE_URL}/api/labels`)).json()) as Array<{
        id: number;
        type: string;
      }>;
      expect(after.filter((l) => l.type === 'path' || l.type === 'bracket')).toEqual([]);
      expect(after.find((l) => l.id === manual.id)?.type).toBe('manual');
    } finally {
      // 本用例创建的 manual 标签不在重置范围内，须自行清理以保持零跨用例副作用
      await request.delete(`${BASE_URL}/api/labels/${manual.id}`);
      // 重置清空过全库自动来源标签：清理后经重算恢复共享组卷的 path / bracket 基线
      const restore = await request.post(`${BASE_URL}/api/labels/recompute`, {
        data: { sources: ['path', 'bracket'] },
      });
      expect(restore.status()).toBe(200);
    }
  });

  /**
   * 正常 - 禁用中的 path 标签在全库重算后应该保留实体与关联
   * 场景：私有根造带路径段的卷并扫描 → 禁用其 path 标签 → 重算 ['path'] → 启用该标签
   * 预期：重算 added_count 为 0；标签仍在且仍为禁用；启用后卷详情可查到该 path 标签（关联未丢失）
   * 覆盖：重算关联维护含禁用标签、标签保留（docs/标签.md「标签重算」标签保留与补建）
   */
  test('正常 - 禁用中的 path 标签在全库重算后应该保留实体与关联', async ({ request }) => {
    const priv = await createPrivateRoot(request, 'priv-labels__recompute-disabled');
    try {
      priv.addFolderVolume('禁用重算卷', { segment: '禁重算段' });
      await priv.sync();
      const volume = await priv.resolveVolume('禁用重算卷');

      const labels = (await (await request.get(`${BASE_URL}/api/labels?type=path`)).json()) as Array<{
        id: number;
        name: string;
        disabled: boolean;
      }>;
      const target = labels.find((l) => l.name === '禁重算段');
      expect(target, '前置：扫描应生成 path 标签「禁重算段」').toBeDefined();
      const disable = await request.put(`${BASE_URL}/api/labels/${target!.id}/disabled`, {
        data: { disabled: true },
      });
      expect(disable.ok()).toBeTruthy();

      const recomputeRes = await request.post(`${BASE_URL}/api/labels/recompute`, {
        data: { sources: ['path'] },
      });
      expect(recomputeRes.status()).toBe(200);
      const results = (await recomputeRes.json()) as Array<{ type: string; added_count: number }>;
      expect(results.map((r) => r.type)).toEqual(['path']);
      expect(results[0]!.added_count, '已有关联（含禁用标签）重算不应新增关联').toBe(0);

      const after = (await (await request.get(`${BASE_URL}/api/labels?type=path`)).json()) as Array<{
        id: number;
        disabled: boolean;
      }>;
      const kept = after.find((l) => l.id === target!.id);
      expect(kept, '禁用中的 path 标签实体应在重算后保留').toBeDefined();
      expect(kept!.disabled, '重算不应改变标签禁用状态').toBe(true);

      const enable = await request.put(`${BASE_URL}/api/labels/${target!.id}/disabled`, {
        data: { disabled: false },
      });
      expect(enable.ok()).toBeTruthy();
      const detail = (await (await request.get(`${BASE_URL}/api/volumes/${volume.id}`)).json()) as {
        labels: Array<{ type: string; name: string }>;
      };
      expect(
        detail.labels.some((l) => l.type === 'path' && l.name === '禁重算段'),
        '启用后卷详情应可查到该 path 标签（关联未丢失）',
      ).toBeTruthy();
    } finally {
      await cleanupPrivateRoot(request, priv);
    }
  });

  /**
   * 正常 - 标签管理面板重新计算弹窗应该提交选中来源并展示结果摘要且刷新列表
   * 场景：打开标签管理面板 → 工具栏「重新计算」→ 弹窗校验初始禁用「开始重算」→ 勾选「路径目录」→ 点击开始重算
   * 预期：发出 POST /api/labels/recompute（请求体 sources 为选中类型）并触发 GET /api/labels 刷新；弹窗展示逐来源摘要并保持打开；无未捕获页面错误
   * 覆盖：标签管理重算弹窗交互（来源勾选启用条件、请求体、摘要渲染、列表刷新，docs/标签.md「标签重算」）
   */
  test('正常 - 标签管理面板重新计算弹窗应该提交选中来源并展示结果摘要且刷新列表', async ({ page }) => {
    const errors = collectPageErrors(page);
    await page.goto('/');
    await page.waitForLoadState('networkidle');
    await page.locator('[data-testid="pager-nav"]').waitFor({ timeout: 10000 });

    await page.locator('button[aria-label="标签管理"]').click();
    await expect(page.getByRole('heading', { name: '标签管理' })).toBeVisible({ timeout: 3000 });

    await page.getByRole('button', { name: '重新计算' }).click();
    await expect(page.getByRole('heading', { name: '重新计算' })).toBeVisible({ timeout: 3000 });
    await expect(page.getByRole('checkbox', { name: '路径目录' })).toBeVisible();
    await expect(page.getByRole('checkbox', { name: '括号识别' })).toBeVisible();

    const confirmBtn = page.getByRole('button', { name: '开始重算' });
    await expect(confirmBtn, '未勾选来源时「开始重算」应禁用').toBeDisabled();
    await page.getByRole('checkbox', { name: '路径目录' }).check();
    await expect(confirmBtn, '勾选来源后「开始重算」应可用').toBeEnabled();

    const recomputeRequestPromise = page.waitForRequest(
      (req) =>
        req.method() === 'POST' && new URL(req.url()).pathname === '/api/labels/recompute',
    );
    const recomputeResponsePromise = page.waitForResponse(
      (res) =>
        res.request().method() === 'POST' &&
        new URL(res.url()).pathname === '/api/labels/recompute' &&
        res.status() === 200,
    );
    const listRefreshPromise = page.waitForRequest(
      (req) => req.method() === 'GET' && new URL(req.url()).pathname === '/api/labels',
    );
    await confirmBtn.click();

    const recomputeRequest = await recomputeRequestPromise;
    expect(recomputeRequest.postDataJSON(), '请求体 sources 应为选中的来源类型').toEqual({
      sources: ['path'],
    });
    const recomputeResponse = await recomputeResponsePromise;
    const results = (await recomputeResponse.json()) as Array<{
      type: string;
      volume_count: number;
      added_count: number;
      removed_count: number;
      order_updated_count: number;
    }>;
    expect(results.map((r) => r.type)).toEqual(['path']);
    await listRefreshPromise;

    const result = results[0]!;
    const summary = `路径目录：重算 ${result.volume_count} 卷，新增关联 ${result.added_count}，移除关联 ${result.removed_count}，顺序更新 ${result.order_updated_count}`;
    await expect(page.getByText(summary), '弹窗应展示逐来源结果摘要').toBeVisible({ timeout: 3000 });
    await expect(page.getByRole('heading', { name: '重新计算' }), '成功后弹窗应保持打开').toBeVisible();
    expect(errors).toEqual([]);
  });

  /**
   * 异常 - 重新计算请求失败时应该提示后端错误且弹窗保持可重试
   * 场景：Playwright 对 POST /api/labels/recompute 注入瞬态 500（用例内恢复）→ 打开标签管理 → 弹窗勾选「路径目录」→ 点击开始重算
   * 预期：出现透传后端 error 的 toast 文案；弹窗保持打开；「开始重算」恢复可用可重试
   * 覆盖：重算失败处理（错误 toast 透传后端 message、busy 复位后按钮恢复可重试）
   */
  test('异常 - 重新计算请求失败时应该提示后端错误且弹窗保持可重试', async ({ page }) => {
    const errors = collectPageErrors(page);
    const restoreRoute = await routeTransientFailure(page, '**/api/labels/recompute', {
      status: 500,
      body: '{"error":"recompute unavailable"}',
      method: 'POST',
    });
    try {
      await page.goto('/');
      await page.waitForLoadState('networkidle');
      await page.locator('[data-testid="pager-nav"]').waitFor({ timeout: 10000 });

      await page.locator('button[aria-label="标签管理"]').click();
      await expect(page.getByRole('heading', { name: '标签管理' })).toBeVisible({ timeout: 3000 });

      await page.getByRole('button', { name: '重新计算' }).click();
      await expect(page.getByRole('heading', { name: '重新计算' })).toBeVisible({ timeout: 3000 });
      await page.getByRole('checkbox', { name: '路径目录' }).check();
      await expect(page.getByRole('button', { name: '开始重算' })).toBeEnabled();

      const responsePromise = page.waitForResponse(
        (res) =>
          res.request().method() === 'POST' &&
          new URL(res.url()).pathname === '/api/labels/recompute' &&
          res.status() === 500,
      );
      await page.getByRole('button', { name: '开始重算' }).click();
      await responsePromise;

      await expect(page.getByTestId('toast'), 'toast 应透传后端错误文案').toHaveText(
        'recompute unavailable',
      );
      await expect(page.getByRole('heading', { name: '重新计算' }), '失败后弹窗应保持打开').toBeVisible();
      await expect(page.getByRole('button', { name: '开始重算' }), '失败后应恢复可用可重试').toBeEnabled();
      expect(errors).toEqual([]);
    } finally {
      await restoreRoute();
    }
  });
});

