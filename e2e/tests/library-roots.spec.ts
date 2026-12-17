/**
 * Copyright 2026 Arayuz
 * SPDX-License-Identifier: AGPL-3.0-only
 */

/**
 * 删除库根时的来源标签清理 e2e
 *
 * 覆盖功能域：以库根为单位删除卷时的来源标签归属清理
 *
 * 关键点：
 * - 删除库根走与扫描删卷同一条删除链路：该库根下的卷记录与库根行一并消失
 * - 仅被被删卷引用的 path / bracket 标签实体被删除，仍被其它库根卷引用的标签保留
 * - 被删卷的 volume_label_mapping 清空（node:sqlite 直读 DB）
 * - 前置：共享组根由 `ensureSharedRoots` 自愈注册；本文件用例只在私有根内构造数据（用完删根）
 */
import {
  test,
  expect,
  ensureSharedRoots,
  assertNoStrayRoots,
  createPrivateRoot,
  cleanupPrivateRoot,
  listVolumesByRoot,
  countVolumeLabelMappings,
  BASE_URL,
  DATA_DIR,
  type APIRequestContext,
  type PrivateRoot,
} from '../fixtures';
import { existsSync } from 'fs';
import { join } from 'path';

test.beforeAll(async ({ request }) => {
  await ensureSharedRoots(request);
});

/** 按类型读标签清单（不限禁用状态）。 */
async function labelsOfType(
  request: APIRequestContext,
  type: 'path' | 'bracket',
): Promise<Array<{ id: number; type: string; name: string }>> {
  const res = await request.get(`${BASE_URL}/api/labels?type=${type}`);
  expect(res.ok()).toBeTruthy();
  return (await res.json()) as Array<{ id: number; type: string; name: string }>;
}

/** 单卷详情携带的标签 id 集合。 */
async function labelIdsOfVolume(request: APIRequestContext, volumeId: number): Promise<number[]> {
  const res = await request.get(`${BASE_URL}/api/volumes/${volumeId}`);
  expect(res.ok()).toBeTruthy();
  const detail = (await res.json()) as { labels: Array<{ id: number }> };
  return detail.labels.map((label) => label.id);
}

test.describe('删除库根后的来源标签清理', () => {
  /**
   * 正常 - 删除库根应该只清理仅被该库根下卷引用的来源标签
   * 场景：两个私有库根各建一卷，两卷位于同名父目录（共享同一 path 标签）、卷标题各带独占 bracket 标签；
   *       删除 A 根
   * 预期：A 根下卷与库根行消失；A 独占的 bracket 标签被删除；共享 path 标签与 B 独占的 bracket 标签保留；
   *       被删卷的 volume_label_mapping 清空（node:sqlite 直读）
   * 覆盖：library_roots::delete 经卷事件删除链路按引用归属清理来源标签
   */
  test('正常 - 删除库根应该只清理仅被该库根下卷引用的来源标签', async ({ request }) => {
    const sharedSegment = '库根清理共享段';
    const aTagName = '库根清理作者A';
    const bTagName = '库根清理作者B';
    const a = await createPrivateRoot(request, 'priv-library-roots__cleanup-a');
    let b: PrivateRoot | null = null;
    try {
      b = await createPrivateRoot(request, 'priv-library-roots__cleanup-b');
      a.addFolderVolume(`[${aTagName}] 清理卷A`, { segment: sharedSegment });
      b.addFolderVolume(`[${bTagName}] 清理卷B`, { segment: sharedSegment });
      await a.sync();
      await b.sync();

      const volA = await a.resolveVolume(`[${aTagName}] 清理卷A`);
      const volB = await b.resolveVolume(`[${bTagName}] 清理卷B`);

      // 前置：同名父目录生成共享 path 标签，两个卷标题各生成独占 bracket 标签
      const sharedPathLabel = (await labelsOfType(request, 'path')).find((l) => l.name === sharedSegment);
      expect(sharedPathLabel, '两卷同名父目录应生成共享 path 标签').toBeDefined();
      const bracketLabels = await labelsOfType(request, 'bracket');
      const aTag = bracketLabels.find((l) => l.name === aTagName);
      const bTag = bracketLabels.find((l) => l.name === bTagName);
      expect(aTag, 'A 根卷应生成独占 bracket 标签').toBeDefined();
      expect(bTag, 'B 根卷应生成独占 bracket 标签').toBeDefined();

      // 前置：共享 path 标签确实同时关联两个根的卷
      expect(await labelIdsOfVolume(request, volA.id)).toEqual(
        expect.arrayContaining([sharedPathLabel!.id, aTag!.id]),
      );
      expect(await labelIdsOfVolume(request, volB.id)).toEqual(
        expect.arrayContaining([sharedPathLabel!.id, bTag!.id]),
      );

      // 删除 A 根：库根行与该根下的卷一并消失
      const del = await request.delete(`${BASE_URL}/api/library-roots/${a.rootId}`);
      expect(del.ok()).toBeTruthy();
      expect(((await del.json()) as { deleted: boolean }).deleted).toBe(true);

      const roots = (await (await request.get(`${BASE_URL}/api/library-roots`)).json()) as Array<{
        id: number;
      }>;
      expect(roots.some((r) => r.id === a.rootId), '已删库根不应仍在库根列表').toBe(false);
      expect((await listVolumesByRoot(request, a.rootId)).total, '该库根下卷应随之消失').toBe(0);

      // 标签归属：A 独占 bracket 被删，共享 path 与 B 独占 bracket 保留
      const bracketAfter = await labelsOfType(request, 'bracket');
      expect(bracketAfter.some((l) => l.id === aTag!.id), '仅被该库根下卷引用的 bracket 标签应删除').toBe(
        false,
      );
      expect(bracketAfter.some((l) => l.id === bTag!.id), '被其它库根卷引用的 bracket 标签应保留').toBe(
        true,
      );
      const pathAfter = await labelsOfType(request, 'path');
      expect(
        pathAfter.some((l) => l.id === sharedPathLabel!.id),
        '被其它库根卷引用的 path 标签应保留',
      ).toBe(true);

      // B 根卷的标签关联不受影响
      expect(await labelIdsOfVolume(request, volB.id)).toEqual(
        expect.arrayContaining([sharedPathLabel!.id, bTag!.id]),
      );

      // 行级断言：被删卷的标签关联清空
      const dbPath = join(DATA_DIR, 'db', 'jiance.db');
      expect(existsSync(dbPath), `e2e 数据目录内应存在数据库：${dbPath}`).toBe(true);
      expect(countVolumeLabelMappings(dbPath, volA.id), '被删卷的标签关联应全部清理').toBe(0);
    } finally {
      await cleanupPrivateRoot(request, a);
      if (b) await cleanupPrivateRoot(request, b);
    }
  });

  test.afterAll(async ({ request }) => {
    await assertNoStrayRoots(request);
  });
});
