/**
 * Copyright 2026 Arayuz
 * SPDX-License-Identifier: AGPL-3.0-only
 */

/**
 * 卷管理 e2e
 *
 * 覆盖功能域：卷管理
 *
 * 关键点：
 * - 库根 CRUD / 目录浏览 / 多根扫描，完整与快速两种扫描模式
 * - 删除库根与 reset 的索引与缩略图清理：一律作用在私有根上，共享组根只读
 * - 数据目录（JIANCE_DATA_DIR）端到端：db 与缩略图均由数据目录派生
 * - 卷 IO 打开 / 读页 / 懒索引 / 越界与缺失卷边界；空 zip 与空目录的识别
 * - 前置：共享组根由 `ensureSharedRoots` 自愈注册；改数据用例只在私有根内构造数据（用完删根）
 */
import {
  test,
  expect,
  ensureSharedRoots,
  assertNoStrayRoots,
  createPrivateRoot,
  cleanupPrivateRoot,
  cleanupAllPrivateRoots,
  listVolumes,
  listVolumeRows,
  listVolumesByRoot,
  stampPrivateTail,
  readVolumeRowsByRoot,
  PRIVATE_ROOTS_BASE,
  assertPrivateRootName,
  BASE_URL,
  FIXTURES,
  DATA_DIR,
  type APIRequestContext,
  type VolumeDbRow,
} from '../fixtures';
import { buildEmptyZip, buildPng } from '../fixtures/data/builders';
import * as fs from 'fs';
import { existsSync } from 'fs';
import { join } from 'path';

// 共享数据基线自愈：任何前序用例删光库根后，本文件用例开始前重建共享组根
test.beforeAll(async ({ request }) => {
  await ensureSharedRoots(request);
});

const PNG_MAGIC = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];

/** 按库根过滤查卷数：只关心私有根自身的卷，不假设全库 total（共享组根始终在库中） */
async function countVolumesOfRoot(request: APIRequestContext, rootId: number): Promise<number> {
  return (await listVolumes(request, { root: rootId, per_page: 200 })).total;
}

/** 删除库根并断言 deleted=true */
async function deleteRootExpectOk(request: APIRequestContext, rootId: number): Promise<void> {
  const res = await request.delete(`${BASE_URL}/api/library-roots/${rootId}`);
  expect(res.ok()).toBeTruthy();
  expect(((await res.json()) as { deleted: boolean }).deleted).toBe(true);
}

test.describe('Library Roots API', () => {
  test('正常 - 查询 library roots 列表应返回数组', async ({ request }) => {
    const response = await request.get(`${BASE_URL}/api/library-roots`);
    expect(response.ok()).toBeTruthy();
    const roots = await response.json();
    expect(Array.isArray(roots)).toBeTruthy();
  });

  test('正常 - 添加 library root 应返回新 root 的路径与 id', async ({ request }) => {
    // 共享组根已由 setup 注册（重复注册会得 400），故新建一个私有路径再注册
    const name = 'priv-api__register-root';
    assertPrivateRootName(name);
    const dir = join(PRIVATE_ROOTS_BASE, name);
    fs.rmSync(dir, { recursive: true, force: true });
    fs.mkdirSync(dir, { recursive: true });
    stampPrivateTail(dir);
    let rootId: number | null = null;
    try {
      const response = await request.post(`${BASE_URL}/api/library-roots`, {
        data: { path: dir },
      });
      expect(response.ok()).toBeTruthy();
      const root = await response.json();
      expect(root.path).toBe(dir);
      expect(root.id).toBeDefined();
      rootId = root.id;
    } finally {
      if (rootId !== null) {
        await request.delete(`${BASE_URL}/api/library-roots/${rootId}`);
      }
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  test('正常 - 添加后查询 library roots 应至少包含一个 root', async ({ request }) => {
    const response = await request.get(`${BASE_URL}/api/library-roots`);
    expect(response.ok()).toBeTruthy();
    const roots = await response.json();
    expect(roots.length).toBeGreaterThanOrEqual(1);
  });

  /**
   * 正常 - 新注册的 library roots 在列表中应该按注册先后排列
   * 场景：先后注册两个私有根 → 查询库根列表
   * 预期：两项都在列表中且各带 id / path；后注册的一项排在前一项之后
   * 覆盖：库根列表按 `sort_order, id` 升序返回，响应只映射 id / path
   */
  test('正常 - 新注册的 library roots 在列表中应该按注册先后排列', async ({ request }) => {
    const first = await createPrivateRoot(request, 'priv-api__order-first');
    const second = await createPrivateRoot(request, 'priv-api__order-second');
    try {
      const roots = (await (await request.get(`${BASE_URL}/api/library-roots`)).json()) as Array<{
        id: number;
        path: string;
      }>;
      const firstIndex = roots.findIndex((r) => r.id === first.rootId);
      const secondIndex = roots.findIndex((r) => r.id === second.rootId);
      expect(firstIndex, '先注册的库根应在列表中').toBeGreaterThanOrEqual(0);
      expect(secondIndex, '后注册的库根应排在前一项之后').toBeGreaterThan(firstIndex);
      expect(roots[firstIndex]!.path).toBe(first.dir);
      expect(roots[secondIndex]!.path).toBe(second.dir);
      expect(roots[firstIndex]!.id).toBeGreaterThan(0);
    } finally {
      await cleanupPrivateRoot(request, first);
      await cleanupPrivateRoot(request, second);
    }
  });

  test('正常 - 删除 library root 应返回删除成功', async ({ request }) => {
    // 删除目标为自建私有根（共享组根只读，不得删除）
    const priv = await createPrivateRoot(request, 'priv-api__delete-root');
    try {
      const deleteResponse = await request.delete(`${BASE_URL}/api/library-roots/${priv.rootId}`);
      expect(deleteResponse.ok()).toBeTruthy();
      const result = await deleteResponse.json();
      expect(result.deleted).toBe(true);
    } finally {
      await cleanupPrivateRoot(request, priv);
    }
  });

  test.afterAll(async ({ request }) => {
    await assertNoStrayRoots(request);
  });
});

test.describe('Multi-Root Scan', () => {
  test('正常 - 多 library root 扫描后所有卷出现在列表', async ({ request }) => {
    // 两个私有根各自承载一个内容唯一的卷（不触碰共享组根）
    const a = await createPrivateRoot(request, 'priv-api__multi-root-a');
    const b = await createPrivateRoot(request, 'priv-api__multi-root-b');
    try {
      a.addZipVolume('multi_a');
      b.addZipVolume('multi_b');

      const scanRes = await request.post(`${BASE_URL}/api/library-roots/scan`, { data: {} });
      expect(scanRes.ok()).toBeTruthy();
      const scanBody = await scanRes.json();
      expect(scanBody.added).toBeGreaterThanOrEqual(2);

      // 两个私有根各自的卷都能按 root 过滤到
      expect((await listVolumesByRoot(request, a.rootId)).total).toBe(1);
      expect((await listVolumesByRoot(request, b.rootId)).total).toBe(1);
    } finally {
      await cleanupPrivateRoot(request, a);
      await cleanupPrivateRoot(request, b);
    }
  });

  test('异常 - 添加不存在的路径作为 library root 应被拒绝', async ({ request }) => {
    // 添加一个不存在的路径——后端校验路径是否存在，返回 400
    const nonExistentPath = join('/tmp', 'jiance-does-not-exist-' + Date.now());
    const rBad = await request.post(`${BASE_URL}/api/library-roots`, { data: { path: nonExistentPath } });
    expect(rBad.status()).toBe(400);
    const errBody = await rBad.json();
    expect(errBody.error).toContain('Path does not exist');

    // 添加一个正常私有 root，扫描应仍能完成
    const priv = await createPrivateRoot(request, 'priv-api__multi-root-ok');
    try {
      priv.addZipVolume('multi_ok');
      const scanRes = await request.post(`${BASE_URL}/api/library-roots/scan`, { data: {} });
      expect(scanRes.ok()).toBeTruthy();
      const scanBody = await scanRes.json();
      expect(scanBody.added).toBeGreaterThanOrEqual(1);
      expect((await listVolumesByRoot(request, priv.rootId)).total).toBe(1);
    } finally {
      await cleanupPrivateRoot(request, priv);
    }
  });

  test.afterAll(async ({ request }) => {
    await assertNoStrayRoots(request);
  });
});

test.describe('Browse Directory API', () => {
  test('正常 - 浏览目录应返回当前路径与条目列表', async ({ request }) => {
    const res = await request.get(`${BASE_URL}/api/browse-directory?path=${encodeURIComponent(FIXTURES)}`);
    expect(res.ok()).toBeTruthy();
    const body = await res.json();
    expect(body.current_path).toBeDefined();
    expect(Array.isArray(body.entries)).toBeTruthy();
  });

  test('正常 - 浏览目录应过滤隐藏目录', async ({ request }) => {
    const res = await request.get(`${BASE_URL}/api/browse-directory?path=${encodeURIComponent(FIXTURES)}`);
    expect(res.ok()).toBeTruthy();
    const body = await res.json();
    for (const entry of body.entries) {
      expect(entry.name.startsWith('.')).toBeFalsy();
    }
  });

  test('异常 - 浏览不存在的路径应返回 400', async ({ request }) => {
    const res = await request.get(`${BASE_URL}/api/browse-directory?path=${encodeURIComponent('/jiance-nonexistent-12345')}`);
    expect(res.status()).toBe(400);
  });

  test('正常 - 浏览根目录返回 roots 列表', async ({ request }) => {
    const res = await request.get(`${BASE_URL}/api/browse-directory`);
    expect(res.ok()).toBeTruthy();
    const body = await res.json();
    expect(Array.isArray(body.roots)).toBeTruthy();
    // roots 在 Windows 上为驱动器列表，Unix 上可能为空
    // 如果有 roots，每个必须有 name 和 path
    for (const root of body.roots) {
      expect(typeof root.name).toBe('string');
      expect(typeof root.path).toBe('string');
    }
  });

  test('正常 - 浏览子目录时 roots 字段返回', async ({ request }) => {
    const res = await request.get(`${BASE_URL}/api/browse-directory?path=${encodeURIComponent(FIXTURES)}`);
    expect(res.ok()).toBeTruthy();
    const body = await res.json();
    // roots 字段始终存在，不论在哪个目录层级
    expect(Array.isArray(body.roots)).toBeTruthy();
  });
});

test.describe('删除 library root 后卷与缩略图的清理行为', () => {
  /**
   * 正常 - 删除 root 后卷列表应不再包含其卷
   * 场景：私有 root 下的卷存在 → DELETE root → 按该 root 过滤查询应无卷
   * 预期：DELETE 返回 {deleted:true}；该 root 已不在库根列表；按 root 过滤 total=0
   * 覆盖：library_roots::delete 中卷级联删除 + volumes 列表接口按 root 过滤
   */
  test('正常 - 删除 root 后卷列表应不再包含其卷', async ({ request }) => {
    const priv = await createPrivateRoot(request, 'priv-cleanup__cascade');
    try {
      priv.addZipVolume('v');
      expect(await priv.sync()).toBe(1);

      await deleteRootExpectOk(request, priv.rootId);

      const roots = (await (await request.get(`${BASE_URL}/api/library-roots`)).json()) as Array<{ id: number }>;
      expect(roots.some((r) => r.id === priv.rootId), '已删库根不应仍在库根列表').toBe(false);
      expect(await countVolumesOfRoot(request, priv.rootId)).toBe(0);
    } finally {
      await cleanupPrivateRoot(request, priv);
    }
  });

  /**
   * 正常 - 删除 root 后缩略图目录应被按卷清理
   * 场景：私有 root 卷生成缩略图 → DELETE root → 断言该卷缩略图子目录被删、thumb_dir 整体仍在
   * 预期：<data-dir>/thumbnails/<id> 不存在；<data-dir>/thumbnails 目录仍存在
   * 覆盖：purge_thumbnails 按卷精确清理，不会把 thumb_dir 整个干掉
   *       （不变量：thumb_dir 始终存在，按卷子目录被删）
   */
  test('正常 - 删除 root 后缩略图目录应被按卷清理', async ({ request }) => {
    const priv = await createPrivateRoot(request, 'priv-cleanup__thumb');
    try {
      priv.addZipVolume('v');
      expect(await priv.sync()).toBe(1);
      const vol = (await listVolumes(request, { root: priv.rootId, per_page: 200 })).items[0]!;
      const thumbDir = join(DATA_DIR, 'thumbnails', String(vol.id));
      const thumbsRoot = join(DATA_DIR, 'thumbnails');
      expect((await request.get(`${BASE_URL}/api/volumes/${vol.id}/thumbnails/0`)).status()).toBe(200);
      expect(existsSync(thumbDir), '缩略图应已懒生成').toBe(true);

      await deleteRootExpectOk(request, priv.rootId);

      expect(existsSync(thumbDir), '删根后该卷缩略图子目录应被清理').toBe(false);
      expect(existsSync(thumbsRoot), '缩略图根目录不应被整体删除').toBe(true);
    } finally {
      await cleanupPrivateRoot(request, priv);
    }
  });

  /**
   * 异常 - 删不存在 root 返 404
   * 场景：用一个明显不存在的 id
   * 预期：404
   * 覆盖：library_roots::delete 中 rows_affected=0 返 NotFound
   */
  test('异常 - 删除不存在的 root 应返回 404', async ({ request }) => {
    const res = await request.delete(`${BASE_URL}/api/library-roots/99999999`);
    expect(res.status()).toBe(404);
  });

  test.afterAll(async ({ request }) => {
    await assertNoStrayRoots(request);
  });
});

test.describe('Reset 接口的索引与缩略图清理行为', () => {
  /**
   * 正常 - reset 清空缩略图后新请求应仍可懒重建
   * 场景：私有 root 卷缩略图落盘 → reset(clear_thumbnails=true) → 重新请求 thumbnails/0 仍 200
   * 预期：200（说明 purge_thumbnails_all 把 thumb_dir 重建为空目录后仍可工作）
   * 覆盖：reset::reset 中 clear_thumbnails 走 purge_thumbnails_all
   */
  test('正常 - reset 清空缩略图后新请求应仍可懒重建', async ({ request }) => {
    const priv = await createPrivateRoot(request, 'priv-cleanup__reset-thumb');
    try {
      priv.addZipVolume('v');
      expect(await priv.sync()).toBe(1);
      const vol = (await listVolumes(request, { root: priv.rootId, per_page: 200 })).items[0]!;

      expect((await request.get(`${BASE_URL}/api/volumes/${vol.id}/thumbnails/0`)).status()).toBe(200);

      const resetRes = await request.post(`${BASE_URL}/api/reset`, {
        data: { clear_index: false, clear_labels: false, clear_thumbnails: true },
      });
      expect(resetRes.ok()).toBeTruthy();

      expect((await request.get(`${BASE_URL}/api/volumes/${vol.id}/thumbnails/0`)).status()).toBe(200);
    } finally {
      await cleanupPrivateRoot(request, priv);
    }
  });

  /**
   * 正常 - reset{clear_index:true} 后扫描不会重复添加 volume
   * 场景：私有 root 已有扫描完备的 volume → reset(clear_index=true) → scan → 查该 root 的 volume 列表
   * 预期：scan 的 added=0；该 root 卷数不变；id 集合无新增
   * 覆盖：scanner Phase 3 不因 indexed=0 走 INSERT
   */
  test('正常 - reset 清空索引后扫描不应重复添加卷', async ({ request }) => {
    const priv = await createPrivateRoot(request, 'priv-cleanup__reset-index');
    try {
      priv.addZipVolume('v');
      expect(await priv.sync()).toBe(1);
      const before = await listVolumes(request, { root: priv.rootId, per_page: 200 });
      const expectedTotal = before.total;
      expect(expectedTotal).toBeGreaterThan(0);

      const resetRes = await request.post(`${BASE_URL}/api/reset`, {
        data: { clear_index: true, clear_labels: false, clear_thumbnails: false },
      });
      expect(resetRes.ok()).toBeTruthy();

      const scanRes = await request.post(`${BASE_URL}/api/library-roots/scan`);
      expect(scanRes.ok()).toBeTruthy();
      expect(((await scanRes.json()) as { added: number }).added).toBe(0);

      const after = await listVolumes(request, { root: priv.rootId, per_page: 200 });
      expect(after.total).toBe(expectedTotal);
      const newIds = new Set(after.items.map((v) => v.id));
      for (const v of before.items) {
        expect(newIds.has(v.id), `卷 ${v.id} 应在 reset 后保留`).toBeTruthy();
      }
    } finally {
      await cleanupPrivateRoot(request, priv);
    }
  });

  /**
   * 异常 - reset 不清缩略图时磁盘缓存应保持不变
   * 场景：私有 root 卷缩略图落盘 → reset(clear_thumbnails=false) → 重新请求 thumbnails/0
   * 预期：返回 200 且 body 字节与 reset 前完全一致
   *       （缩略图生成是确定性的，字节相等 = 缓存未被清，懒重生成未发生）
   * 覆盖：reset 路径只在 clear_thumbnails=true 时清缓存；
   *       clear_thumbnails=false 时保留磁盘缓存
   */
  test('异常 - reset 不清缩略图时磁盘缓存应保持不变', async ({ request }) => {
    const priv = await createPrivateRoot(request, 'priv-cleanup__reset-keep-thumb');
    try {
      priv.addZipVolume('v');
      expect(await priv.sync()).toBe(1);
      const vol = (await listVolumes(request, { root: priv.rootId, per_page: 200 })).items[0]!;

      const before = await request.get(`${BASE_URL}/api/volumes/${vol.id}/thumbnails/0`);
      expect(before.status()).toBe(200);
      const beforeBody = await before.body();

      const resetRes = await request.post(`${BASE_URL}/api/reset`, {
        data: { clear_index: false, clear_labels: false, clear_thumbnails: false },
      });
      expect(resetRes.ok()).toBeTruthy();

      const after = await request.get(`${BASE_URL}/api/volumes/${vol.id}/thumbnails/0`);
      expect(after.status()).toBe(200);
      expect(Buffer.compare(beforeBody, await after.body()), '缩略图字节应保持不变').toBe(0);
    } finally {
      await cleanupPrivateRoot(request, priv);
    }
  });

  /**
   * 正常 - reset {clear_index:true} 后卷应能重新懒索引
   * 场景：私有 root 建立卷 → 单卷 GET 触发懒索引 page_count 落库 → reset(clear_index=true)
   *       清空 indexed/page_count → 再次单卷 GET
   * 预期：reset 后 GET /api/volumes/:id 返回 200、page_count>0、indexed=true
   *       （ensure_indexed 重新打开并落库，而非沿用被清空的旧索引）
   * 覆盖：reset clear_index 语义 + ensure_indexed 懒索引重建
   */
  test('正常 - reset 清空索引后应能对卷重新懒索引', async ({ request }) => {
    const priv = await createPrivateRoot(request, 'priv-cleanup__reset-relazy');
    try {
      priv.addZipVolume('v');
      expect(await priv.sync()).toBe(1);
      const id = (await listVolumes(request, { root: priv.rootId, per_page: 200 })).items[0]!.id;

      // 首次单卷 GET 触发懒索引，page_count 落库
      const first = await request.get(`${BASE_URL}/api/volumes/${id}`);
      expect(first.ok()).toBeTruthy();
      expect((await first.json()).page_count).toBeGreaterThan(0);

      // reset 清空索引
      const resetRes = await request.post(`${BASE_URL}/api/reset`, {
        data: { clear_index: true, clear_labels: false, clear_thumbnails: false },
      });
      expect(resetRes.ok()).toBeTruthy();

      // 再次单卷 GET：ensure_indexed 重新打开并落库
      const second = await request.get(`${BASE_URL}/api/volumes/${id}`);
      expect(second.ok()).toBeTruthy();
      const vol = await second.json();
      expect(vol.page_count).toBeGreaterThan(0);
      expect(vol.indexed).toBe(true);
    } finally {
      await cleanupPrivateRoot(request, priv);
    }
  });

  test.afterAll(async ({ request }) => {
    await assertNoStrayRoots(request);
  });
});

test.describe('Data directory (JIANCE_DATA_DIR 端到端)', () => {
  /**
   * 正常 - 缩略图生成后文件落在 <JIANCE_DATA_DIR>/thumbnails/<id>/0.jpg 且 db 存在
   * 场景：私有 root 扫描 + 请求 thumbnails/0 触发懒生成 → 检查磁盘落盘
   * 预期：<JIANCE_DATA_DIR>/db/jiance.db 存在；<JIANCE_DATA_DIR>/thumbnails/<id>/0.jpg 存在
   *       （缩略图 num 0-based）
   * 覆盖：后端 --data-dir 派生 db/thumbnails 的数据目录机制端到端生效
   *       （直连封死后容器内 --data-dir 为 /tmp/jiance-e2e-data）
   */
  test('正常 - 缩略图生成后落在 <JIANCE_DATA_DIR>/thumbnails/<id>/0.jpg 且 db 存在', async ({ request }) => {
    const priv = await createPrivateRoot(request, 'priv-cleanup__data-dir');
    try {
      priv.addZipVolume('v');
      expect(await priv.sync()).toBe(1);
      const id = (await listVolumes(request, { root: priv.rootId, per_page: 200 })).items[0]!.id;

      expect((await request.get(`${BASE_URL}/api/volumes/${id}/thumbnails/0`)).status()).toBe(200);

      expect(existsSync(join(DATA_DIR, 'db', 'jiance.db'))).toBeTruthy();
      expect(existsSync(join(DATA_DIR, 'thumbnails', String(id), '0.jpg'))).toBeTruthy();
    } finally {
      await cleanupPrivateRoot(request, priv);
    }
  });

  test.afterAll(async ({ request }) => {
    await assertNoStrayRoots(request);
  });
});
test.describe('卷 IO e2e', () => {
  test.beforeAll(async ({ request }) => {
    await ensureSharedRoots(request);
  });

  /** 触发一次完整扫描并断言成功。 */
  async function scanComplete(request: APIRequestContext): Promise<void> {
    const res = await request.post(`${BASE_URL}/api/library-roots/scan`, { data: {} });
    expect(res.ok()).toBeTruthy();
  }

  /** 直读私有根下按标题定位的卷落库行（DB 不可读即判错）。 */
  function dbRowOfTitle(rootId: number, title: string): VolumeDbRow {
    const rows = readVolumeRowsByRoot(join(DATA_DIR, 'db', 'jiance.db'), rootId);
    expect(rows, '应能直读 volume 落库行').not.toBeNull();
    const row = (rows as VolumeDbRow[]).find((r) => r.displayTitle === title);
    expect(row, `卷 ${title} 应已入库`).toBeDefined();
    return row as VolumeDbRow;
  }

  /**
   * 正常 - folder 后端读首页
   * 场景：sample-folder（kind=folder，含 3 张 png）已被扫描
   * 预期：GET /api/volumes/<id>/pages/0 → 200，Content-Type image/png，body 前 8 字节 = PNG magic
   * 覆盖：FolderHandle::open + read_page + 后端落库 source_kind=folder
   */
  test('正常 - folder 卷读首页应返回 PNG 图片内容', async ({ request }) => {
    const items = await listVolumeRows(request);
    const folder = items.find((v) => v.source_kind === 'folder');
    expect(folder, 'fixtures 中应有一个 folder 卷').toBeDefined();

    const res = await request.get(`${BASE_URL}/api/volumes/${folder!.id}/pages/0`);
    expect(res.status()).toBe(200);
    expect(res.headers()['content-type']).toMatch(/image\/png/);
    const body = await res.body();
    expect(body.length).toBeGreaterThan(0);
    const head = Array.from(body.subarray(0, PNG_MAGIC.length));
    expect(head).toEqual(PNG_MAGIC);
  });

  /**
   * 正常 - zip 后端读首页
   * 场景：test_comic_1.zip / test_comic_2.zip（kind=zip）之一
   * 预期：GET /api/volumes/<id>/pages/0 → 200，Content-Type image/*，body 非空
   * 覆盖：ZipHandle::open + read_page
   */
  test('正常 - zip 卷读首页应返回图片内容', async ({ request }) => {
    const items = await listVolumeRows(request);
    const zip = items.find((v) => v.source_kind === 'zip');
    expect(zip, 'fixtures 中应至少有一个 zip 卷').toBeDefined();

    const res = await request.get(`${BASE_URL}/api/volumes/${zip!.id}/pages/0`);
    expect(res.status()).toBe(200);
    expect(res.headers()['content-type']).toMatch(/^image\//);
    const body = await res.body();
    expect(body.length).toBeGreaterThan(0);
  });

  /**
   * 正常 - 懒索引触发后 page_count 落库
   * 场景：取任一未索引卷（page_count 仍为 0），先调 GET /api/volumes/:id 触发 ensure_indexed
   *       再调 GET /api/volumes/:id 拿 page_count
   * 预期：第二次 GET 返回的 page_count > 0
   * 覆盖：ensure_indexed 一次性懒计算并写库
   */
  test('正常 - 首次读页触发懒索引后 page_count 应大于 0', async ({ request }) => {
    const items = await listVolumeRows(request);
    const target = items[0];
    expect(target, '至少需要一个 fixture 卷').toBeDefined();

    // 第一次：触发 ensure_indexed
    const first = await request.get(`${BASE_URL}/api/volumes/${target.id}/pages/0`);
    expect(first.status()).toBe(200);

    // 第二次：page_count 应当已落库
    const second = await request.get(`${BASE_URL}/api/volumes/${target.id}`);
    expect(second.status()).toBe(200);
    const vol = await second.json();
    expect(vol.page_count).toBeGreaterThan(0);
  });

  /**
   * 异常 - 越界页 400
   * 场景：page_count = N 的卷，请求 num = N
   * 预期：400 Bad Request
   * 覆盖：pages::get_page 入口处 page >= page_count 校验
   */
  test('异常 - 请求越界页应返回 400', async ({ request }) => {
    const items = await listVolumeRows(request);
    const target = items[0];

    // 先确保 page_count 落库
    const ensure = await request.get(`${BASE_URL}/api/volumes/${target.id}/pages/0`);
    expect(ensure.status()).toBe(200);
    const vol = (await request.get(`${BASE_URL}/api/volumes/${target.id}`).then((r) => r.json())) as {
      page_count: number;
    };
    expect(vol.page_count).toBeGreaterThan(0);

    const res = await request.get(`${BASE_URL}/api/volumes/${target.id}/pages/${vol.page_count}`);
    expect(res.status()).toBe(400);
  });

  /**
   * 异常 - 不存在 volume id 404
   * 场景：用一个明显不存在的 id
   * 预期：404
   * 覆盖：DB 查不到对应行时返 NotFound 而非 500
   */
  test('异常 - 请求不存在的卷应返回 404', async ({ request }) => {
    const res = await request.get(`${BASE_URL}/api/volumes/9999999/pages/0`);
    expect(res.status()).toBe(404);
  });

  /**
   * 异常 - 文件夹与 zip 卷越界读页应该返回带请求页号的 400
   * 场景：私有根内 2 页 folder 卷与单页 zip 卷，各请求页 9（远超页数）
   * 预期：两者都 400，错误文案含 "Page 9 out of range"（越界由各类型句柄判定、页号随错误返回）
   * 覆盖：folder / zip 句柄的读页越界判定与错误文案
   */
  test('异常 - 文件夹与 zip 卷越界读页应该返回带页号的 400', async ({ request }) => {
    const priv = await createPrivateRoot(request, 'priv-io__out-of-range');
    try {
      priv.addFolderVolume('folder', { pages: 2 });
      priv.addZipVolume('zip');
      expect(await priv.sync()).toBe(2);
      const folder = await priv.resolveVolume('folder');
      const zip = await priv.resolveVolume('zip');

      for (const vol of [folder, zip]) {
        const res = await request.get(`${BASE_URL}/api/volumes/${vol.id}/pages/9`);
        expect(res.status(), `${vol.display_title} 越界读页应 400`).toBe(400);
        expect((await res.json()).error, '越界错误应含请求页号').toContain('Page 9 out of range');
      }
    } finally {
      await cleanupPrivateRoot(request, priv);
    }
  });

  /**
   * 正常 - 文件夹卷直属非图片文件应该计入内容指纹
   * 场景：私有根内两个 folder 卷，内部页文件名与大小完全相同；其中一个多一个直属 notes.txt
   * 预期：两卷页数都为 1（非图片不进页集合），但内容指纹不同（直属全部文件口径）
   * 覆盖：folder 清单取目录直属全部文件、不区分图片
   */
  test('正常 - 文件夹卷直属非图片文件应该计入内容指纹', async ({ request }) => {
    const priv = await createPrivateRoot(request, 'priv-io__folder-listing');
    try {
      for (const name of ['only-image', 'with-notes']) {
        const dir = join(priv.dir, name);
        fs.mkdirSync(dir, { recursive: true });
        fs.writeFileSync(join(dir, 'page.png'), buildPng(100, 150, [64, 160, 220]));
      }
      const notesPath = join(priv.dir, 'with-notes', 'notes.txt');
      fs.writeFileSync(notesPath, 'notes');
      stampPrivateTail(notesPath);
      // 新增文件改动了卷目录 mtime：两个卷目录都重新落回私有尾带（带内互异）
      stampPrivateTail(join(priv.dir, 'only-image'));
      stampPrivateTail(join(priv.dir, 'with-notes'));

      await scanComplete(request);

      const onlyImage = dbRowOfTitle(priv.rootId, 'only-image');
      const withNotes = dbRowOfTitle(priv.rootId, 'with-notes');
      expect(onlyImage.pageCount, '页集合取直属图片').toBe(1);
      expect(withNotes.pageCount, '非图片文件不进页集合').toBe(1);
      expect(onlyImage.contentFingerprint?.startsWith('folder:')).toBe(true);
      expect(withNotes.contentFingerprint, '直属非图片文件应计入内容指纹').not.toBe(
        onlyImage.contentFingerprint,
      );
    } finally {
      await cleanupPrivateRoot(request, priv);
    }
  });

  /**
   * 正常 - zip 非图片条目应该计入内容指纹
   * 场景：私有根内两个 zip，图片条目名与大小相同；其中一个多一个 notes.txt 条目
   * 预期：两卷页数都为 1，但内容指纹不同（压缩包内全部文件条目口径）
   * 覆盖：zip 清单取全部文件条目、不区分图片
   */
  test('正常 - zip 非图片条目应该计入内容指纹', async ({ request }) => {
    const priv = await createPrivateRoot(request, 'priv-io__zip-listing');
    try {
      const pageEntry = { name: `${priv.name}__page.png`, data: buildPng(100, 150, [220, 120, 60]) };
      priv.addZipVolume('only-image', { entries: [pageEntry] });
      priv.addZipVolume('with-notes', {
        entries: [pageEntry, { name: `${priv.name}__notes.txt`, data: Buffer.from('notes') }],
      });
      expect(await priv.sync()).toBe(2);

      const onlyImage = dbRowOfTitle(priv.rootId, 'only-image');
      const withNotes = dbRowOfTitle(priv.rootId, 'with-notes');
      expect(onlyImage.pageCount).toBe(1);
      expect(withNotes.pageCount, '非图片条目不进页集合').toBe(1);
      expect(onlyImage.contentFingerprint?.startsWith('zip:')).toBe(true);
      expect(withNotes.contentFingerprint, '非图片条目应计入内容指纹').not.toBe(
        onlyImage.contentFingerprint,
      );
    } finally {
      await cleanupPrivateRoot(request, priv);
    }
  });

  /**
   * 正常 - zip 目录占位条目应该不计入内容指纹
   * 场景：私有根内先入库单图片条目 zip，再加入「同样图片条目 + 目录占位条目 `sub/`」的 zip
   * 预期：目录占位条目不进清单 → 两 zip 指纹一致 → 后者按同内容副本去重（卷数不变）
   * 覆盖：zip 清单跳过目录占位条目
   */
  test('正常 - zip 目录占位条目应该不计入内容指纹', async ({ request }) => {
    const priv = await createPrivateRoot(request, 'priv-io__zip-dir-entry');
    try {
      const pageEntry = { name: `${priv.name}__page.png`, data: buildPng(100, 150, [220, 120, 60]) };
      priv.addZipVolume('plain', { entries: [pageEntry] });
      expect(await priv.sync()).toBe(1);

      priv.addZipVolume('with-dir', {
        entries: [pageEntry, { name: `${priv.name}__sub/`, data: Buffer.alloc(0) }],
      });
      await scanComplete(request);

      const list = await listVolumesByRoot(request, priv.rootId);
      expect(list.total, '目录占位条目不改变指纹：差异条目按同内容副本去重').toBe(1);
      expect(dbRowOfTitle(priv.rootId, 'plain').contentFingerprint?.startsWith('zip:')).toBe(true);
    } finally {
      await cleanupPrivateRoot(request, priv);
    }
  });
});

test.describe('Empty Volume', () => {
  const fs = require('fs');
  const path = require('path');

  /**
   * 正常 - 空 zip 卷应返回 page_count=0
   * 场景：数据目录下运行时构造仅含 EOCD 的空 zip → 注册为 library root → 扫描
   * 预期：空 zip 被扫描为卷；单卷 GET 触发懒索引后 page_count=0（打开成功但无图片页）
   * 覆盖：zip 后端对零条目归档的打开与计数
   */
  test('正常 - 空 zip 卷应返回 page_count=0', async ({ request }) => {
    const emptyDir = path.join(DATA_DIR, 'e2e-empty-zip');
    fs.mkdirSync(emptyDir, { recursive: true });
    fs.writeFileSync(path.join(emptyDir, 'empty.zip'), buildEmptyZip());

    const create = await request.post(`${BASE_URL}/api/library-roots`, { data: { path: emptyDir } });
    expect(create.ok()).toBeTruthy();
    const root = (await create.json()) as { id: number };
    try {
      const scanRes = await request.post(`${BASE_URL}/api/library-roots/scan`);
      expect(scanRes.ok()).toBeTruthy();

      const list = await (await request.post(`${BASE_URL}/api/volumes`, { data: { per_page: 50 } })).json();
      const empty = (list.items as Array<{ id: number; display_title: string }>).find(
        (v) => v.display_title === 'empty',
      );
      expect(empty, '空 zip 应被扫描为卷').toBeDefined();

      const vol = (await (await request.get(`${BASE_URL}/api/volumes/${empty!.id}`)).json()) as {
        page_count: number;
      };
      expect(vol.page_count).toBe(0);
    } finally {
      await request.delete(`${BASE_URL}/api/library-roots/${root.id}`);
    }
  });

  /**
   * 正常 - 空文件夹 root 扫描后应不产生卷
   * 场景：数据目录下运行时构造不含任何图片/归档的空目录 → 注册为 library root → 扫描
   * 预期：卷列表中无该 root 下的任何卷（scanner 只收集 zip/7z 与含图片的目录；
   *       scan_all_roots 为全量扫描，不断言各摘要计数）
   * 覆盖：scanner collect_entries 对空目录不产出卷条目
   */
  test('正常 - 空文件夹 root 扫描后应不产生卷', async ({ request }) => {
    const emptyDir = path.join(DATA_DIR, 'e2e-empty-folder');
    fs.mkdirSync(emptyDir, { recursive: true });

    const create = await request.post(`${BASE_URL}/api/library-roots`, { data: { path: emptyDir } });
    expect(create.ok()).toBeTruthy();
    const root = (await create.json()) as { id: number };
    try {
      const scanRes = await request.post(`${BASE_URL}/api/library-roots/scan`);
      expect(scanRes.ok()).toBeTruthy();

      const list = await (await request.post(`${BASE_URL}/api/volumes`, { data: { per_page: 50 } })).json();
      const underRoot = (list.items as Array<{ source_path: string }>).filter((v) =>
        v.source_path.startsWith(emptyDir),
      );
      expect(underRoot).toEqual([]);
    } finally {
      await request.delete(`${BASE_URL}/api/library-roots/${root.id}`);
    }
  });
});

test.describe('扫描摘要与落库口径', () => {
  const dbPath = join(DATA_DIR, 'db', 'jiance.db');

  test.afterAll(async ({ request }) => {
    await cleanupAllPrivateRoots(request);
    await assertNoStrayRoots(request);
  });

  /** 触发一次完整扫描并返回响应摘要。 */
  async function scanComplete(
    request: APIRequestContext,
  ): Promise<{ added: number; updated: number; removed: number }> {
    const res = await request.post(`${BASE_URL}/api/library-roots/scan`, { data: {} });
    expect(res.ok()).toBeTruthy();
    return (await res.json()) as { added: number; updated: number; removed: number };
  }

  /** 直读私有根下按路径定位的卷落库行（本组断言依赖落库字段，DB 不可读即判错）。 */
  function dbRowOf(rootId: number, sourcePath: string): VolumeDbRow {
    const rows = readVolumeRowsByRoot(dbPath, rootId);
    expect(rows, '应能直读 volume 落库行').not.toBeNull();
    const row = (rows as VolumeDbRow[]).find((r) => r.sourcePath === sourcePath);
    expect(row, `卷 ${sourcePath} 应已入库`).toBeDefined();
    return row as VolumeDbRow;
  }

  test('正常 - 全新库首次扫描应该把卷计为新增且其余计数为零', async ({ request }) => {
    const priv = await createPrivateRoot(request, 'priv-scan__fresh');
    try {
      priv.addZipVolume('v');
      const result = await scanComplete(request);
      expect(result.added).toBe(1);
      expect(result.updated).toBe(0);
      expect(result.removed).toBe(0);
      expect((await listVolumesByRoot(request, priv.rootId)).total).toBe(1);
    } finally {
      await cleanupPrivateRoot(request, priv);
    }
  });

  test('正常 - 空库扫描应该三项计数全为零', async ({ request }) => {
    const priv = await createPrivateRoot(request, 'priv-scan__empty');
    try {
      const result = await scanComplete(request);
      expect(result.added).toBe(0);
      expect(result.updated).toBe(0);
      expect(result.removed).toBe(0);
      expect((await listVolumesByRoot(request, priv.rootId)).total).toBe(0);
    } finally {
      await cleanupPrivateRoot(request, priv);
    }
  });

  test('正常 - 未变更重扫应该三项计数全为零', async ({ request }) => {
    const priv = await createPrivateRoot(request, 'priv-scan__unchanged');
    try {
      priv.addZipVolume('v');
      expect(await priv.sync()).toBe(1);
      const result = await scanComplete(request);
      expect(result.added).toBe(0);
      expect(result.updated).toBe(0);
      expect(result.removed).toBe(0);
    } finally {
      await cleanupPrivateRoot(request, priv);
    }
  });

  test('正常 - 新增卷扫描后应该顺带写入索引与指纹而探测失败的卷保持未索引', async ({ request }) => {
    const priv = await createPrivateRoot(request, 'priv-scan__index');
    try {
      const okPath = priv.addZipVolume('ok');
      const brokenPath = join(priv.dir, 'broken.zip');
      fs.writeFileSync(brokenPath, 'not a zip archive');
      stampPrivateTail(brokenPath);
      const folderPath = priv.addFolderVolume('A', { pages: 2 });

      await scanComplete(request);

      const ok = dbRowOf(priv.rootId, okPath);
      expect(ok.indexed, 'zip 新增即索引就绪').toBe(1);
      expect(ok.pageCount, '页数为图片条目数').toBe(1);
      expect(ok.contentFingerprint?.startsWith('zip:'), '顺带计算的指纹一并入库').toBe(true);

      const folder = dbRowOf(priv.rootId, folderPath);
      expect(folder.indexed, 'folder 新增即索引就绪').toBe(1);
      expect(folder.pageCount, '页数为直属图片数').toBe(2);
      expect(folder.contentFingerprint?.startsWith('folder:')).toBe(true);

      const broken = dbRowOf(priv.rootId, brokenPath);
      expect(broken.indexed, '探测失败保持未索引').toBe(0);
      expect(broken.pageCount).toBe(0);
      expect(broken.contentFingerprint, '探测失败不写指纹').toBeNull();
    } finally {
      await cleanupPrivateRoot(request, priv);
    }
  });

  test('正常 - 内容变更重扫后应该在落库时刷新索引与指纹', async ({ request }) => {
    const priv = await createPrivateRoot(request, 'priv-scan__content-change');
    try {
      const volPath = priv.addZipVolume('v');
      expect(await priv.sync()).toBe(1);
      const before = dbRowOf(priv.rootId, volPath);

      // 换用另一份异内容 zip 覆盖同一路径（条目名不同 → 指纹不同）
      const otherPath = priv.addZipVolume('other');
      fs.copyFileSync(otherPath, volPath);
      fs.rmSync(otherPath);
      stampPrivateTail(volPath);

      const result = await scanComplete(request);
      expect(result.updated).toBe(1);
      expect(result.added).toBe(0);
      expect(result.removed).toBe(0);

      const after = dbRowOf(priv.rootId, volPath);
      expect(after.id, '内容变更不是删除重建').toBe(before.id);
      expect(after.indexed, '内容变更后索引状态就绪').toBe(1);
      expect(after.pageCount).toBeGreaterThan(0);
      expect(after.contentFingerprint, '内容变更后新指纹写回').not.toBe(before.contentFingerprint);
      expect(after.contentFingerprint?.startsWith('zip:')).toBe(true);
    } finally {
      await cleanupPrivateRoot(request, priv);
    }
  });

  test('正常 - 签名变化但指纹未变时重扫应该不写库且不计数', async ({ request }) => {
    const priv = await createPrivateRoot(request, 'priv-scan__sig-only');
    try {
      const volPath = priv.addZipVolume('v');
      expect(await priv.sync()).toBe(1);
      const before = dbRowOf(priv.rootId, volPath);

      // 只改 mtime（内容未变）：签名变化、指纹不变
      stampPrivateTail(volPath);

      const result = await scanComplete(request);
      expect(result.added).toBe(0);
      expect(result.updated).toBe(0);
      expect(result.removed).toBe(0);

      const after = dbRowOf(priv.rootId, volPath);
      expect(after.volumeStatSig, '指纹未变不回写签名').toBe(before.volumeStatSig);
      expect(after.contentFingerprint).toBe(before.contentFingerprint);
      expect(after.pageCount).toBe(before.pageCount);
      expect(after.indexed).toBe(before.indexed);
    } finally {
      await cleanupPrivateRoot(request, priv);
    }
  });

  test('正常 - 卷全部消失后重扫应该按删除计数且卷列表清空', async ({ request }) => {
    const priv = await createPrivateRoot(request, 'priv-scan__empty-out');
    try {
      const aPath = priv.addZipVolume('a');
      const bPath = priv.addZipVolume('b');
      expect(await priv.sync()).toBe(2);

      fs.rmSync(aPath);
      fs.rmSync(bPath);

      const result = await scanComplete(request);
      expect(result.added).toBe(0);
      expect(result.updated).toBe(0);
      expect(result.removed).toBe(2);
      expect((await listVolumesByRoot(request, priv.rootId)).total).toBe(0);
    } finally {
      await cleanupPrivateRoot(request, priv);
    }
  });

  test('正常 - 首扫后加入同内容副本时重扫应该不计入任何计数', async ({ request }) => {
    const priv = await createPrivateRoot(request, 'priv-scan__same-content-copy');
    try {
      const masterPath = priv.addZipVolume('master');
      expect(await priv.sync()).toBe(1);

      const copyPath = join(priv.dir, 'z-copy.zip');
      fs.copyFileSync(masterPath, copyPath);
      stampPrivateTail(copyPath);

      const result = await scanComplete(request);
      expect(result.added).toBe(0);
      expect(result.updated).toBe(0);
      expect(result.removed).toBe(0);

      const page = await listVolumesByRoot(request, priv.rootId);
      expect(page.total, '同内容副本去重：总数不因副本增加').toBe(1);
      expect(page.items[0]!.source_path).toBe(masterPath);
    } finally {
      await cleanupPrivateRoot(request, priv);
    }
  });

  test('正常 - 仅扩展名大小写变化时重扫应该改绑卷记录并计入修改', async ({ request }) => {
    const priv = await createPrivateRoot(request, 'priv-scan__extension-case');
    try {
      const volPath = priv.addZipVolume('v');
      expect(await priv.sync()).toBe(1);
      const before = dbRowOf(priv.rootId, volPath);

      const upperPath = join(priv.dir, 'v.ZIP');
      fs.renameSync(volPath, upperPath);

      const result = await scanComplete(request);
      expect(result.added, '卷 id 延续、不产生删除 / 新增').toBe(0);
      expect(result.updated, '路径变化按移动计入修改').toBe(1);
      expect(result.removed).toBe(0);

      const after = dbRowOf(priv.rootId, upperPath);
      expect(after.id).toBe(before.id);
      expect((await listVolumesByRoot(request, priv.rootId)).total).toBe(1);
    } finally {
      await cleanupPrivateRoot(request, priv);
    }
  });
});

test.describe('卷事件对缓存与落库的效果', () => {
  const dbPath = join(DATA_DIR, 'db', 'jiance.db');

  test.afterAll(async ({ request }) => {
    await cleanupAllPrivateRoots(request);
    await assertNoStrayRoots(request);
  });

  /** 触发一次完整扫描并返回摘要。 */
  async function scanComplete(
    request: APIRequestContext,
  ): Promise<{ added: number; updated: number; removed: number }> {
    const res = await request.post(`${BASE_URL}/api/library-roots/scan`, { data: {} });
    expect(res.ok()).toBeTruthy();
    return (await res.json()) as { added: number; updated: number; removed: number };
  }

  /** 页缓存条目数（全局计数，按增量断言）。 */
  async function pageCacheEntries(request: APIRequestContext): Promise<number> {
    const stats = (await (await request.get(`${BASE_URL}/api/monitoring/page-cache`)).json()) as {
      entries: number;
    };
    return stats.entries;
  }

  /** 直读私有根下按 id 定位的卷落库行（DB 不可读即判错）。 */
  function dbRowOfId(rootId: number, volumeId: number): VolumeDbRow {
    const rows = readVolumeRowsByRoot(dbPath, rootId);
    expect(rows, '应能直读 volume 落库行').not.toBeNull();
    const row = (rows as VolumeDbRow[]).find((r) => r.id === volumeId);
    expect(row, `卷 ${volumeId} 应已入库`).toBeDefined();
    return row as VolumeDbRow;
  }

  /** 卷缩略图目录（`<data-dir>/thumbnails/<id>/`）。 */
  function thumbDirOf(volumeId: number): string {
    return join(DATA_DIR, 'thumbnails', String(volumeId));
  }

  /**
   * 正常 - 内容变更重扫应该清该卷页缓存与缩略图并按新内容读页
   * 场景：私有根内 zip 卷读页并生成缩略图后，同路径覆盖为异内容 zip（页字节不同）再完整扫描
   * 预期：updated=1；该卷页缓存条目被清（-1）、缩略图目录被删；句柄失效后按新内容读页得到新字节；
   *       落库索引状态就绪且指纹为 `zip:` 前缀值
   * 覆盖：内容变更联动的缓存清理（页缓存 + 缩略图）、io 句柄失效、探测结果写回
   */
  test('正常 - 内容变更重扫应该清该卷页缓存与缩略图并按新内容读页', async ({ request }) => {
    const priv = await createPrivateRoot(request, 'priv-scan__event-content-change');
    try {
      const volPath = priv.addZipVolume('v');
      expect(await priv.sync()).toBe(1);
      const vol = await priv.resolveVolume('v');

      const firstPage = await request.get(`${BASE_URL}/api/volumes/${vol.id}/pages/0`);
      expect(firstPage.status()).toBe(200);
      const beforeBytes = await firstPage.body();
      expect((await request.get(`${BASE_URL}/api/volumes/${vol.id}/thumbnails/0`)).status()).toBe(
        200,
      );
      const thumbDir = thumbDirOf(vol.id);
      expect(existsSync(thumbDir), '前置：缩略图已落盘').toBe(true);
      const entriesBefore = await pageCacheEntries(request);

      // 同路径覆盖为异内容 zip：条目名与页字节都不同
      const otherPath = priv.addZipVolume('other', {
        entries: [{ name: `${priv.name}__other.png`, data: buildPng(120, 180, [10, 200, 30]) }],
      });
      fs.copyFileSync(otherPath, volPath);
      fs.rmSync(otherPath);
      stampPrivateTail(volPath);

      const scan = await scanComplete(request);
      expect(scan.updated).toBe(1);
      expect(scan.removed).toBe(0);

      expect(await pageCacheEntries(request), '内容变更应清该卷页缓存').toBe(entriesBefore - 1);
      expect(existsSync(thumbDir), '内容变更应清缩略图').toBe(false);

      const afterPage = await request.get(`${BASE_URL}/api/volumes/${vol.id}/pages/0`);
      expect(afterPage.status()).toBe(200);
      expect(Buffer.compare(await afterPage.body(), beforeBytes), '句柄失效后读到新内容').not.toBe(
        0,
      );

      const row = dbRowOfId(priv.rootId, vol.id);
      expect(row.indexed, '探测成功即索引就绪').toBe(1);
      expect(row.contentFingerprint?.startsWith('zip:')).toBe(true);
    } finally {
      await cleanupPrivateRoot(request, priv);
    }
  });

  /**
   * 正常 - 移动重扫应该保留页缓存与缩略图并更新路径派生字段
   * 场景：私有根内 zip 卷读页并生成缩略图后移入子目录，再完整扫描
   * 预期：updated=1、added=0、removed=0；页缓存条目数不变、缩略图目录保留（内容未变）；
   *       落库的 source_path 与 path_under_library_root 随之更新、标题不变、卷 id 延续
   * 覆盖：移动联动的改绑（路径派生字段）与「移动不清缓存」
   */
  test('正常 - 移动重扫应该保留页缓存与缩略图并更新路径派生字段', async ({ request }) => {
    const priv = await createPrivateRoot(request, 'priv-scan__event-move-keep-cache');
    try {
      const volPath = priv.addZipVolume('v');
      expect(await priv.sync()).toBe(1);
      const vol = await priv.resolveVolume('v');
      expect((await request.get(`${BASE_URL}/api/volumes/${vol.id}/pages/0`)).status()).toBe(200);
      expect((await request.get(`${BASE_URL}/api/volumes/${vol.id}/thumbnails/0`)).status()).toBe(
        200,
      );
      const thumbDir = thumbDirOf(vol.id);
      const entriesBefore = await pageCacheEntries(request);

      const sub = join(priv.dir, 'sub');
      fs.mkdirSync(sub);
      const movedPath = join(sub, 'v.zip');
      fs.renameSync(volPath, movedPath);

      const scan = await scanComplete(request);
      expect(scan.updated).toBe(1);
      expect(scan.added).toBe(0);
      expect(scan.removed).toBe(0);

      expect(await pageCacheEntries(request), '移动内容未变，页缓存保留').toBe(entriesBefore);
      expect(existsSync(thumbDir), '移动内容未变，缩略图保留').toBe(true);

      const row = dbRowOfId(priv.rootId, vol.id);
      expect(row.sourcePath, '绑定路径更新为新位置').toBe(movedPath);
      expect(row.pathUnderLibraryRoot, '父目录相对库根的路径随之更新').toBe('sub');
      expect(row.displayTitle, '内容未变，标题不变').toBe('v');
    } finally {
      await cleanupPrivateRoot(request, priv);
    }
  });

  /**
   * 正常 - 删除卷重扫应该清该卷页缓存与缩略图并移除卷行
   * 场景：私有根内 zip 卷读页并生成缩略图后删除文件，再完整扫描
   * 预期：removed=1；该卷页缓存条目被清（-1）、缩略图目录被删；该根下卷列表为空
   * 覆盖：删卷联动的缓存清理（页缓存 + 缩略图）与卷行删除
   */
  test('正常 - 删除卷重扫应该清该卷页缓存与缩略图并移除卷行', async ({ request }) => {
    const priv = await createPrivateRoot(request, 'priv-scan__event-removed-purge');
    try {
      const volPath = priv.addZipVolume('v');
      expect(await priv.sync()).toBe(1);
      const vol = await priv.resolveVolume('v');
      expect((await request.get(`${BASE_URL}/api/volumes/${vol.id}/pages/0`)).status()).toBe(200);
      expect((await request.get(`${BASE_URL}/api/volumes/${vol.id}/thumbnails/0`)).status()).toBe(
        200,
      );
      const thumbDir = thumbDirOf(vol.id);
      const entriesBefore = await pageCacheEntries(request);

      fs.rmSync(volPath);

      const scan = await scanComplete(request);
      expect(scan.removed).toBe(1);

      expect(await pageCacheEntries(request), '删卷应清该卷页缓存').toBe(entriesBefore - 1);
      expect(existsSync(thumbDir), '删卷应清缩略图').toBe(false);
      expect((await listVolumesByRoot(request, priv.rootId)).total).toBe(0);
    } finally {
      await cleanupPrivateRoot(request, priv);
    }
  });

  /**
   * 正常 - 内容变更后探测失败应该保持未索引且指纹为空
   * 场景：私有根内 zip 卷扫描入库后，同路径覆盖为纯文本（不可打开）再完整扫描
   * 预期：updated=1；落库索引状态归零、页数清零、内容指纹为 NULL（待下次重试）
   * 覆盖：内容变更联动的探测失败分支（写回未就绪状态）
   */
  test('正常 - 内容变更后探测失败应该保持未索引且指纹为空', async ({ request }) => {
    const priv = await createPrivateRoot(request, 'priv-scan__event-content-broken');
    try {
      const volPath = priv.addZipVolume('v');
      expect(await priv.sync()).toBe(1);
      const vol = await priv.resolveVolume('v');
      expect(dbRowOfId(priv.rootId, vol.id).indexed, '前置：探测成功已就绪').toBe(1);

      fs.writeFileSync(volPath, 'this is not a zip archive');
      stampPrivateTail(volPath);

      const scan = await scanComplete(request);
      expect(scan.updated).toBe(1);

      const row = dbRowOfId(priv.rootId, vol.id);
      expect(row.indexed, '探测失败保持未索引').toBe(0);
      expect(row.pageCount, '页数清零').toBe(0);
      expect(row.contentFingerprint, '探测失败不写指纹').toBeNull();
    } finally {
      await cleanupPrivateRoot(request, priv);
    }
  });

  /**
   * 正常 - reset 清空索引应该同时清掉卷的失败标记
   * 场景：私有根内损坏 zip 卷请求读页落位失败后，reset(clear_index=true)
   * 预期：reset 前该卷 failed=true；reset 后 failed=false（全库索引状态与失败标记一并归零）
   * 覆盖：卷域重置的「全库清空」语义（含失败标记）
   */
  test('正常 - reset 清空索引应该同时清掉卷的失败标记', async ({ request }) => {
    const priv = await createPrivateRoot(request, 'priv-scan__event-reset-failure');
    try {
      const brokenPath = join(priv.dir, 'v.zip');
      fs.writeFileSync(brokenPath, 'not a zip archive');
      stampPrivateTail(brokenPath);
      await scanComplete(request);
      const vol = await priv.resolveVolume('v');

      expect((await request.get(`${BASE_URL}/api/volumes/${vol.id}/pages/0`)).status()).toBe(500);
      let list = await listVolumesByRoot(request, priv.rootId);
      expect(list.items.find((v) => v.id === vol.id)!.failed, '前置：读失败已落位').toBe(true);

      const resetRes = await request.post(`${BASE_URL}/api/reset`, {
        data: { clear_index: true, clear_labels: false, clear_thumbnails: false },
      });
      expect(resetRes.ok()).toBeTruthy();

      list = await listVolumesByRoot(request, priv.rootId);
      expect(list.items.find((v) => v.id === vol.id)!.failed, 'reset 应清失败标记').toBe(false);
    } finally {
      await cleanupPrivateRoot(request, priv);
    }
  });

  /**
   * 正常 - reset 清空缩略图应该删除缩略图子目录并保留根目录
   * 场景：私有根内 zip 卷生成缩略图后 reset(clear_thumbnails=true)，随后重新请求该页缩略图
   * 预期：reset 后该卷缩略图子目录不存在、缩略图根目录仍存在；再次请求 200（懒重建）
   * 覆盖：卷域重置的缩略图目录清空（整树清空后重建为空目录）
   */
  test('正常 - reset 清空缩略图应该删除缩略图子目录并保留根目录', async ({ request }) => {
    const priv = await createPrivateRoot(request, 'priv-scan__event-reset-thumbs');
    try {
      priv.addZipVolume('v');
      expect(await priv.sync()).toBe(1);
      const vol = await priv.resolveVolume('v');
      const thumbUrl = `${BASE_URL}/api/volumes/${vol.id}/thumbnails/0`;
      expect((await request.get(thumbUrl)).status()).toBe(200);
      const thumbDir = thumbDirOf(vol.id);
      const thumbsRoot = join(DATA_DIR, 'thumbnails');
      expect(existsSync(thumbDir), '前置：缩略图已落盘').toBe(true);

      const resetRes = await request.post(`${BASE_URL}/api/reset`, {
        data: { clear_index: false, clear_labels: false, clear_thumbnails: true },
      });
      expect(resetRes.ok()).toBeTruthy();

      expect(existsSync(thumbDir), 'reset 应清空缩略图子目录').toBe(false);
      expect(existsSync(thumbsRoot), '缩略图根目录应保留').toBe(true);
      expect((await request.get(thumbUrl)).status(), '再次请求可懒重建').toBe(200);
    } finally {
      await cleanupPrivateRoot(request, priv);
    }
  });
});
