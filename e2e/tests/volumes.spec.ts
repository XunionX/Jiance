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
 * - 卷列表 / 详情 / 页码索引 / 批量取页 / 失败标记等后端 API 行为
 * - 卷身份双键（source_path + content_fingerprint）与变更联动：移动保 id、内容变更重探测、去重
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
  resolveSharedVolume,
  assertSharedChain,
  assertNeighborIs,
  listVolumesByRoot,
  stampPrivateTail,
  countVolumeLabelMappings,
  readVolumeRowsByRoot,
  volumeByTitle,
  BASE_URL,
  DATA_DIR,
  SHARED_ORDER,
  scaleMs,
  type APIRequestContext,
  type Page,
  type PrivateRoot,
  type VolumeDbRow,
} from '../fixtures';
import {
  buildBrokenImageZip,
  buildEmptyZip,
  buildNoisePng,
  buildPng,
  buildStoredZip,
} from '../fixtures/data/builders';
import * as fs from 'fs';
import { join } from 'path';

// 共享数据基线自愈：任何前序用例删光库根后，本文件用例开始前重建共享组根
test.beforeAll(async ({ request }) => {
  await ensureSharedRoots(request);
});

test.describe('Volumes API', () => {
  test('正常 - 查询卷列表应返回分页结构字段', async ({ request }) => {
    const response = await request.post(`${BASE_URL}/api/volumes`, { data: {} });
    expect(response.ok()).toBeTruthy();
    const data = await response.json();
    expect(data.items).toBeDefined();
    expect(typeof data.total).toBe('number');
    expect(typeof data.page).toBe('number');
    expect(typeof data.per_page).toBe('number');
  });

  test('正常 - 指定分页参数应返回对应页的卷列表', async ({ request }) => {
    const response = await request.post(`${BASE_URL}/api/volumes`, { data: { page: 0, per_page: 5 } });
    expect(response.ok()).toBeTruthy();
    const data = await response.json();
    expect(data.items.length).toBeLessThanOrEqual(5);
    expect(typeof data.total).toBe('number');
    expect(data.page).toBe(0);
    expect(data.per_page).toBe(5);
  });

  test('正常 - 邻居查询应返回单方向邻居 id', async ({ request }) => {
    // 链位自证：按特征表共享顺序，test_comic_1 的后继为 test_comic_2
    await assertSharedChain(request, 'test_comic_1', 'next');
  });

  test('正常 - POST /volumes/:id/neighbors 应该返回相邻卷列表', async ({ request }) => {
    const vol = await resolveSharedVolume(request, 'test_comic_1');

    const res = await request.post(`${BASE_URL}/api/volumes/${vol.row.id}/neighbors`, {
      data: { count: 5, direction: 'around' }
    });
    expect(res.ok()).toBeTruthy();
    const body = await res.json();
    expect(body).toHaveProperty('items');
    expect(body).toHaveProperty('has_prev');
    expect(body).toHaveProperty('has_next');
    // items 中有当前卷
    const ids = body.items.map((i: any) => i.id);
    expect(ids).toContain(vol.row.id);
    expect(body.items.length).toBeLessThanOrEqual(5);
  });

  test('正常 - neighbors 首卷 prev 应 has_prev=false、末卷 next 应 has_next=false', async ({ request }) => {
    // 首 / 末以特征表共享顺序（mtime 降序）为准：库中仅注册共享组根时，首卷与末卷即已物化顺序两端
    const materializedOrder = SHARED_ORDER.filter((t) => volumeByTitle(t)?.materialized);
    expect(materializedOrder.length).toBeGreaterThan(0);
    const first = await resolveSharedVolume(request, materializedOrder[0]!);
    const last = await resolveSharedVolume(request, materializedOrder[materializedOrder.length - 1]!);

    // 首卷（rn=1）：direction=prev → has_prev=false
    const firstRes = await request.post(`${BASE_URL}/api/volumes/${first.row.id}/neighbors`, {
      data: { count: 5, direction: 'prev' },
    });
    expect(firstRes.ok()).toBeTruthy();
    expect((await firstRes.json()).has_prev).toBe(false);

    // 末卷（rn=total）：direction=next → has_next=false
    const lastRes = await request.post(`${BASE_URL}/api/volumes/${last.row.id}/neighbors`, {
      data: { count: 5, direction: 'next' },
    });
    expect(lastRes.ok()).toBeTruthy();
    expect((await lastRes.json()).has_next).toBe(false);
  });

  test('异常 - POST /volumes/:id/neighbors 在不存在的卷上应该返回空列表', async ({ request }) => {
    const res = await request.post(`${BASE_URL}/api/volumes/99999/neighbors`, {
      data: { count: 5, direction: 'around' }
    });
    // 应该返回200但items为空（因为neighbors不会报404）
    expect(res.ok()).toBeTruthy();
    const body = await res.json();
    expect(body.items).toEqual([]);
    expect(body.has_prev).toBe(false);
    expect(body.has_next).toBe(false);
  });

  test('正常 - 搜索词含 SQL 特殊字符应返回正常列表结构', async ({ request }) => {
    // q 参数经单引号转义（非参数化查询），含注入载荷不应报 500
    const res = await request.post(`${BASE_URL}/api/volumes`, {
      data: { q: "' OR 1=1 --" },
    });
    expect(res.ok()).toBeTruthy();
    const body = await res.json();
    expect(Array.isArray(body.items)).toBeTruthy();
    expect(typeof body.total).toBe('number');
    expect(typeof body.page).toBe('number');
    expect(typeof body.per_page).toBe('number');
  });

  test('正常 - 卷搜索词在关键词仅出现于文件路径时应该不命中', async ({ request }) => {
    // 覆盖：docs/卷管理.md「卷清单分页查询」搜索词仅按显示标题包含匹配、不匹配源路径
    const priv = await createPrivateRoot(request, 'priv-api__search-title-only');
    try {
      priv.addFolderVolume('标题关键词卷', { segment: '仅路径关键词段' });
      await priv.sync();

      const pathWordRes = await request.post(`${BASE_URL}/api/volumes`, {
        data: { root: priv.rootId, q: '仅路径关键词段', per_page: 200 },
      });
      expect(pathWordRes.ok()).toBeTruthy();
      const pathWordBody = await pathWordRes.json();
      expect(pathWordBody.total).toBe(0);

      const titleWordRes = await request.post(`${BASE_URL}/api/volumes`, {
        data: { root: priv.rootId, q: '标题关键词卷', per_page: 200 },
      });
      expect(titleWordRes.ok()).toBeTruthy();
      const titleWordBody = await titleWordRes.json();
      expect(titleWordBody.total).toBe(1);
      expect(titleWordBody.items[0].display_title).toBe('标题关键词卷');
    } finally {
      await cleanupPrivateRoot(request, priv);
    }
  });

  test('正常 - 无卷时卷列表应返回空 items 与 total=0', async ({ request }) => {
    // 空库根场景：注册一个不含任何卷的私有根，按 root 过滤查询（不触碰共享组根）
    const priv = await createPrivateRoot(request, 'priv-api__empty-root');
    try {
      const res = await request.post(`${BASE_URL}/api/volumes`, {
        data: { root: priv.rootId, per_page: 50 },
      });
      expect(res.ok()).toBeTruthy();
      const body = await res.json();
      expect(body.items).toEqual([]);
      expect(body.total).toBe(0);
    } finally {
      await cleanupPrivateRoot(request, priv);
    }
  });

  test.afterAll(async ({ request }) => {
    await assertNoStrayRoots(request);
  });
});

test.describe('Volume Page-Index API', () => {
  test('正常 - 首卷的 page-index 应返回 0', async ({ request }) => {
    const listRes = await request.post(`${BASE_URL}/api/volumes`, { data: { per_page: 24 } });
    expect(listRes.ok()).toBeTruthy();
    const list = await listRes.json();
    expect(list.items.length).toBeGreaterThan(0);

    const res = await request.post(`${BASE_URL}/api/volumes/${list.items[0].id}/page-index`, { data: { per_page: 24 } });
    expect(res.ok()).toBeTruthy();
    const { page } = await res.json();
    expect(page).toBe(0);
  });

  test('正常 - 分页第二卷的 page-index 应返回 1', async ({ request }) => {
    const listRes = await request.post(`${BASE_URL}/api/volumes`, { data: { per_page: 1 } });
    expect(listRes.ok()).toBeTruthy();
    const list = await listRes.json();
    if (list.total >= 2 && list.items.length > 0) {
      const secondRes = await request.post(`${BASE_URL}/api/volumes`, { data: { page: 1, per_page: 1 } });
      const secondList = await secondRes.json();
      if (secondList.items.length > 0) {
        const res = await request.post(`${BASE_URL}/api/volumes/${secondList.items[0].id}/page-index`, { data: { per_page: 1 } });
        expect(res.ok()).toBeTruthy();
        const { page } = await res.json();
        expect(page).toBe(1);
      }
    }
  });

  test('异常 - 不存在的卷查询 page-index 应返回 404', async ({ request }) => {
    const res = await request.post(`${BASE_URL}/api/volumes/99999/page-index`, { data: {} });
    expect(res.status()).toBe(404);
  });

  test('正常 - sort=title 时首卷的 page-index 应返回 0', async ({ request }) => {
    const listRes = await request.post(`${BASE_URL}/api/volumes`, { data: { sort: 'title', per_page: 10 } });
    expect(listRes.ok()).toBeTruthy();
    const list = await listRes.json();
    if (list.items.length > 0) {
      const res = await request.post(`${BASE_URL}/api/volumes/${list.items[0].id}/page-index`, { data: { sort: 'title', per_page: 10 } });
      expect(res.ok()).toBeTruthy();
      const { page } = await res.json();
      expect(page).toBe(0);
    }
  });
});

test.describe('Batch Pages API', () => {
  /**
   * 解析批量取页的二进制分帧正文（小端）：u32 页数，随后逐页 u32 页号、u32 字节长度与原始字节。
   * 返回页数组；正文未被恰好消费完即判定分帧不自洽。
   */
  function parsePageBatch(body: Buffer): Array<{ pageIndex: number; bytes: Buffer }> {
    const view = new DataView(body.buffer, body.byteOffset, body.byteLength);
    let offset = 0;
    const pageCount = view.getUint32(offset, true);
    offset += 4;
    const pages: Array<{ pageIndex: number; bytes: Buffer }> = [];
    for (let i = 0; i < pageCount; i++) {
      const pageIndex = view.getUint32(offset, true);
      const length = view.getUint32(offset + 4, true);
      offset += 8;
      pages.push({ pageIndex, bytes: body.subarray(offset, offset + length) });
      offset += length;
    }
    expect(offset, '分帧正文应恰好被完整消费').toBe(body.length);
    return pages;
  }

  /**
   * 正常 - 合法区间的批量取页应该返回升序页号且每页字节与单页接口一致
   * 场景：test_comic_1 以覆盖整卷的闭区间批量取页，逐页与单页接口对照
   * 预期：200；页号为 0..page_count-1 升序；每页字节与单页接口相同
   * 覆盖：docs/卷管理.md「批量取用」的分帧字段、页号升序与页字节读取
   */
  test('正常 - 合法区间的批量取页应该返回升序页号且每页字节与单页接口一致', async ({ request }) => {
    const vol = await resolveSharedVolume(request, 'test_comic_1');
    // 单卷 GET 触发 ensure_indexed，page_count 落库后才能作为区间基准
    const detail = await (await request.get(`${BASE_URL}/api/volumes/${vol.row.id}`)).json();
    const pageCount = detail.page_count as number;
    expect(pageCount).toBeGreaterThan(0);

    const res = await request.post(`${BASE_URL}/api/volumes/${vol.row.id}/pages`, {
      data: { start: 0, end: pageCount - 1 },
    });
    expect(res.status()).toBe(200);
    const pages = parsePageBatch(await res.body());
    expect(pages.map((p) => p.pageIndex)).toEqual(Array.from({ length: pageCount }, (_, i) => i));

    for (let page = 0; page < pageCount; page++) {
      const single = await request.get(`${BASE_URL}/api/volumes/${vol.row.id}/pages/${page}`);
      expect(single.status(), `单页接口应可读第 ${page} 页`).toBe(200);
      expect(
        Buffer.compare(pages[page]!.bytes, await single.body()),
        `第 ${page} 页字节应与单页接口一致`,
      ).toBe(0);
    }
  });

  /**
   * 正常 - 起始页越过卷末的批量取页应该返回空页集
   * 场景：test_comic_1（3 页）以 start=999、end=1000 请求批量取页
   * 预期：200 且分帧页数为 0（区间超出卷末按可用页返回，不报错）
   * 覆盖：docs/卷管理.md「区间超出卷末时按可用页返回」
   */
  test('正常 - 起始页越过卷末的批量取页应该返回空页集', async ({ request }) => {
    const vol = await resolveSharedVolume(request, 'test_comic_1');
    const res = await request.post(`${BASE_URL}/api/volumes/${vol.row.id}/pages`, {
      data: { start: 999, end: 1000 },
    });
    expect(res.status()).toBe(200);
    expect(parsePageBatch(await res.body())).toEqual([]);
  });

  /**
   * 异常 - 起始页大于结束页的批量取页应该返回 400 且正文为统一错误 JSON
   * 场景：test_comic_1 以 start=2、end=1 请求批量取页
   * 预期：400，正文为 `{"error": "..."}` 统一错误结构
   * 覆盖：docs/卷管理.md「起始页不得大于结束页（否则按参数错误拒绝）」
   */
  test('异常 - 起始页大于结束页的批量取页应该返回 400 且正文为统一错误 JSON', async ({ request }) => {
    const vol = await resolveSharedVolume(request, 'test_comic_1');
    const res = await request.post(`${BASE_URL}/api/volumes/${vol.row.id}/pages`, {
      data: { start: 2, end: 1 },
    });
    expect(res.status()).toBe(400);
    const body = await res.json();
    expect(typeof body.error).toBe('string');
    expect(body.error.length).toBeGreaterThan(0);
  });

  /**
   * 异常 - 不存在的卷批量取页应该返回 404
   * 场景：不存在的卷 id 请求批量取页
   * 预期：404（卷行不存在原样透传 NotFound）
   * 覆盖：批量取页的卷不存在错误分层
   */
  test('异常 - 不存在的卷批量取页应该返回 404', async ({ request }) => {
    const res = await request.post(`${BASE_URL}/api/volumes/99999/pages`, {
      data: { start: 0, end: 0 },
    });
    expect(res.status()).toBe(404);
  });

  /**
   * 异常 - 已标记失败的卷批量取页应该返回 500
   * 场景：共享失败卷 zzz_broken_zip 自触发失败落位（首次读页 open 失败即持久标记）后批量取页
   * 预期：500，正文为统一错误 JSON 且提示卷已标记不可用
   * 覆盖：批量取页的失败位入口拦截
   */
  test('异常 - 已标记失败的卷批量取页应该返回 500', async ({ request }) => {
    const vol = await resolveSharedVolume(request, 'zzz_broken_zip');
    // 自触发失败落位（不依赖前序用例）：首次读页 open 失败即持久标记
    await request.get(`${BASE_URL}/api/volumes/${vol.row.id}/pages/0`);

    const res = await request.post(`${BASE_URL}/api/volumes/${vol.row.id}/pages`, {
      data: { start: 0, end: 0 },
    });
    expect(res.status()).toBe(500);
    const body = await res.json();
    expect(body.error).toContain('已标记为不可用');
  });

  test.afterAll(async ({ request }) => {
    await assertNoStrayRoots(request);
  });
});

test.describe('Volume Failure Mark API', () => {
  test.beforeAll(async ({ request }) => {
    // 共享数据基线自愈：本组用例开始前补齐共享组根（含异常组两个失败卷）
    await ensureSharedRoots(request);
  });

  /**
   * 正常 - 损坏 zip 卷首次访问报错 → 持久标记 → 后续入口拦截
   * 场景：zzz_broken_zip.zip（纯文本伪 zip）首次请求页触发 open 失败落位；
   *       列表 API 显示 failed=true；再次请求由入口拦截
   * 预期：第二次请求返回"已标记为不可用"错误而非文件系统错误（证明拦截不再触碰文件）
   * 覆盖：io.open 失败落位、is_failed 拦截、VolumeInfo.failed 暴露
   */
  test('正常 - 损坏卷首次访问报错后应持久标记且后续不再触碰文件', async ({ request }) => {
    const vol = await resolveSharedVolume(request, 'zzz_broken_zip');

    // 首次访问：open 失败 → 落位 OPEN 标记并返回 500
    const first = await request.get(`${BASE_URL}/api/volumes/${vol.row.id}/pages/0`);
    expect(first.status()).toBe(500);

    // 标记已持久化：卷列表 API 中该卷 failed === true
    const list = await (await request.post(`${BASE_URL}/api/volumes`, { data: { per_page: 100 } })).json();
    const marked = list.items.find((v: any) => v.id === vol.row.id);
    expect(marked).toBeDefined();
    expect(marked.failed).toBe(true);

    // 再次请求：入口拦截生效返回标记错误，而非文件系统错误（拦截不触碰文件本身）
    const second = await request.get(`${BASE_URL}/api/volumes/${vol.row.id}/pages/0`);
    expect(second.status()).toBe(500);
    const body = await second.json();
    expect(body.error).toContain('已标记为不可用');
  });

  /**
   * 正常 - 邻居查询不应尝试打开未标记卷
   * 场景：私有损坏卷（合法 zip 内含文本伪 jpg：可打开但解码必失败，**未标记**）核链中位于私有正常卷
   *       之后（私有尾带 mtime 逐卷递减，链位经真实 API 自证）；邻居查询为纯 DB 操作
   *       （全集排序 + 过滤已标记失败卷），不再做打开探测
   * 预期：私有正常卷的 next_id 直接返回未标记的私有损坏卷（未标记卷被返回且不被打开/解码）；
   *       邻居查询后该卷仍保持未标记（failed=false）——真实损坏在请求缩略图时才落位（500 → failed=true）
   * 覆盖：get_neighbor 纯 DB 邻居查询（不打开压缩包、不解码、不落位）
   *
   * 数据姿态：损坏卷为**私有**副本——自证「未标记」前提，不依赖共享卷的全局失败标记状态
   *（字母序下 gallery-display / reader-flow 可能先标记共享 zzz_broken_image，破坏前置）。
   * 私有副本经 `buildBrokenImageZip(priv.name)` 显式传入唯一条目名前缀——内容指纹与共享损坏卷
   * 互异，靠唯一条目名规避指纹去重折叠（`addZipVolume({ bytes })` 绕过默认根名前缀，不依赖它）。
   */
  test('正常 - 邻居查询不应尝试打开未标记卷', async ({ request }) => {
    const priv = await createPrivateRoot(request, 'priv-volumes__neighbor-unmarked');
    try {
      // 私有核链：good（正常 2 页）→ broken（损坏未标记）——mtime 逐卷递减自证链序
      priv.addFolderVolume('good', { pages: 2 });
      priv.addZipVolume('broken', { bytes: buildBrokenImageZip(priv.name) });
      await priv.sync();

      const good = await priv.resolveVolume('good');
      const broken = await priv.resolveVolume('broken');
      await assertNeighborIs(request, good.id, 'next', broken.id, '私有链 good→broken');

      // 前置：私有损坏卷此刻保持 mask=0 未标记（「未标记」前提由私有副本自证）
      let list = await (await request.post(`${BASE_URL}/api/volumes`, { data: { per_page: 100 } })).json();
      let brokenInfo = list.items.find((v: any) => v.id === broken.id);
      expect(brokenInfo, '前置：私有损坏卷应已入库').toBeDefined();
      expect(brokenInfo.failed, '前置：私有损坏卷应为未标记').toBe(false);

      // 邻居查询：紧邻正常卷的 next 直接返回未标记的私有损坏卷（纯 DB，不打开文件）
      const res = await request.post(`${BASE_URL}/api/volumes/${good.id}/next`, { data: {} });
      expect(res.ok()).toBeTruthy();
      const neighbors = await res.json();
      expect(neighbors.id, '未标记卷应作为邻居直接返回').toBe(broken.id);

      // 邻居查询零副作用：私有损坏卷仍为未标记（failed=false，未被探测落位）
      list = await (await request.post(`${BASE_URL}/api/volumes`, { data: { per_page: 100 } })).json();
      brokenInfo = list.items.find((v: any) => v.id === broken.id);
      expect(brokenInfo.failed, '邻居查询不应打开/标记未标记卷').toBe(false);

      // 真实请求缩略图才触发解码失败落位 → 500 → failed=true
      const thumb = await request.get(`${BASE_URL}/api/volumes/${broken.id}/thumbnails/0`);
      expect(thumb.status()).toBe(500);
      list = await (await request.post(`${BASE_URL}/api/volumes`, { data: { per_page: 100 } })).json();
      brokenInfo = list.items.find((v: any) => v.id === broken.id);
      expect(brokenInfo.failed, '真实内容请求后才落位为失败').toBe(true);
    } finally {
      await cleanupPrivateRoot(request, priv);
    }
  });

  /**
   * 异常 - 解码失败卷缩略图请求应返回标记错误而非失败图
   * 场景：zzz_broken_image.zip（真实 zip，内含文本字节伪 jpg）请求缩略图
   * 预期：首次请求解码失败 → 落位 THUMB → 500（而非固定失败图 200）；
   *       二次请求入口拦截返回 500 + "已标记为不可用"；卷被标记 failed=true
   * 覆盖：get_thumbnail 解码失败落位 THUMB、is_failed 入口拦截、VolumeInfo.failed 暴露
   */
  test('异常 - 解码失败卷缩略图请求应返回标记错误而非失败图', async ({ request }) => {
    const vol = await resolveSharedVolume(request, 'zzz_broken_image');

    // 首次请求：解码失败 → 落位 THUMB → 500（不再返回固定失败图）
    const first = await request.get(`${BASE_URL}/api/volumes/${vol.row.id}/thumbnails/0`);
    expect(first.status()).toBe(500);

    // 二次请求：入口拦截返回标记错误
    const second = await request.get(`${BASE_URL}/api/volumes/${vol.row.id}/thumbnails/0`);
    expect(second.status()).toBe(500);
    const body = await second.json();
    expect(body.error).toContain('已标记为不可用');

    // 该卷应已被标记（THUMB 位），列表 failed === true
    const list = await (await request.post(`${BASE_URL}/api/volumes`, { data: { per_page: 100 } })).json();
    const marked = list.items.find((v: any) => v.id === vol.row.id);
    expect(marked).toBeDefined();
    expect(marked.failed).toBe(true);
  });

  /**
   * 异常 - 已标记失败卷的读取入口返回标记错误而非文件错误
   * 场景：zzz_broken_zip 已被标记（本用例自触发落位）：
   *       单卷查询（ensure_indexed 路径）应被拦截返回标记错误；
   *       缩略图请求应返回 500 标记错误（而非失败图/文件打开错误）
   * 覆盖：ensure_indexed 拦截、get_thumbnail 拦截
   */
  test('异常 - 已标记失败卷的页与缩略图请求应返回标记错误而非文件错误', async ({ request }) => {
    const vol = await resolveSharedVolume(request, 'zzz_broken_zip');
    // 自触发落位（不依赖前序用例）：首次读页 open 失败即持久标记
    await request.get(`${BASE_URL}/api/volumes/${vol.row.id}/pages/0`);

    // 单卷查询（ensure_indexed 入口）被拦截
    const getRes = await request.get(`${BASE_URL}/api/volumes/${vol.row.id}`);
    expect(getRes.status()).toBe(500);
    const getBody = await getRes.json();
    expect(getBody.error).toContain('已标记为不可用');

    // 缩略图请求入口拦截返回 500 标记错误（不再返回失败图）——拦截不触碰文件
    const thumbRes = await request.get(`${BASE_URL}/api/volumes/${vol.row.id}/thumbnails/0`);
    expect(thumbRes.status()).toBe(500);
    const thumbBody = await thumbRes.json();
    expect(thumbBody.error).toContain('已标记为不可用');
  });

  /**
   * 正常 - 单邻居请求应跳过不可用卷
   * 场景：触发 zzz_broken_zip / zzz_broken_image 失败落位后，所有正常卷的单邻居请求（prev/next 两方向）
   * 预期：任一正常卷的 prev/next 邻居 id 都不指向 zzz_broken_*（被 failure_mask = 0 过滤跳过；null 无邻居通过）
   * 覆盖：get_neighbor CTE 追加 failure_mask = 0 过滤
   */
  test('正常 - 单邻居请求应跳过不可用卷', async ({ request }) => {
    // 确保两个失败卷已落位标记（不依赖用例执行顺序）
    const zip = await resolveSharedVolume(request, 'zzz_broken_zip');
    const img = await resolveSharedVolume(request, 'zzz_broken_image');
    await request.get(`${BASE_URL}/api/volumes/${zip.row.id}/pages/0`);
    await request.get(`${BASE_URL}/api/volumes/${img.row.id}/thumbnails/0`);

    const list = await (await request.post(`${BASE_URL}/api/volumes`, { data: { per_page: 100 } })).json();
    const brokenIds = new Set([zip.row.id, img.row.id]);
    const goods = list.items.filter((v: any) => !brokenIds.has(v.id));
    expect(goods.length).toBeGreaterThan(0);

    for (const v of goods) {
      const prevRes = await request.post(`${BASE_URL}/api/volumes/${v.id}/prev`, { data: {} });
      expect(prevRes.ok()).toBeTruthy();
      const prevNeighbor = await prevRes.json();
      expect(brokenIds.has(prevNeighbor.id), `卷 ${v.id} 的 prev 不应指向失败卷`).toBe(false);

      const nextRes = await request.post(`${BASE_URL}/api/volumes/${v.id}/next`, { data: {} });
      expect(nextRes.ok()).toBeTruthy();
      const nextNeighbor = await nextRes.json();
      expect(brokenIds.has(nextNeighbor.id), `卷 ${v.id} 的 next 不应指向失败卷`).toBe(false);
    }
  });

  /**
   * 正常 - 不可用卷自身仍可返回邻居
   * 场景：已标记失败卷（failure_mask != 0）作为当前卷请求单邻居（prev 方向）
   * 预期：全集 CTE 中当前卷 rn 查得到（不再因自身失败返回空），跳过其他已标记候选后
   *       prev 返回排序紧邻的未标记正常卷（共享基线顺序中为 sample-one-page）
   * 覆盖：get_neighbor 全集 CTE（当前卷自身失败也查得到）+ 跳过已标记候选
   */
  test('正常 - 不可用卷自身仍可返回邻居', async ({ request }) => {
    const vol = await resolveSharedVolume(request, 'zzz_broken_image');
    // 防御性确保已标记（若未被此前用例触发，这里触发一次）
    await request.get(`${BASE_URL}/api/volumes/${vol.row.id}/thumbnails/0`);

    const res = await request.post(`${BASE_URL}/api/volumes/${vol.row.id}/prev`, { data: {} });
    expect(res.ok()).toBeTruthy();
    const neighbors = await res.json();
    expect(neighbors.id, '失败卷自身的 prev 应返回前一正常卷而非空').not.toBeNull();

    // 与共享基线顺序一致：prev 为 broken_image 之前最后一个未失败卷（sample-one-page）
    const expectedPrev = await resolveSharedVolume(request, 'sample-one-page');
    expect(neighbors.id).toBe(expectedPrev.row.id);
  });
});

test.describe('Volume Identity & Change Events', () => {
  /** 触发一次完整扫描，返回扫描摘要 */
  async function scanOnce(request: APIRequestContext) {
    const res = await request.post(`${BASE_URL}/api/library-roots/scan`, { data: {} });
    expect(res.ok()).toBeTruthy();
    return (await res.json()) as { added: number; updated: number; removed: number };
  }

  /** 以指定模式触发扫描并返回摘要。 */
  async function scanWithMode(request: APIRequestContext, mode: 'complete' | 'quick') {
    const res = await request.post(`${BASE_URL}/api/library-roots/scan`, { data: { mode } });
    expect(res.ok()).toBeTruthy();
    return (await res.json()) as { added: number; updated: number; removed: number };
  }

  test.afterAll(async ({ request }) => {
    await cleanupAllPrivateRoots(request);
    await assertNoStrayRoots(request);
  });

  /**
   * 正常 - 移动文件后重扫应该按指纹匹配保留卷 id 与缩略图目录
   * 场景：私有根内单卷扫描并生成缩略图后，文件移动 + 改名
   * 预期：updated=1、added=0、removed=0（移动按指纹匹配更新卷记录计入 updated——指纹为内部字段不进 API）；
   *       卷 id 与缩略图目录延续（阅读进度锚定 id 不变）
   */
  test('正常 - 移动文件后重扫应该按指纹匹配保留卷 id 与缩略图目录', async ({ request }) => {
    const priv = await createPrivateRoot(request, 'priv-api__vi-move');
    try {
      const vPath = priv.addZipVolume('v');
      const first = await scanOnce(request);
      expect(first.added).toBe(1);
      expect(first.updated).toBe(0);

      const before = (await listVolumesByRoot(request, priv.rootId)).items[0]!;
      expect(before).toBeDefined();
      // 生成缩略图，落盘 <data-dir>/thumbnails/<id>/0.jpg
      const thumbRes = await request.get(`${BASE_URL}/api/volumes/${before.id}/thumbnails/0`);
      expect(thumbRes.ok()).toBeTruthy();
      const thumbFile = join(DATA_DIR, 'thumbnails', String(before.id), '0.jpg');
      expect(fs.existsSync(thumbFile)).toBe(true);

      // 移动 + 改名
      fs.mkdirSync(join(priv.dir, 'renamed'));
      fs.renameSync(vPath, join(priv.dir, 'renamed', 'renamed.zip'));

      const second = await scanOnce(request);
      expect(second.updated).toBe(1);
      expect(second.added).toBe(0);
      expect(second.removed).toBe(0);

      const after = await listVolumesByRoot(request, priv.rootId);
      expect(after.total).toBe(1);
      const vol = after.items[0]!;
      expect(vol.id, '指纹匹配接续原卷 id').toBe(before.id);
      expect(vol.source_path).toBe(join(priv.dir, 'renamed', 'renamed.zip'));
      // 内容未变：缩略图目录保留且仍可命中
      expect(fs.existsSync(thumbFile)).toBe(true);
      const thumbRes2 = await request.get(`${BASE_URL}/api/volumes/${vol.id}/thumbnails/0`);
      expect(thumbRes2.ok()).toBeTruthy();
    } finally {
      await cleanupPrivateRoot(request, priv);
    }
  });

  /**
   * 正常 - 卷在句柄缓存有效期内被改名后重扫应该仍能读取未缓存页
   * 场景：私有根内 2 页 folder 卷读一次首页（句柄与首页进入缓存），随后同根内改名目录，
   *       完整扫描按指纹匹配更新卷记录（id 延续、产 VolumeRenamed），句柄 TTL 窗口内立即读未缓存的第 2 页
   * 预期：读取成功 200（缓存句柄已按新路径失效重建），卷未被置失败标记
   * 覆盖：VolumeRenamed 联动失效 io 句柄缓存（缓存句柄持有旧路径）
   */
  test('正常 - 卷在句柄缓存有效期内被改名后重扫应该仍能读取未缓存页', async ({ request }) => {
    const priv = await createPrivateRoot(request, 'priv-api__vi-handle-rename');
    try {
      const volDir = priv.addFolderVolume('v', { pages: 2 });
      await priv.sync();
      const before = await priv.resolveVolume('v');

      // 读首页：卷句柄进入缓存（首页同时进入页缓存，第 2 页未缓存）
      const first = await request.get(`${BASE_URL}/api/volumes/${before.id}/pages/0`);
      expect(first.ok()).toBeTruthy();

      // 同根内改名目录：卷自身名字部分变化 → VolumeRenamed 事件，id 延续
      fs.renameSync(volDir, join(priv.dir, 'renamed'));

      const scan = await scanOnce(request);
      expect(scan.updated).toBe(1);
      expect(scan.added).toBe(0);
      expect(scan.removed).toBe(0);

      const after = await priv.resolveVolume('renamed');
      expect(after.id, '改名指纹匹配接续原卷 id').toBe(before.id);

      // 立即读未缓存的第 2 页：句柄缓存已失效并按新路径重建，读取成功
      const second = await request.get(`${BASE_URL}/api/volumes/${after.id}/pages/1`);
      expect(second.status(), '改名后句柄窗口内应能读取未缓存页').toBe(200);

      // 未被置失败标记
      const list = await listVolumesByRoot(request, priv.rootId);
      const row = list.items.find((v: any) => v.id === after.id);
      expect(row, '更新卷记录后卷仍在本根').toBeDefined();
      expect(row!.failed, '更新卷记录后卷不应被置失败标记').toBe(false);
    } finally {
      await cleanupPrivateRoot(request, priv);
    }
  });

  /**
   * 异常 - 卷句柄缓存失效 在卷移动重扫下应该只失效被移动卷的句柄
   * 场景：私有根内两卷各读一次首页（两卷句柄进入缓存），仅移动其中一卷到子目录后完整扫描
   * 预期：句柄数恰减 1——只失效被移动卷的句柄，未动卷的句柄保留（定向失效，不是清空全部缓存）
   * 覆盖：句柄失效按卷定向（非无脑清空整个句柄缓存）
   */
  test('异常 - 卷句柄缓存失效 在卷移动重扫下应该只失效被移动卷的句柄', async ({ request }) => {
    const priv = await createPrivateRoot(request, 'priv-api__vi-handle-selective');
    try {
      const movedDir = priv.addFolderVolume('moved', { pages: 2 });
      priv.addFolderVolume('kept', { pages: 2 });
      await priv.sync();
      const moved = await priv.resolveVolume('moved');
      const kept = await priv.resolveVolume('kept');

      // 两卷各读首页：两卷句柄进入缓存（读页经打开层打开卷，句柄入缓存）
      expect((await request.get(`${BASE_URL}/api/volumes/${moved.id}/pages/0`)).ok()).toBeTruthy();
      expect((await request.get(`${BASE_URL}/api/volumes/${kept.id}/pages/0`)).ok()).toBeTruthy();
      // 移动前记录句柄数：io 句柄缓存为全局计数（可能含其他用例残留句柄），故按增量精确判定
      const before = (await (await request.get(`${BASE_URL}/api/monitoring/io-cache`)).json())
        .open_handles as number;
      expect(before, '前置：两卷句柄应已进入缓存').toBeGreaterThanOrEqual(2);

      // 仅移动 moved 到子目录（目录部分变化 → VolumeMoved 事件），kept 不动
      const sub = join(priv.dir, 'sub');
      fs.mkdirSync(sub);
      fs.renameSync(movedDir, join(sub, 'moved'));
      const scan = await scanOnce(request);
      expect(scan.updated).toBe(1);

      // 精确判定定向失效：只失效被移动卷的句柄 → 句柄数恰减 1（无脑清空全部会归零）
      const after = (await (await request.get(`${BASE_URL}/api/monitoring/io-cache`)).json())
        .open_handles as number;
      expect(after, '应只失效被移动卷的句柄（句柄数恰减 1，非清空全部缓存）').toBe(before - 1);
    } finally {
      await cleanupPrivateRoot(request, priv);
    }
  });

  /**
   * 正常 - 同内容副本扫描后应该按指纹去重不入库
   * 场景：同内容 zip 置于两个路径（路径字节序 a-master.zip < z-copy.zip）后扫描
   * 预期：added=1、updated=0，仅路径字节序在前者入库（去重条目不进任何计数）；再扫计数稳定
   */
  test('正常 - 同内容副本扫描后应该按指纹去重不入库', async ({ request }) => {
    const priv = await createPrivateRoot(request, 'priv-api__vi-dedup');
    try {
      const master = priv.addZipVolume('a-master');
      const copy = join(priv.dir, 'z-copy.zip');
      fs.copyFileSync(master, copy);
      stampPrivateTail(copy);

      const result = await scanOnce(request);
      expect(result.added).toBe(1);
      expect(result.updated).toBe(0);
      expect(result.removed).toBe(0);

      const list = await listVolumesByRoot(request, priv.rootId);
      expect(list.total).toBe(1);
      expect(list.items[0]!.source_path).toBe(master);

      // 副本仍在磁盘上：重复扫描持续去重，不重复入库
      const again = await scanOnce(request);
      expect(again.added).toBe(0);
      expect(again.updated).toBe(0);
      expect((await listVolumesByRoot(request, priv.rootId)).total).toBe(1);
    } finally {
      await cleanupPrivateRoot(request, priv);
    }
  });

  /**
   * 正常 - 绑定路径消失且有剩余副本时应该自动按指纹匹配接续原卷 id
   * 场景：两份同内容 zip 扫描（字节序在前者持有绑定），随后删除绑定路径
   * 预期：updated=1、removed=0，存量卷原地改绑到剩余副本路径，id 不变
   */
  test('正常 - 绑定路径消失且有剩余副本时应该自动按指纹匹配接续原卷 id', async ({ request }) => {
    const priv = await createPrivateRoot(request, 'priv-api__vi-takeover');
    try {
      const master = priv.addZipVolume('a-master');
      const copy = join(priv.dir, 'z-copy.zip');
      fs.copyFileSync(master, copy);
      stampPrivateTail(copy);
      await scanOnce(request);

      const bound = (await listVolumesByRoot(request, priv.rootId)).items[0]!;
      expect(bound.source_path, '先入库者持有绑定').toBe(master);

      fs.rmSync(master, { force: true });
      const result = await scanOnce(request);
      expect(result.updated).toBe(1);
      expect(result.removed).toBe(0);
      expect(result.added).toBe(0);

      const after = await listVolumesByRoot(request, priv.rootId);
      expect(after.total).toBe(1);
      expect(after.items[0]!.id, '副本按指纹匹配接续：id 延续').toBe(bound.id);
      expect(after.items[0]!.source_path).toBe(copy);
    } finally {
      await cleanupPrivateRoot(request, priv);
    }
  });

  /**
   * 正常 - 内容变更重扫后应该刷新索引与指纹
   * 场景：私有根内单卷索引并生成缩略图后，同路径以不同内容的 zip 覆盖（签名变化 → 内容变更）
   * 预期：updated=1 且 id 不变（非删除重建）；索引状态随探测结果即时就绪（新内容的页数写入）、
   *       缩略图清理；指纹已更新——新增同内容副本被判去重而非新卷入库
   */
  test('正常 - 内容变更重扫后应该刷新索引与指纹', async ({ request }) => {
    const priv = await createPrivateRoot(request, 'priv-api__vi-changed');
    try {
      const volPath = priv.addZipVolume('v');
      await scanOnce(request);

      // 访问触发索引 + 生成缩略图
      const before = (await listVolumesByRoot(request, priv.rootId)).items[0]!;
      const detail = await (await request.get(`${BASE_URL}/api/volumes/${before.id}`)).json();
      expect(detail.indexed).toBe(true);
      expect(detail.page_count).toBeGreaterThan(0);
      const thumbRes = await request.get(`${BASE_URL}/api/volumes/${before.id}/thumbnails/0`);
      expect(thumbRes.ok()).toBeTruthy();
      const thumbDir = join(DATA_DIR, 'thumbnails', String(before.id));
      expect(fs.existsSync(thumbDir)).toBe(true);

      // 同路径覆盖为不同内容：先造一份异内容 zip（条目名不同 → 指纹不同）再拷回原位
      const other = priv.addZipVolume('v2');
      fs.copyFileSync(other, volPath);
      fs.rmSync(other, { force: true });
      stampPrivateTail(volPath);

      const result = await scanOnce(request);
      expect(result.updated).toBe(1);
      expect(result.removed).toBe(0);

      const after = (await listVolumesByRoot(request, priv.rootId)).items[0]!;
      expect(after.id, '内容变更不是删除重建，id 延续').toBe(before.id);
      expect(after.indexed, '顺带写索引：新内容即索引就绪').toBe(true);
      expect(after.page_count, '新内容的页数即时就绪').toBeGreaterThan(0);
      expect(fs.existsSync(thumbDir), '缩略图已清理').toBe(false);

      // 指纹更新的行为观测：新内容副本与新内容指纹一致 → 去重；若指纹未更新会误判为新卷
      const copy = join(priv.dir, 'copy.zip');
      fs.copyFileSync(volPath, copy);
      stampPrivateTail(copy);
      const third = await scanOnce(request);
      expect(third.updated).toBe(0);
      expect(third.added).toBe(0);
    } finally {
      await cleanupPrivateRoot(request, priv);
    }
  });

  /**
   * 异常 - 删除卷后应该无残留 volume_label_mapping
   * 场景：私有根下嵌套目录卷扫描产生 path 标签关联，删除文件后重扫
   * 预期：removed=1；该卷的 mapping 行清零（node:sqlite 直读 DB），
   *       其 path 标签下不再有可过滤到的卷
   */
  test('异常 - 删除卷后应该无残留 volume_label_mapping', async ({ request }) => {
    const priv = await createPrivateRoot(request, 'priv-api__vi-orphan');
    try {
      const vPath = priv.addZipVolume('v');
      const seriesDir = join(priv.dir, '系列A');
      fs.mkdirSync(seriesDir, { recursive: true });
      fs.renameSync(vPath, join(seriesDir, 'v.zip'));

      const first = await scanOnce(request);
      expect(first.added).toBe(1);

      const vol = (await listVolumesByRoot(request, priv.rootId)).items[0]!;
      const detail = await (await request.get(`${BASE_URL}/api/volumes/${vol.id}`)).json();
      expect(detail.labels.map((l: { name: string }) => l.name)).toContain('系列A');
      const labels = (await (await request.get(`${BASE_URL}/api/labels`)).json()) as Array<{ id: number; name: string }>;
      const pathLabel = labels.find((l) => l.name === '系列A');
      expect(pathLabel).toBeDefined();

      fs.rmSync(seriesDir, { recursive: true, force: true });
      const del = await scanOnce(request);
      expect(del.removed).toBe(1);

      // 行级断言：volume_label_mapping 不残留指向已删卷的行
      const mappingRows = countVolumeLabelMappings(join(DATA_DIR, 'db', 'jiance.db'), vol.id);
      if (mappingRows !== null) {
        expect(mappingRows, '已删卷的标签关联应全部清理').toBe(0);
      }
      // 行为断言：该 path 标签下已无任何卷
      const filtered = await request.post(`${BASE_URL}/api/volumes`, { data: { label: [pathLabel!.id], per_page: 10 } });
      expect(filtered.ok()).toBeTruthy();
      expect(((await filtered.json()) as { total: number }).total).toBe(0);
    } finally {
      await cleanupPrivateRoot(request, priv);
    }
  });

  /**
   * 异常 - 损坏压缩包入库时应该按新卷处理且不阻塞扫描
   * 场景：私有根内伪 zip（纯文本、无 PK magic，指纹计算必然失败）入库扫描
   * 预期：扫描正常返回，added=1（空指纹按真新增处理）；访问报错不影响重复扫描
   */
  test('异常 - 损坏压缩包入库时应该按新卷处理且不阻塞扫描', async ({ request }) => {
    const priv = await createPrivateRoot(request, 'priv-api__vi-corrupt');
    try {
      const brokenPath = join(priv.dir, 'broken.zip');
      fs.writeFileSync(brokenPath, 'this is not a zip archive at all');
      stampPrivateTail(brokenPath);

      const first = await scanOnce(request);
      expect(first.added).toBe(1);
      expect(first.updated).toBe(0);

      const list = await listVolumesByRoot(request, priv.rootId);
      expect(list.total).toBe(1);
      // 真实访问才暴露损坏（open 失败 500），扫描链路不受影响
      const pages = await request.get(`${BASE_URL}/api/volumes/${list.items[0]!.id}/pages/0`);
      expect(pages.status()).toBe(500);

      // 重复扫描幂等：签名未变不重复入库、不误报内容变更
      const second = await scanOnce(request);
      expect(second.added).toBe(0);
      expect(second.updated).toBe(0);
      expect((await listVolumesByRoot(request, priv.rootId)).total).toBe(1);
    } finally {
      await cleanupPrivateRoot(request, priv);
    }
  });

  /**
   * 正常 - 扫描摘要在快速扫描移动文件时应该表现为删除加新增且修改为零
   * 场景：私有根内单卷完整扫描后移动 + 改名，再以快速模式重扫
   * 预期：quick 的 updated 为 0，removed=1、added=1（移动 = 删除 + 新增），
   *       卷以新路径重新入库；完整模式同一场景 updated=1（对照，见上一条用例）
   * 覆盖：扫描模式参数 `mode=quick` 的路径 diff 语义（不做指纹兜底）
   */
  test('正常 - 扫描摘要在快速扫描移动文件时应该表现为删除加新增且修改为零', async ({ request }) => {
    const priv = await createPrivateRoot(request, 'priv-api__vi-quick-move');
    try {
      const vPath = priv.addZipVolume('v');
      await scanOnce(request);

      fs.mkdirSync(join(priv.dir, 'renamed'));
      fs.renameSync(vPath, join(priv.dir, 'renamed', 'renamed.zip'));

      const quick = await scanWithMode(request, 'quick');
      expect(quick.updated).toBe(0);
      expect(quick.removed).toBe(1);
      expect(quick.added).toBe(1);

      const list = await listVolumesByRoot(request, priv.rootId);
      expect(list.total).toBe(1);
      expect(list.items[0]!.source_path).toBe(join(priv.dir, 'renamed', 'renamed.zip'));

      // 默认（完整）模式兼容：请求不带 mode 时与显式 complete 一致
      const complete = await scanWithMode(request, 'complete');
      expect(complete.updated).toBe(0);
      expect(complete.added).toBe(0);
      expect(complete.removed).toBe(0);
    } finally {
      await cleanupPrivateRoot(request, priv);
    }
  });

  /**
   * 异常 - 扫描 API 非法模式取值应返回 400
   * 场景：POST scan 携带未知 mode
   * 预期：400（拒绝非法参数），不产生任何扫描副作用
   * 覆盖：扫描模式参数校验
   */
  test('异常 - 扫描 API 非法模式取值应返回 400', async ({ request }) => {
    const res = await request.post(`${BASE_URL}/api/library-roots/scan`, { data: { mode: 'turbo' } });
    expect(res.status()).toBe(400);
  });
});

// ---------------------------------------------------------------------------
// 卷服务行为：缩略图参数与缓存优先、打开层补齐、页元数据与读失败落位
// ---------------------------------------------------------------------------

/** 读取 JPEG 尺寸（扫描 SOF 段）：缩略图产物宽高断言用。 */
function jpegSize(bytes: Buffer): { width: number; height: number } {
  let offset = 2; // 跳过 SOI
  while (offset + 9 < bytes.length) {
    if (bytes[offset] !== 0xff) {
      offset += 1;
      continue;
    }
    const marker = bytes[offset + 1]!;
    if (marker === 0xff) {
      // 段边界填充字节
      offset += 1;
      continue;
    }
    const isSof =
      marker >= 0xc0 && marker <= 0xcf && marker !== 0xc4 && marker !== 0xc8 && marker !== 0xcc;
    if (isSof) {
      return { width: bytes.readUInt16BE(offset + 7), height: bytes.readUInt16BE(offset + 5) };
    }
    offset += 2 + bytes.readUInt16BE(offset + 2);
  }
  throw new Error('JPEG 中未找到 SOF 段');
}

/** 读取 PNG 尺寸（IHDR 段）：作为缩略图期望尺寸的推导输入。 */
function pngSize(bytes: Buffer): { width: number; height: number } {
  if (bytes.length < 24 || bytes.readUInt32BE(0) !== 0x89504e47) {
    throw new Error('不是 PNG 字节');
  }
  return { width: bytes.readUInt32BE(16), height: bytes.readUInt32BE(20) };
}

/** 后端缩略图缩放口径：长边落在 `max_edge` 或 `max_edge - 1`（等比缩放取整），短边按源比例。 */
function expectThumbProportionalTo(
  dims: { width: number; height: number },
  source: { width: number; height: number },
  maxEdge: number,
): void {
  const longSide = Math.max(dims.width, dims.height);
  expect([maxEdge - 1, maxEdge], `缩略图长边应等于 max_edge（或取整少 1），got ${longSide}`).toContain(
    longSide,
  );
  expect(dims.width / dims.height, '缩略图应保持源图宽高比').toBeCloseTo(
    source.width / source.height,
    1,
  );
}

/** 卷缩略图目录（`<data-dir>/thumbnails/<id>/`）。 */
function thumbDirOf(volumeId: number): string {
  return join(DATA_DIR, 'thumbnails', String(volumeId));
}

/** 单页缩略图文件（`<data-dir>/thumbnails/<id>/<num>.jpg`，num 0-based）。 */
function thumbFileOf(volumeId: number, num = 0): string {
  return join(thumbDirOf(volumeId), `${num}.jpg`);
}

/** 读取全部设置值（用例结束后恢复用）。 */
async function readSettings(request: APIRequestContext): Promise<Record<string, string>> {
  return (await (await request.get(`${BASE_URL}/api/settings`)).json()) as Record<string, string>;
}

/** PATCH 设置并断言写入成功。 */
async function patchSettings(
  request: APIRequestContext,
  data: Record<string, string>,
): Promise<void> {
  const res = await request.patch(`${BASE_URL}/api/settings`, { data });
  expect(res.ok(), `设置写入失败：${JSON.stringify(data)}`).toBeTruthy();
}

/** 页缓存条目数（全局计数，按增量断言）。 */
async function pageCacheEntries(request: APIRequestContext): Promise<number> {
  const stats = (await (await request.get(`${BASE_URL}/api/monitoring/page-cache`)).json()) as {
    entries: number;
  };
  return stats.entries;
}

/** io 句柄缓存当前打开句柄数。 */
async function ioCacheHandles(request: APIRequestContext): Promise<number> {
  const stats = (await (await request.get(`${BASE_URL}/api/monitoring/io-cache`)).json()) as {
    open_handles: number;
  };
  return stats.open_handles;
}

/** 读取私有根内指定卷的落库行（含 API 不暴露的 failure_mask / 指纹等字段）。 */
function dbVolumeRowOf(rootId: number, volumeId: number): VolumeDbRow {
  const rows = readVolumeRowsByRoot(join(DATA_DIR, 'db', 'jiance.db'), rootId);
  expect(rows, '应能直读卷落库行').not.toBeNull();
  const row = rows!.find((r) => r.id === volumeId);
  expect(row, `卷 ${volumeId} 应存在于落库行`).toBeDefined();
  return row!;
}

/** 触发卷失败落位入口：请求首页缩略图（打开失败落 Open 位、解码失败落 Thumb 位）。 */
async function triggerFailure(request: APIRequestContext, volumeId: number): Promise<void> {
  const res = await request.get(`${BASE_URL}/api/volumes/${volumeId}/thumbnails/0`);
  expect(res.status(), '失败入口首次请求应返回 500').toBe(500);
}

/** 失败卷总数（卷清单查询 failed 过滤）。 */
async function failedVolumeTotal(request: APIRequestContext): Promise<number> {
  const res = await request.post(`${BASE_URL}/api/volumes`, {
    data: { failed: true, page: 0, per_page: 200 },
  });
  expect(res.ok()).toBeTruthy();
  return ((await res.json()) as { total: number }).total;
}

/** 等待文件落盘（批量缩略图任务异步执行）。 */
async function waitForFile(path: string, timeoutMs = 60_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!fs.existsSync(path)) {
    if (Date.now() > deadline) throw new Error(`等待文件落盘超时：${path}`);
    await new Promise((resolve) => setTimeout(resolve, 200));
  }
}

/** 启动批量缩略图任务；上一批仍在执行（409）时等待重试。返回 202 响应体。 */
async function startThumbnailBatch(request: APIRequestContext): Promise<{ message: string }> {
  const deadline = Date.now() + 60_000;
  for (;;) {
    const res = await request.post(`${BASE_URL}/api/volumes/thumbnails/generate`);
    if (res.status() === 202) return (await res.json()) as { message: string };
    if (res.status() !== 409 || Date.now() > deadline) {
      throw new Error(`批量缩略图任务启动失败：HTTP ${res.status()}`);
    }
    await new Promise((resolve) => setTimeout(resolve, 200));
  }
}

test.describe('Volume Thumbnail Cache & Params', () => {
  test.afterAll(async ({ request }) => {
    await cleanupAllPrivateRoots(request);
    await assertNoStrayRoots(request);
  });

  /**
   * 正常 - 请求动画 WebP 页缩略图应该成功且不把卷标记为失败
   * 场景：共享动图卷 zzz_anim_test 第 2 页为动画 WebP（1×1、2 帧红/蓝）；清该页缓存缩略图后请求该页缩略图
   * 预期：200、content-type 为 image/jpeg、正文非空；随后单卷 GET 200 且卷列表中该卷 failed=false
   * 覆盖：动画 WebP 首帧缩略图生成与失败落位语义（docs/卷管理.md 失败分层 / 缩略图）
   */
  test('正常 - 请求动画 WebP 页缩略图应该成功且不把卷标记为失败', async ({ request }) => {
    const vol = await resolveSharedVolume(request, 'zzz_anim_test');
    const id = vol.row.id;
    fs.rmSync(thumbFileOf(id, 1), { force: true });

    const thumb = await request.get(`${BASE_URL}/api/volumes/${id}/thumbnails/1`);
    expect(thumb.status(), '动画 WebP 页缩略图应解码成功').toBe(200);
    expect(thumb.headers()['content-type']).toBe('image/jpeg');
    expect((await thumb.body()).length, '缩略图正文应非空').toBeGreaterThan(0);

    const detail = await request.get(`${BASE_URL}/api/volumes/${id}`);
    expect(detail.status(), '缩略图生成后卷应仍可打开').toBe(200);
    const list = await request.post(`${BASE_URL}/api/volumes`, { data: { per_page: 200 } });
    expect(list.ok()).toBeTruthy();
    const row = ((await list.json()).items as Array<{ id: number; failed: boolean }>).find(
      (v) => v.id === id,
    );
    expect(row, '列表应包含 zzz_anim_test').toBeDefined();
    expect(row!.failed, '动画 WebP 缩略图成功不应把卷标记为失败').toBe(false);
  });

  /**
   * 正常 - 失败卷缩略图 在磁盘已有旧缩略图时应该返回旧图
   * 场景：私有根内 2 页 folder 卷先为第 0 页生成缩略图（卷此时正常），随后原地写坏第 2 页并请求
   *       第 2 页缩略图（解码失败 → 卷落位失败、该页无缓存）
   * 预期：卷被标记失败；第 2 页（无缓存）请求返回 500 标记错误；第 0 页（有旧缓存）仍返回 200
   *       且字节与落位前的旧图完全一致——缓存优先于失败拦截
   * 覆盖：缩略图磁盘缓存命中先于打开层失败拦截
   */
  test('正常 - 失败卷缩略图 在磁盘已有旧缩略图时应该返回旧图', async ({ request }) => {
    const priv = await createPrivateRoot(request, 'priv-volumes__thumb-cache-first');
    try {
      const volDir = priv.addFolderVolume('v', { pages: 2 });
      expect(await priv.sync()).toBe(1);
      const vol = await priv.resolveVolume('v');

      const cached = await request.get(`${BASE_URL}/api/volumes/${vol.id}/thumbnails/0`);
      expect(cached.status()).toBe(200);
      const cachedBytes = await cached.body();
      expect(fs.existsSync(thumbFileOf(vol.id))).toBe(true);

      // 原地写坏第 2 页（页 1）：请求该页缩略图解码失败 → 卷落位失败、该页无缓存
      const pageFiles = fs.readdirSync(volDir).filter((name) => name.endsWith('.png')).sort();
      expect(pageFiles.length, '前置：卷应有 2 页').toBe(2);
      fs.writeFileSync(join(volDir, pageFiles[1]!), 'not a real image');

      const firstFailure = await request.get(`${BASE_URL}/api/volumes/${vol.id}/thumbnails/1`);
      expect(firstFailure.status(), '坏页缩略图解码失败应 500').toBe(500);
      const list = await listVolumesByRoot(request, priv.rootId);
      expect(list.items.find((v) => v.id === vol.id)!.failed, '坏页请求后卷应被标记失败').toBe(true);

      // 无缓存页：走失败拦截，返回标记错误而非失败图
      const noCache = await request.get(`${BASE_URL}/api/volumes/${vol.id}/thumbnails/1`);
      expect(noCache.status()).toBe(500);
      expect((await noCache.json()).error).toContain('已标记为不可用');

      // 有旧缓存页：缓存优先，不因卷已标记而拦截
      const cachedAgain = await request.get(`${BASE_URL}/api/volumes/${vol.id}/thumbnails/0`);
      expect(cachedAgain.status(), '已有缓存缩略图应直接返回').toBe(200);
      expect(Buffer.compare(await cachedAgain.body(), cachedBytes), '应返回旧图字节').toBe(0);
    } finally {
      await cleanupPrivateRoot(request, priv);
    }
  });

  /**
   * 正常 - 单张按需缩略图 应该每次按当前设置参数生成
   * 场景：私有根内单页卷，volume.thumbnail_max_edge 先后设为 64 / 128，每次删除该卷缩略图后请求单张缩略图
   * 预期：两次产物都保持源图宽高比、长边分别贴合 64 / 128；新参数下的产物明显更大
   * 覆盖：单张按需路径每次读取当前缩略图参数
   */
  test('正常 - 单张按需缩略图 应该每次按当前设置参数生成', async ({ request }) => {
    const original = await readSettings(request);
    const priv = await createPrivateRoot(request, 'priv-volumes__thumb-param-single');
    try {
      priv.addFolderVolume('v');
      expect(await priv.sync()).toBe(1);
      const vol = await priv.resolveVolume('v');
      const source = pngSize(
        await (await request.get(`${BASE_URL}/api/volumes/${vol.id}/pages/0`)).body(),
      );

      await patchSettings(request, { 'volume.thumbnail_max_edge': '64' });
      fs.rmSync(thumbDirOf(vol.id), { recursive: true, force: true });
      const small = await request.get(`${BASE_URL}/api/volumes/${vol.id}/thumbnails/0`);
      expect(small.status()).toBe(200);
      const smallSize = jpegSize(await small.body());
      expectThumbProportionalTo(smallSize, source, 64);

      await patchSettings(request, { 'volume.thumbnail_max_edge': '128' });
      fs.rmSync(thumbDirOf(vol.id), { recursive: true, force: true });
      const large = await request.get(`${BASE_URL}/api/volumes/${vol.id}/thumbnails/0`);
      expect(large.status()).toBe(200);
      const largeSize = jpegSize(await large.body());
      expectThumbProportionalTo(largeSize, source, 128);

      expect(largeSize.width, '新参数下的产物应更大').toBeGreaterThan(smallSize.width);
      expect(largeSize.height).toBeGreaterThan(smallSize.height);
    } finally {
      await patchSettings(request, {
        'volume.thumbnail_max_edge': original['volume.thumbnail_max_edge']!,
        'volume.thumbnail_jpeg_quality': original['volume.thumbnail_jpeg_quality']!,
      });
      await cleanupPrivateRoot(request, priv);
    }
  });

  /**
   * 正常 - 批量缩略图任务 应该整批沿用任务开始时的参数快照且下一批用新值
   * 场景：先用单张按需路径分别取 max_edge=64 / 128 的产物尺寸作参照；随后 max_edge=64 时启动批量
   *       任务、受理后立刻热更新为 128；第一批完成后清空缩略图再启动第二批
   * 预期：第一批两卷产物尺寸等于 64 的参照（批内不随热更新变化）；第二批等于 128 的参照
   *       （新值在下一批生效）
   * 覆盖：批量任务在任务开始时取一次参数快照、整批复用
   */
  test('正常 - 批量缩略图任务 应该整批沿用任务开始时的参数快照且下一批用新值', async ({ request }) => {
    const original = await readSettings(request);
    const priv = await createPrivateRoot(request, 'priv-volumes__thumb-param-batch');
    try {
      priv.addFolderVolume('a');
      priv.addFolderVolume('b');
      expect(await priv.sync()).toBe(2);
      const a = await priv.resolveVolume('a');
      const b = await priv.resolveVolume('b');

      // 参照：同一卷经单张按需路径在各参数下的产物尺寸
      const singleSize = async (maxEdge: string) => {
        await patchSettings(request, { 'volume.thumbnail_max_edge': maxEdge });
        fs.rmSync(thumbDirOf(a.id), { recursive: true, force: true });
        const res = await request.get(`${BASE_URL}/api/volumes/${a.id}/thumbnails/0`);
        expect(res.status()).toBe(200);
        return jpegSize(await res.body());
      };
      const reference64 = await singleSize('64');
      const reference128 = await singleSize('128');
      expect(reference128.width, '参照尺寸应随参数变化').toBeGreaterThan(reference64.width);

      // 第一批：任务受理（快照已在受理时取好）后立刻热更新参数
      await patchSettings(request, { 'volume.thumbnail_max_edge': '64' });
      for (const vol of [a, b]) {
        fs.rmSync(thumbDirOf(vol.id), { recursive: true, force: true });
      }
      await startThumbnailBatch(request);
      await patchSettings(request, { 'volume.thumbnail_max_edge': '128' });
      await waitForFile(thumbFileOf(a.id));
      await waitForFile(thumbFileOf(b.id));
      expect(jpegSize(fs.readFileSync(thumbFileOf(a.id))), '本批用任务开始时的参数').toEqual(
        reference64,
      );
      expect(jpegSize(fs.readFileSync(thumbFileOf(b.id))), '本批另一卷同样用开始时的参数').toEqual(
        reference64,
      );

      // 第二批：重新起任务，读取更新后的参数
      fs.rmSync(thumbDirOf(a.id), { recursive: true, force: true });
      await startThumbnailBatch(request);
      await waitForFile(thumbFileOf(a.id));
      expect(jpegSize(fs.readFileSync(thumbFileOf(a.id))), '下一批用更新后的参数').toEqual(
        reference128,
      );
    } finally {
      await patchSettings(request, {
        'volume.thumbnail_max_edge': original['volume.thumbnail_max_edge']!,
        'volume.thumbnail_jpeg_quality': original['volume.thumbnail_jpeg_quality']!,
      });
      await cleanupPrivateRoot(request, priv);
    }
  });
});

// ---------------------------------------------------------------------------
// 卷服务行为：批量缩略图任务（任务系统承载）
// ---------------------------------------------------------------------------

interface ThumbnailTaskJson {
  task_id: string;
  task_type: string;
  display_name: string;
  status: string;
  progress: number;
  failure_reason: string | null;
  tags: Record<string, string>;
  details?: unknown;
}

/** 查询任务列表（`/api/tasks/query`）。 */
async function queryThumbnailTasks(
  request: APIRequestContext,
  query: Record<string, unknown>,
): Promise<ThumbnailTaskJson[]> {
  const res = await request.post(`${BASE_URL}/api/tasks/query`, { data: query });
  expect(res.ok(), '任务列表查询应成功').toBeTruthy();
  return (await res.json()) as ThumbnailTaskJson[];
}

/** 查询全部 `thumbnail_generation` 任务。 */
function listThumbnailTasks(request: APIRequestContext): Promise<ThumbnailTaskJson[]> {
  return queryThumbnailTasks(request, { task_type: 'thumbnail_generation' });
}

/** 单任务查询（`/api/tasks/:task_id`）。 */
async function getThumbnailTask(
  request: APIRequestContext,
  taskId: string,
): Promise<ThumbnailTaskJson> {
  const res = await request.get(`${BASE_URL}/api/tasks/${taskId}`);
  expect(res.ok(), `任务 ${taskId} 查询应成功`).toBeTruthy();
  return (await res.json()) as ThumbnailTaskJson;
}

/** 轮询直到任务进入终态并返回最终视图。 */
async function waitThumbnailTask(
  request: APIRequestContext,
  taskId: string,
): Promise<ThumbnailTaskJson> {
  const deadline = Date.now() + 60_000;
  for (;;) {
    const task = await getThumbnailTask(request, taskId);
    if (task.status === 'succeeded' || task.status === 'failed') return task;
    if (Date.now() > deadline) throw new Error(`等待任务 ${taskId} 结束超时`);
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
}

test.describe('Batch Thumbnail Task', () => {
  test.afterAll(async ({ request }) => {
    await cleanupAllPrivateRoots(request);
    await assertNoStrayRoots(request);
  });

  /**
   * 正常 - 批量缩略图任务 启动后应该记录 thumbnail_generation 任务并在完成后为 succeeded 且进度为 1
   * 场景：私有根内单页卷；触发 POST /api/volumes/thumbnails/generate 后按 task_type 查询任务
   *       列表，定位本次新建任务并等待结束
   * 预期：POST 返回 202 与既定消息；新建任务 task_type=thumbnail_generation、无标签，details
   *       为触发时的参数快照 { max_edge, jpeg_quality }；
   *       最终 status=succeeded、progress=1、failure_reason=null；私有卷缩略图文件落盘
   * 覆盖：docs/卷管理.md「批量预热为后台任务」——任务类型 thumbnail_generation、无标签、
   *       details 为任务开始时的参数快照、创建后显式启动、进度按已完成卷数 / 待处理总数、
   *       任务成功收尾
   */
  test('正常 - 批量缩略图任务 启动后应该记录 thumbnail_generation 任务并在完成后为 succeeded 且进度为 1', async ({ request }) => {
    const settings = await readSettings(request);
    const priv = await createPrivateRoot(request, 'priv-volumes__thumb-task-record');
    try {
      priv.addFolderVolume('v');
      expect(await priv.sync()).toBe(1);
      const vol = await priv.resolveVolume('v');

      const beforeIds = new Set((await listThumbnailTasks(request)).map((t) => t.task_id));
      const accepted = await startThumbnailBatch(request);
      expect(accepted).toEqual({ message: '缩略图生成任务已启动' });

      const created = (await listThumbnailTasks(request)).filter((t) => !beforeIds.has(t.task_id));
      expect(created.length, '触发后应新建一个 thumbnail_generation 任务').toBe(1);
      const task = created[0]!;
      expect(task.task_type).toBe('thumbnail_generation');
      expect(task.display_name).toBe('生成缩略图');
      expect(task.tags, '批量缩略图任务无标签').toEqual({});
      expect(task.details, '批量缩略图任务 details 为触发时的参数快照').toEqual({
        max_edge: Number(settings['volume.thumbnail_max_edge']),
        jpeg_quality: Number(settings['volume.thumbnail_jpeg_quality']),
      });

      const finalTask = await waitThumbnailTask(request, task.task_id);
      expect(finalTask.status, '批量缩略图任务应成功结束').toBe('succeeded');
      expect(finalTask.progress, '任务结束后进度为 1').toBe(1);
      expect(finalTask.failure_reason, '成功任务无失败原因').toBeNull();

      expect(fs.existsSync(thumbFileOf(vol.id)), '私有卷缩略图应落盘').toBe(true);
    } finally {
      await cleanupPrivateRoot(request, priv);
    }
  });

  /**
   * 异常 - 批量缩略图任务 未结束时重复触发应该返回 409 且不新建第二个任务
   * 场景：私有根造 8 个单页高熵大图卷（解码 / 缩放 / 编码成本可感知，形成未结束窗口）；
   *       首个触发 202 后立即再次 POST /api/volumes/thumbnails/generate
   * 预期：第二次返回 409 与「缩略图生成任务已在执行中」；首个任务成功结束后，本次新建的
   *       thumbnail_generation 任务仍只有 1 个（未创建第二个任务）
   * 覆盖：docs/卷管理.md「批量预热为后台任务」——按类型查未结束任务、已有未结束任务时拒绝重复
   *       启动（409）、同一时刻至多一个未结束批量任务
   */
  test('异常 - 批量缩略图任务 未结束时重复触发应该返回 409 且不新建第二个任务', async ({ request }) => {
    const priv = await createPrivateRoot(request, 'priv-volumes__thumb-task-conflict');
    try {
      for (let i = 0; i < 8; i++) {
        priv.addZipVolume(`noise${i}`, {
          entries: [
            { name: `${priv.name}__noise${i}.png`, data: buildNoisePng(2000, 2000, i + 1) },
          ],
        });
      }
      expect(await priv.sync()).toBe(8);

      const beforeIds = new Set((await listThumbnailTasks(request)).map((t) => t.task_id));
      await startThumbnailBatch(request);

      const conflict = await request.post(`${BASE_URL}/api/volumes/thumbnails/generate`);
      expect(conflict.status(), '未结束任务存在时重复触发应返回 409').toBe(409);
      expect(await conflict.json()).toEqual({ error: '缩略图生成任务已在执行中' });

      const created = (await listThumbnailTasks(request)).filter((t) => !beforeIds.has(t.task_id));
      expect(created.length, '重复触发不应新建第二个任务').toBe(1);
      const finalTask = await waitThumbnailTask(request, created[0]!.task_id);
      expect(finalTask.status).toBe('succeeded');

      const afterIds = (await listThumbnailTasks(request))
        .map((t) => t.task_id)
        .filter((id) => !beforeIds.has(id));
      expect(afterIds, '任务结束后新建任务仍只有首个触发创建的一个').toEqual([
        created[0]!.task_id,
      ]);
    } finally {
      await cleanupPrivateRoot(request, priv);
    }
  });
});

test.describe('Volume Open & Index State', () => {
  test.afterAll(async ({ request }) => {
    await cleanupAllPrivateRoots(request);
    await assertNoStrayRoots(request);
  });

  /**
   * 正常 - 已索引卷 在源文件消失后单卷查询应该早退并返回已落库页数
   * 场景：私有根内 zip 卷扫描入库（索引状态与页数由扫描期探测写好）后删除源文件，再单卷查询
   * 预期：200，页数等于落库值、indexed=true、failed=false——早退路径根本不打开文件
   * 覆盖：已索引且页数已知的卷早退（不开包）
   */
  test('正常 - 已索引卷 在源文件消失后单卷查询应该早退并返回已落库页数', async ({ request }) => {
    const priv = await createPrivateRoot(request, 'priv-volumes__indexed-early-exit');
    try {
      const volPath = priv.addZipVolume('v');
      expect(await priv.sync()).toBe(1);
      const vol = await priv.resolveVolume('v');
      expect(vol.indexed, '前置：扫描期探测已写好索引状态').toBe(true);
      expect(vol.page_count).toBeGreaterThan(0);

      fs.rmSync(volPath, { force: true });

      const res = await request.get(`${BASE_URL}/api/volumes/${vol.id}`);
      expect(res.status(), '早退不应因源文件缺失而失败').toBe(200);
      const body = await res.json();
      expect(body.page_count).toBe(vol.page_count);
      expect(body.indexed).toBe(true);
      expect(body.failed).toBe(false);
    } finally {
      await cleanupPrivateRoot(request, priv);
    }
  });

  /**
   * 正常 - 探测失败的卷 在源文件恢复后首次打开应该补齐页数与内容指纹
   * 场景：私有根内写入非压缩包字节 → 扫描入库但探测失败（未索引、无指纹）；随后原地恢复为合法 zip
   *       且不重扫，直接单卷查询触发打开层
   * 预期：200、indexed=true、页数=1；落库的内容指纹由空值补齐为 `zip:` 前缀值
   * 覆盖：打开层补齐（页数 / 索引状态）与内容指纹惰性补算
   */
  test('正常 - 探测失败的卷 在源文件恢复后首次打开应该补齐页数与内容指纹', async ({ request }) => {
    const priv = await createPrivateRoot(request, 'priv-volumes__fingerprint-backfill');
    try {
      const volPath = priv.addZipVolume('v', { bytes: Buffer.from('not a zip archive') });
      expect(await priv.sync()).toBe(1);
      const vol = await priv.resolveVolume('v');
      const dbPath = join(DATA_DIR, 'db', 'jiance.db');
      const before = readVolumeRowsByRoot(dbPath, priv.rootId)!.find((row) => row.id === vol.id)!;
      expect(before.indexed, '前置：探测失败保持未索引').toBe(0);
      expect(before.contentFingerprint, '前置：探测失败不写指纹').toBeNull();

      // 原地恢复为合法 zip（不重扫）：首次打开补页数 / 索引 / 指纹
      fs.writeFileSync(
        volPath,
        buildStoredZip([
          { name: `${priv.name}__page.png`, data: buildPng(100, 150, [90, 10, 10]) },
        ]),
      );

      const res = await request.get(`${BASE_URL}/api/volumes/${vol.id}`);
      expect(res.ok()).toBeTruthy();
      const body = await res.json();
      expect(body.indexed).toBe(true);
      expect(body.page_count).toBe(1);

      const after = readVolumeRowsByRoot(dbPath, priv.rootId)!.find((row) => row.id === vol.id)!;
      expect(after.contentFingerprint?.startsWith('zip:'), '首次打开应补齐内容指纹').toBe(true);
    } finally {
      await cleanupPrivateRoot(request, priv);
    }
  });

  /**
   * 正常 - 重复单卷查询应该保持已就绪状态且不读页
   * 场景：私有根内 zip 卷扫描入库后连续两次单卷查询
   * 预期：两次返回的 indexed / page_count 一致、failed=false；页缓存条目数不变（已索引卷早退，
   *       不触发任何读页）；落库行的索引状态与页数保持
   * 覆盖：打开层补齐幂等（已就绪不重复写、不重复打开）
   */
  test('正常 - 重复单卷查询应该保持已就绪状态且不读页', async ({ request }) => {
    const priv = await createPrivateRoot(request, 'priv-volumes__open-state-idempotent');
    try {
      priv.addZipVolume('v');
      expect(await priv.sync()).toBe(1);
      const vol = await priv.resolveVolume('v');
      const entriesBefore = await pageCacheEntries(request);

      const first = await (await request.get(`${BASE_URL}/api/volumes/${vol.id}`)).json();
      const second = await (await request.get(`${BASE_URL}/api/volumes/${vol.id}`)).json();
      expect(second.indexed).toBe(first.indexed);
      expect(second.page_count).toBe(first.page_count);
      expect(second.failed).toBe(false);
      expect(await pageCacheEntries(request), '已索引卷早退，不读页').toBe(entriesBefore);

      const row = readVolumeRowsByRoot(join(DATA_DIR, 'db', 'jiance.db'), priv.rootId)!.find(
        (r) => r.id === vol.id,
      )!;
      expect(row.indexed).toBe(1);
      expect(row.pageCount).toBe(first.page_count);
    } finally {
      await cleanupPrivateRoot(request, priv);
    }
  });
});

test.describe('Volume Page Metadata & Read Failure', () => {
  test.afterAll(async ({ request }) => {
    await cleanupAllPrivateRoots(request);
    await assertNoStrayRoots(request);
  });

  /**
   * 正常 - 页元数据 在源目录消失后批量取页应该命中缓存并返回相同字节
   * 场景：私有根内 20 页 folder 卷，经批量取页一次取整卷（0..19 整块逐页读取元数据并回填
   *       页缓存），随后删除卷目录，再以相同区间请求批量取页
   * 预期：第二次仍 200 且正文与第一次完全一致——区间取页要求整段每页都命中页缓存才走缓存，
   *       卷页数铺满一个块时整段命中，不再打开源目录
   * 覆盖：页元数据缓存命中（不触达 io）
   */
  test('正常 - 页元数据 在源目录消失后批量取页应该命中缓存并返回相同字节', async ({ request }) => {
    const priv = await createPrivateRoot(request, 'priv-volumes__metadata-cache-hit');
    try {
      const volDir = priv.addFolderVolume('v', { pages: 20 });
      expect(await priv.sync()).toBe(1);
      const vol = await priv.resolveVolume('v');
      const batchRequest = { start: 0, end: 19 };

      const first = await request.post(`${BASE_URL}/api/volumes/${vol.id}/pages`, {
        data: batchRequest,
      });
      expect(first.ok()).toBeTruthy();
      const firstBytes = await first.body();

      fs.rmSync(volDir, { recursive: true, force: true });

      const second = await request.post(`${BASE_URL}/api/volumes/${vol.id}/pages`, {
        data: batchRequest,
      });
      expect(second.status(), '缓存命中不应因源目录消失而失败').toBe(200);
      expect(Buffer.compare(await second.body(), firstBytes), '命中缓存应返回相同字节').toBe(0);
    } finally {
      await cleanupPrivateRoot(request, priv);
    }
  });

  /**
   * 正常 - 页元数据未命中应该回填页缓存且重复批量取页不再新增条目
   * 场景：私有根内 2 页 folder 卷，批量取页 0..1（一次读取整卷 2 页），再重复一次
   * 预期：首次批量取页后页缓存条目 +2（每页都回填）；重复同一请求条目数不变
   *       （整段读取后按键覆盖写回，不新增）
   * 覆盖：页元数据未命中读取解码并回填页缓存
   */
  test('正常 - 页元数据未命中应该回填页缓存且重复批量取页不再新增条目', async ({ request }) => {
    const priv = await createPrivateRoot(request, 'priv-volumes__metadata-backfill');
    try {
      priv.addFolderVolume('v', { pages: 2 });
      expect(await priv.sync()).toBe(1);
      const vol = await priv.resolveVolume('v');
      const batchRequest = { start: 0, end: 1 };
      const entriesBefore = await pageCacheEntries(request);

      const first = await request.post(`${BASE_URL}/api/volumes/${vol.id}/pages`, {
        data: batchRequest,
      });
      expect(first.ok()).toBeTruthy();
      const entriesAfter = await pageCacheEntries(request);
      expect(entriesAfter, '未命中读取后回填页缓存').toBe(entriesBefore + 2);

      const second = await request.post(`${BASE_URL}/api/volumes/${vol.id}/pages`, {
        data: batchRequest,
      });
      expect(second.ok()).toBeTruthy();
      expect(await pageCacheEntries(request), '命中缓存不再新增条目').toBe(entriesAfter);
    } finally {
      await cleanupPrivateRoot(request, priv);
    }
  });

  /**
   * 异常 - 坏页 在批量取页时应该整体报错且读页失败应该落位并带页号
   * 场景：私有根内两个 2 页 zip 卷（首页合法、第 2 页为文本伪图）：一个用于批量取页，一个用于读页
   * 预期：批量取页返回 500 且错误含「已标记为不可用」（读 / 解码失败直接报错、不做坏页占位），
   *       该卷落位为失败；读第 2 页返回 500，错误带触发页号与「已标记为不可用」，卷落位为失败
   * 覆盖：批量取页读失败不占位、读失败落位与错误页号
   */
  test('异常 - 坏页 在批量取页时应该整体报错且读页失败应该落位并带页号', async ({ request }) => {
    const priv = await createPrivateRoot(request, 'priv-volumes__bad-page');
    try {
      const pageEntry = (label: string, rgb: [number, number, number]) => ({
        name: `${priv.name}__${label}_1.png`,
        data: buildPng(100, 150, rgb),
      });
      const brokenEntry = (label: string) => ({
        name: `${priv.name}__${label}_2.png`,
        data: Buffer.from('not a real image'),
      });
      priv.addZipVolume('badmeta', {
        entries: [pageEntry('badmeta', [10, 20, 30]), brokenEntry('badmeta')],
      });
      priv.addZipVolume('badread', {
        entries: [pageEntry('badread', [30, 40, 50]), brokenEntry('badread')],
      });
      expect(await priv.sync()).toBe(2);
      const meta = await priv.resolveVolume('badmeta');
      const read = await priv.resolveVolume('badread');

      const batch = await request.post(`${BASE_URL}/api/volumes/${meta.id}/pages`, {
        data: { start: 0, end: 1 },
      });
      expect(batch.status(), '坏页使批量取页整体失败（不做坏页占位）').toBe(500);
      expect(((await batch.json()) as { error: string }).error).toContain('已标记为不可用');
      const metaList = await listVolumesByRoot(request, priv.rootId);
      expect(metaList.items.find((v) => v.id === meta.id)!.failed, '批量取页读失败同样落位').toBe(true);

      const readFailure = await request.get(`${BASE_URL}/api/volumes/${read.id}/pages/1`);
      expect(readFailure.status()).toBe(500);
      const error = ((await readFailure.json()) as { error: string }).error;
      expect(error, '读失败错误应带触发页号').toContain('第 1 页');
      expect(error).toContain('已标记为不可用');

      const list = await listVolumesByRoot(request, priv.rootId);
      expect(list.items.find((v) => v.id === read.id)!.failed, '读失败应落位为失败').toBe(true);
    } finally {
      await cleanupPrivateRoot(request, priv);
    }
  });

  /**
   * 异常 - 读失败落位应该清该卷页缓存并阻断后续读页且页越界不落位
   * 场景：私有根内 2 页 folder 卷读首页（页缓存就位）后原地写坏第 2 页并读该页；随后再读首页；
   *       另有一个正常 zip 卷请求越界页
   * 预期：读失败返回 500；该卷页缓存条目 -1（落位清该卷页缓存）；再次读首页返回 500 且提示
   *       「已标记为不可用」（失败位在打开层校验，先于句柄取用，标记后整卷读页一律被拦截）；
   *       越界页返回 400 且该卷未被标记失败
   * 覆盖：失败落位的缓存清理口径与失败位前置拦截、页越界原样透传不落位
   */
  test('异常 - 读失败落位应该清该卷页缓存并阻断后续读页且页越界不落位', async ({ request }) => {
    const priv = await createPrivateRoot(request, 'priv-volumes__read-failure-cache');
    try {
      const volDir = priv.addFolderVolume('v', { pages: 2 });
      priv.addZipVolume('ok');
      expect(await priv.sync()).toBe(2);
      const vol = await priv.resolveVolume('v');
      const ok = await priv.resolveVolume('ok');

      const firstPage = await request.get(`${BASE_URL}/api/volumes/${vol.id}/pages/0`);
      expect(firstPage.status()).toBe(200);
      const entriesWithPage = await pageCacheEntries(request);

      const pageFiles = fs.readdirSync(volDir).filter((name) => name.endsWith('.png')).sort();
      fs.writeFileSync(join(volDir, pageFiles[1]!), 'not a real image');

      const failed = await request.get(`${BASE_URL}/api/volumes/${vol.id}/pages/1`);
      expect(failed.status()).toBe(500);
      expect((await failed.json()).error).toContain('已标记为不可用');
      expect(await pageCacheEntries(request), '落位清该卷页缓存').toBe(entriesWithPage - 1);

      // 已落位：失败位在打开层校验、先于句柄取用，整卷读页一律被拦截（句柄保留与否不影响结果）
      const again = await request.get(`${BASE_URL}/api/volumes/${vol.id}/pages/0`);
      expect(again.status(), '失败位应拦截后续读页').toBe(500);
      expect(((await again.json()) as { error: string }).error).toContain('已标记为不可用');

      const outOfRange = await request.get(`${BASE_URL}/api/volumes/${ok.id}/pages/9`);
      expect(outOfRange.status()).toBe(400);
      const list = await listVolumesByRoot(request, priv.rootId);
      expect(list.items.find((v) => v.id === ok.id)!.failed, '页越界不落位').toBe(false);
    } finally {
      await cleanupPrivateRoot(request, priv);
    }
  });
});

test.describe('Volume Reindex API', () => {
  test.beforeAll(async ({ request }) => {
    await ensureSharedRoots(request);
  });

  test.afterAll(async ({ request }) => {
    await cleanupAllPrivateRoots(request);
    await assertNoStrayRoots(request);
  });

  /**
   * 异常 - 重新索引 在不存在的卷上应该返回 404
   * 场景：POST /api/volumes/999999/reindex
   * 预期：404，正文为统一错误 JSON（带非空 error）
   * 覆盖：docs/卷管理.md「失败卷的重新索引」卷不存在即定位失败
   */
  test('异常 - 重新索引 在不存在的卷上应该返回 404', async ({ request }) => {
    const res = await request.post(`${BASE_URL}/api/volumes/999999/reindex`);
    expect(res.status()).toBe(404);
    const body = (await res.json()) as { error?: string };
    expect(typeof body.error).toBe('string');
    expect(body.error!.length, '错误文本应非空').toBeGreaterThan(0);
  });

  /**
   * 异常 - 重新索引 在探测失败时应该置打开位并保留原有失败位且其余字段不变
   * 场景：私有根内可打开但首图损坏的 zip 先请求缩略图落 Thumb 位；随后覆写为不可打开字节再重新索引
   * 预期：200 且正文只含 `ok` 与 `error`（ok=false、error 非空）；DB 失败位 = Open|Thumb（保留原
   *       Thumb 位并置 Open 位），页数 / 索引状态 / 内容指纹不变
   * 覆盖：docs/卷管理.md「失败卷的重新索引」探测失败分支（可辨识失败结果、置对应位保留原位、其余字段不变）
   */
  test('异常 - 重新索引 在探测失败时应该置打开位并保留原有失败位且其余字段不变', async ({ request }) => {
    const priv = await createPrivateRoot(request, 'priv-volumes__reindex-probe-failure');
    try {
      const volPath = priv.addZipVolume('broken', { bytes: buildBrokenImageZip(priv.name) });
      expect(await priv.sync()).toBe(1);
      const vol = await priv.resolveVolume('broken');
      await triggerFailure(request, vol.id);
      const before = dbVolumeRowOf(priv.rootId, vol.id);
      expect(before.failureMask, '前置：原有 Thumb 位已置').toBe(2);
      expect(before.contentFingerprint, '前置：坏图卷扫描探测已写指纹').not.toBeNull();

      fs.writeFileSync(volPath, Buffer.from('not a zip archive'));
      const res = await request.post(`${BASE_URL}/api/volumes/${vol.id}/reindex`);
      expect(res.ok()).toBeTruthy();
      const body = (await res.json()) as Record<string, unknown>;
      expect(Object.keys(body).sort(), '失败响应只含 ok 与 error').toEqual(['error', 'ok']);
      expect(body.ok).toBe(false);
      const reason = body.error as string;
      expect(typeof reason).toBe('string');
      expect(reason.length, '失败原因文本应非空').toBeGreaterThan(0);

      const after = dbVolumeRowOf(priv.rootId, vol.id);
      expect(after.failureMask, '置打开位并保留原有缩略图位').toBe(3);
      expect(after.pageCount, '探测失败不改页数').toBe(before.pageCount);
      expect(after.indexed, '探测失败不改索引状态').toBe(before.indexed);
      expect(after.contentFingerprint, '探测失败不改内容指纹').toBe(before.contentFingerprint);
    } finally {
      await cleanupPrivateRoot(request, priv);
    }
  });

  /**
   * 异常 - 重新索引 在首图读取失败时应该置缩略图位并保留原有失败位且不写回四项
   * 场景：私有根内不可打开的坏 zip 扫描入库（未索引、0 页、无指纹），请求读页落 Open 位；
   *       原地改为可打开但首图损坏的 zip 后重新索引（探测成功、首图读取失败）
   * 预期：200 且正文只含 `ok` 与 `error`（ok=false、error 含第一页读取原因）；DB 失败位 = Open|Thumb
   *       （保留原 Open 位并置 Thumb 位），页数 / 索引状态 / 内容指纹保持未写回（0 / 0 / null）
   * 覆盖：docs/卷管理.md「失败卷的重新索引」首图读取失败分支（置缩略图位、保留原失败位、其余字段不变）
   */
  test('异常 - 重新索引 在首图读取失败时应该置缩略图位并保留原有失败位且不写回四项', async ({ request }) => {
    const priv = await createPrivateRoot(request, 'priv-volumes__reindex-first-page-failure');
    try {
      const volPath = priv.addZipVolume('recover', { bytes: Buffer.from('not a zip archive') });
      expect(await priv.sync()).toBe(1);
      const vol = await priv.resolveVolume('recover');
      const firstPage = await request.get(`${BASE_URL}/api/volumes/${vol.id}/pages/0`);
      expect(firstPage.status(), '前置：打开失败落位').toBe(500);
      const before = dbVolumeRowOf(priv.rootId, vol.id);
      expect(before.failureMask, '前置：原有 Open 位已置').toBe(1);
      expect(before.pageCount).toBe(0);
      expect(before.indexed).toBe(0);
      expect(before.contentFingerprint).toBeNull();

      fs.writeFileSync(volPath, buildBrokenImageZip(priv.name));
      const res = await request.post(`${BASE_URL}/api/volumes/${vol.id}/reindex`);
      expect(res.ok()).toBeTruthy();
      const body = (await res.json()) as Record<string, unknown>;
      expect(Object.keys(body).sort(), '失败响应只含 ok 与 error').toEqual(['error', 'ok']);
      expect(body.ok).toBe(false);
      expect(body.error as string, '失败原因应指向第一页读取失败').toContain('第一页');

      const after = dbVolumeRowOf(priv.rootId, vol.id);
      expect(after.failureMask, '置缩略图位并保留原有打开位').toBe(3);
      expect(after.pageCount, '首图读取失败不写回页数').toBe(0);
      expect(after.indexed, '首图读取失败不写回索引状态').toBe(0);
      expect(after.contentFingerprint, '首图读取失败不写回内容指纹').toBeNull();
    } finally {
      await cleanupPrivateRoot(request, priv);
    }
  });

  /**
   * 正常 - 重新索引 在探测成功且首图可读时应该写回四项并返回成功结果
   * 场景：私有根内坏 zip 触发打开失败落位为失败卷后，原地修复为合法单页 zip（不重扫）再重新索引
   * 预期：200 且正文只含 `ok` 与 `volume`（ok=true、卷条目 indexed=true / failed=false / 页数 1）；
   *       DB 写回 page_count=1 / indexed=1 / failure_mask=0 / 新内容指纹（zip: 前缀且非前置空值）
   * 覆盖：docs/卷管理.md「失败卷的重新索引」成功分支（写回页数、索引就绪、失败位归零、指纹更新 + 可辨识成功响应）
   */
  test('正常 - 重新索引 在探测成功且首图可读时应该写回四项并返回成功结果', async ({ request }) => {
    const priv = await createPrivateRoot(request, 'priv-volumes__reindex-success');
    try {
      const volPath = priv.addZipVolume('v', { bytes: Buffer.from('not a zip archive') });
      expect(await priv.sync()).toBe(1);
      const vol = await priv.resolveVolume('v');
      expect((await request.get(`${BASE_URL}/api/volumes/${vol.id}/pages/0`)).status()).toBe(500);
      const before = dbVolumeRowOf(priv.rootId, vol.id);
      expect(before.failureMask).toBe(1);
      expect(before.contentFingerprint).toBeNull();

      fs.writeFileSync(
        volPath,
        buildStoredZip([
          { name: `${priv.name}__page.png`, data: buildPng(100, 150, [20, 140, 60]) },
        ]),
      );
      const res = await request.post(`${BASE_URL}/api/volumes/${vol.id}/reindex`);
      expect(res.ok()).toBeTruthy();
      const body = (await res.json()) as Record<string, unknown>;
      expect(Object.keys(body).sort(), '成功响应只含 ok 与 volume').toEqual(['ok', 'volume']);
      expect(body.ok).toBe(true);
      const info = body.volume as {
        id: number;
        page_count: number;
        indexed: boolean;
        failed: boolean;
      };
      expect(info.id).toBe(vol.id);
      expect(info.page_count).toBe(1);
      expect(info.indexed).toBe(true);
      expect(info.failed).toBe(false);

      const after = dbVolumeRowOf(priv.rootId, vol.id);
      expect(after.pageCount, '成功写回页数').toBe(1);
      expect(after.indexed, '成功写回索引就绪').toBe(1);
      expect(after.failureMask, '成功写回失败位归零').toBe(0);
      expect(after.contentFingerprint?.startsWith('zip:'), '成功写回新指纹').toBe(true);
      expect(after.contentFingerprint, '写回本次探测所得新指纹').not.toBe(before.contentFingerprint);
    } finally {
      await cleanupPrivateRoot(request, priv);
    }
  });

  /**
   * 正常 - 重新索引 在页数为零时应该跳过首图验证并返回成功结果
   * 场景：私有根内空 zip 卷（0 页），调用重新索引
   * 预期：200 且正文只含 `ok` 与 `volume`（ok=true、page_count=0、indexed=true、failed=false）——
   *       没有第一页可读但按探测成功处理
   * 覆盖：docs/卷管理.md「页数为零时跳过首图验证、按探测成功处理」
   */
  test('正常 - 重新索引 在页数为零时应该跳过首图验证并返回成功结果', async ({ request }) => {
    const priv = await createPrivateRoot(request, 'priv-volumes__reindex-empty');
    try {
      priv.addZipVolume('empty', { bytes: buildEmptyZip() });
      expect(await priv.sync()).toBe(1);
      const vol = await priv.resolveVolume('empty');

      const res = await request.post(`${BASE_URL}/api/volumes/${vol.id}/reindex`);
      expect(res.ok()).toBeTruthy();
      const body = (await res.json()) as Record<string, unknown>;
      expect(Object.keys(body).sort(), '成功响应只含 ok 与 volume').toEqual(['ok', 'volume']);
      expect(body.ok).toBe(true);
      const info = body.volume as {
        page_count: number;
        indexed: boolean;
        failed: boolean;
      };
      expect(info.page_count, '空卷页数为 0').toBe(0);
      expect(info.indexed).toBe(true);
      expect(info.failed).toBe(false);

      const after = dbVolumeRowOf(priv.rootId, vol.id);
      expect(after.pageCount).toBe(0);
      expect(after.indexed).toBe(1);
      expect(after.failureMask).toBe(0);
      expect(after.contentFingerprint?.startsWith('zip:'), '成功写回探测所得指纹').toBe(true);
    } finally {
      await cleanupPrivateRoot(request, priv);
    }
  });

  /**
   * 正常 - 重新索引 在成功路径上不应该触发句柄缓存与页缓存清理
   * 场景：私有根内正常 zip 卷读一页建立页缓存与句柄缓存后调用重新索引
   * 预期：重新索引成功且页缓存条目数与 io 句柄打开数均不变（成功路径不附加缓存处理，探测与
   *       首图验证的读取实现用后即弃不进句柄缓存）
   * 覆盖：docs/卷管理.md「成功路径不附加缓存处理」
   */
  test('正常 - 重新索引 在成功路径上不应该触发句柄缓存与页缓存清理', async ({ request }) => {
    const original = await readSettings(request);
    const priv = await createPrivateRoot(request, 'priv-volumes__reindex-success-no-cache-side-effect');
    try {
      // 临时拉长句柄 TTL，避免后台清扫在断言窗口内自然过期减少句柄数
      await patchSettings(request, { 'volume.io_handle_ttl_secs': '600' });
      await new Promise((resolve) => setTimeout(resolve, 1200));

      priv.addZipVolume('v');
      expect(await priv.sync()).toBe(1);
      const vol = await priv.resolveVolume('v');
      const page = await request.get(`${BASE_URL}/api/volumes/${vol.id}/pages/0`);
      expect(page.status()).toBe(200);

      const entriesBefore = await pageCacheEntries(request);
      const handlesBefore = await ioCacheHandles(request);
      const res = await request.post(`${BASE_URL}/api/volumes/${vol.id}/reindex`);
      expect(res.ok()).toBeTruthy();
      expect(((await res.json()) as { ok: boolean }).ok).toBe(true);
      expect(await pageCacheEntries(request), '成功路径不清理页缓存').toBe(entriesBefore);
      expect(await ioCacheHandles(request), '成功路径不清理句柄缓存').toBe(handlesBefore);
    } finally {
      await patchSettings(request, {
        'volume.io_handle_ttl_secs': original['volume.io_handle_ttl_secs'] ?? '30',
      });
      await cleanupPrivateRoot(request, priv);
    }
  });
});

test.describe('Volume Failure Cache Invalidation', () => {
  test.beforeAll(async ({ request }) => {
    await ensureSharedRoots(request);
  });

  test.afterAll(async ({ request }) => {
    await cleanupAllPrivateRoots(request);
    await assertNoStrayRoots(request);
  });

  /**
   * 正常 - 失败落位 在读页失败后应该失效该卷句柄缓存并清除页缓存
   * 场景：私有根内 2 页 folder 卷读首页建立页缓存与句柄缓存后，原地写坏第 2 页并读该页触发失败落位
   * 预期：读失败 500；该卷句柄缓存条目消失（io 打开句柄数 -1）、该卷页缓存条目清除（页缓存条目数 -1）
   * 覆盖：docs/卷管理.md「失败分层」任何失败落位都失效该卷句柄缓存并清该卷页缓存——失败卷不保留句柄与页缓存
   */
  test('正常 - 失败落位 在读页失败后应该失效该卷句柄缓存并清除页缓存', async ({ request }) => {
    const original = await readSettings(request);
    const priv = await createPrivateRoot(request, 'priv-volumes__failure-invalidates-handle');
    try {
      // 临时拉长句柄 TTL，避免后台清扫在断言窗口内自然过期干扰句柄计数
      await patchSettings(request, { 'volume.io_handle_ttl_secs': '600' });
      await new Promise((resolve) => setTimeout(resolve, 1200));

      const volDir = priv.addFolderVolume('v', { pages: 2 });
      expect(await priv.sync()).toBe(1);
      const vol = await priv.resolveVolume('v');

      const firstPage = await request.get(`${BASE_URL}/api/volumes/${vol.id}/pages/0`);
      expect(firstPage.status()).toBe(200);
      const entriesBefore = await pageCacheEntries(request);
      const handlesBefore = await ioCacheHandles(request);
      expect(handlesBefore, '前置：读页后句柄已缓存').toBeGreaterThan(0);

      const pageFiles = fs.readdirSync(volDir).filter((name) => name.endsWith('.png')).sort();
      fs.writeFileSync(join(volDir, pageFiles[1]!), 'not a real image');

      const failed = await request.get(`${BASE_URL}/api/volumes/${vol.id}/pages/1`);
      expect(failed.status()).toBe(500);
      expect(await pageCacheEntries(request), '落位清该卷页缓存').toBe(entriesBefore - 1);
      expect(await ioCacheHandles(request), '落位失效该卷句柄缓存').toBe(handlesBefore - 1);
    } finally {
      await patchSettings(request, {
        'volume.io_handle_ttl_secs': original['volume.io_handle_ttl_secs'] ?? '30',
      });
      await cleanupPrivateRoot(request, priv);
    }
  });
});

test.describe('Failed Volumes Dialog', () => {
  test.beforeAll(async ({ request }) => {
    await ensureSharedRoots(request);
  });

  test.afterAll(async ({ request }) => {
    await cleanupAllPrivateRoots(request);
    await assertNoStrayRoots(request);
  });

  /** 打开「失败卷」弹窗并等待标题可见。 */
  async function openFailedVolumesDialog(page: Page): Promise<void> {
    await page.goto('/');
    await page.waitForLoadState('networkidle');
    await page.locator('button[aria-label="失败卷"]').click();
    await expect(page.getByRole('heading', { name: '失败卷' })).toBeVisible({ timeout: 3000 });
  }

  /** 弹窗内某卷所在行（按源路径文本定位到行容器）。 */
  function rowOfFailedVolume(page: Page, sourcePath: string) {
    return page.getByText(sourcePath, { exact: true }).locator('xpath=../../..');
  }

  /** 弹窗总数文案（`共 N 条`）解析为数字。 */
  async function dialogTotal(page: Page): Promise<number> {
    const label = page.getByText(/^共 \d+ 条$/);
    await expect(label).toBeVisible({ timeout: 3000 });
    const text = await label.innerText();
    const match = text.match(/共 (\d+) 条/);
    expect(match, `总数文案应为「共 N 条」，实际：${text}`).not.toBeNull();
    return Number(match![1]);
  }

  /**
   * 正常 - 失败卷弹窗 在点击侧栏入口后应该展示失败卷列表与分页总数
   * 场景：私有根内两个卷（坏图 zip 落 Thumb 位、坏 zip 落 Open 位）变为失败卷；点击侧栏失败卷按钮
   * 预期：弹窗标题「失败卷」可见；两个失败卷行可见且行内显示标题与源路径；总数等于失败卷接口总数；
   *       上一页 / 下一页分页控件可见且首页时上一页不可用
   * 覆盖：docs/卷管理.md「前端交互」侧栏入口打开弹窗、分页列出失败卷并显示标题 / 源路径 / 总数 / 分页控件
   */
  test('正常 - 失败卷弹窗 在点击侧栏入口后应该展示失败卷列表与分页总数', async ({ page, request }) => {
    const priv = await createPrivateRoot(request, 'priv-volumes__dialog-list');
    try {
      priv.addZipVolume('broken-a', { bytes: buildBrokenImageZip(priv.name) });
      priv.addZipVolume('broken-b', { bytes: Buffer.from('not a zip archive') });
      expect(await priv.sync()).toBe(2);
      const a = await priv.resolveVolume('broken-a');
      const b = await priv.resolveVolume('broken-b');
      await triggerFailure(request, a.id);
      await triggerFailure(request, b.id);
      const totalBefore = await failedVolumeTotal(request);
      expect(totalBefore, '前置：失败卷列表至少包含两个私有失败卷').toBeGreaterThanOrEqual(2);

      await openFailedVolumesDialog(page);
      const rowA = rowOfFailedVolume(page, a.source_path);
      await expect(rowA).toBeVisible({ timeout: 5000 });
      await expect(rowA.getByText(a.display_title, { exact: true })).toBeVisible();
      await expect(rowA.getByText(a.source_path, { exact: true })).toBeVisible();
      const rowB = rowOfFailedVolume(page, b.source_path);
      await expect(rowB).toBeVisible();
      await expect(rowB.getByText(b.display_title, { exact: true })).toBeVisible();
      // 画廊加载会请求共享坏卷缩略图并触发失败落位，总数以弹窗加载后接口值为准
      const total = await failedVolumeTotal(request);
      expect(total, '失败卷总数不应少于前置').toBeGreaterThanOrEqual(totalBefore);
      expect(await dialogTotal(page), '总数与失败卷接口一致').toBe(total);
      const panel = page.getByRole('heading', { name: '失败卷' }).locator('xpath=../..');
      await expect(panel.getByRole('button', { name: '上一页' })).toBeVisible();
      await expect(panel.getByRole('button', { name: '下一页' })).toBeVisible();
      await expect(panel.getByRole('button', { name: '上一页' })).toBeDisabled();
    } finally {
      await cleanupPrivateRoot(request, priv);
    }
  });

  /**
   * 正常 - 失败卷行 在初始状态下应该清理按钮不可选而刷新按钮可用
   * 场景：私有根内坏图 zip 落 Thumb 位后打开失败卷弹窗
   * 预期：该行「清理错误信息」按钮不可选、「重新索引」按钮可用
   * 覆盖：docs/卷管理.md「前端交互」初始每行清理按钮不可选
   */
  test('正常 - 失败卷行 在初始状态下应该清理按钮不可选而刷新按钮可用', async ({ page, request }) => {
    const priv = await createPrivateRoot(request, 'priv-volumes__dialog-initial-buttons');
    try {
      priv.addZipVolume('broken', { bytes: buildBrokenImageZip(priv.name) });
      expect(await priv.sync()).toBe(1);
      const vol = await priv.resolveVolume('broken');
      await triggerFailure(request, vol.id);

      await openFailedVolumesDialog(page);
      const row = rowOfFailedVolume(page, vol.source_path);
      await expect(row).toBeVisible({ timeout: 5000 });
      await expect(row.getByRole('button', { name: '清理错误信息' })).toBeDisabled();
      await expect(row.getByRole('button', { name: '重新索引' })).toBeEnabled();
    } finally {
      await cleanupPrivateRoot(request, priv);
    }
  });

  /**
   * 正常 - 失败卷行 在点击刷新且重新索引成功时应该从列表移除并使卷恢复可用
   * 场景：私有根内坏 zip 落 Open 位为失败卷后，原地修复为合法单页 zip（不重扫），在弹窗点击该行刷新
   * 预期：该行从列表移除、弹窗总数 -1；DB 失败位归零 / 索引就绪 / 页数 1 / 新指纹；关闭弹窗后
   *       画廊该卷卡片不再显示失败标记且可双击进入阅读器
   * 覆盖：docs/卷管理.md「前端交互」点击刷新成功行移除；「重新索引成功使卷恢复可用」
   */
  test('正常 - 失败卷行 在点击刷新且重新索引成功时应该从列表移除并使卷恢复可用', async ({ page, request }) => {
    const priv = await createPrivateRoot(request, 'priv-volumes__dialog-reindex-success');
    try {
      const volPath = priv.addZipVolume('recover', { bytes: Buffer.from('not a zip archive') });
      expect(await priv.sync()).toBe(1);
      const vol = await priv.resolveVolume('recover');
      expect((await request.get(`${BASE_URL}/api/volumes/${vol.id}/pages/0`)).status()).toBe(500);

      await openFailedVolumesDialog(page);
      const row = rowOfFailedVolume(page, vol.source_path);
      await expect(row).toBeVisible({ timeout: 5000 });
      const totalBefore = await dialogTotal(page);

      fs.writeFileSync(
        volPath,
        buildStoredZip([
          { name: `${priv.name}__page.png`, data: buildPng(100, 150, [30, 120, 200]) },
        ]),
      );
      await row.getByRole('button', { name: '重新索引' }).click();
      await expect(page.getByText(vol.source_path, { exact: true })).toHaveCount(0, { timeout: 5000 });
      await expect.poll(async () => dialogTotal(page), { timeout: 5000 }).toBe(totalBefore - 1);

      const after = dbVolumeRowOf(priv.rootId, vol.id);
      expect(after.failureMask, '成功使失败位归零').toBe(0);
      expect(after.indexed).toBe(1);
      expect(after.pageCount).toBe(1);
      expect(after.contentFingerprint?.startsWith('zip:')).toBe(true);

      await page.keyboard.press('Escape');
      await expect(page.getByRole('heading', { name: '失败卷' })).not.toBeVisible({
        timeout: 3000,
      });
      const card = page.locator(`[data-testid="volume-card"][data-vol-id="${vol.id}"]`);
      await card.waitFor({ timeout: 10000 });
      await card.scrollIntoViewIfNeeded();
      await expect
        .poll(async () => card.locator('[data-testid="volume-failed-badge"]').count(), {
          timeout: 5000,
        })
        .toBe(0);
      await card.dblclick();
      await expect(page).toHaveURL(new RegExp(`/read/${vol.id}`), { timeout: 10000 });
      await expect(page.locator('[data-testid="reader-view"]')).toBeVisible({ timeout: 5000 });
    } finally {
      await cleanupPrivateRoot(request, priv);
    }
  });

  /**
   * 异常 - 失败卷行 在点击刷新且重新索引失败时应该展示失败原因并启用清理
   * 场景：私有根内坏图 zip 落 Thumb 位为失败卷（首图不可读），在弹窗点击该行刷新
   * 预期：行仍在；行内展示本次失败原因文本（非空，与同卷重新索引接口返回的原因一致）；
   *       「清理错误信息」按钮变为可选；DB 失败位保留原 Thumb 位且其余字段不变
   * 覆盖：docs/卷管理.md「前端交互」点击刷新失败记录本次原因、行内展开错误信息、清理按钮变为可选
   */
  test('异常 - 失败卷行 在点击刷新且重新索引失败时应该展示失败原因并启用清理', async ({ page, request }) => {
    const priv = await createPrivateRoot(request, 'priv-volumes__dialog-reindex-failure');
    try {
      priv.addZipVolume('broken', { bytes: buildBrokenImageZip(priv.name) });
      expect(await priv.sync()).toBe(1);
      const vol = await priv.resolveVolume('broken');
      await triggerFailure(request, vol.id);
      const before = dbVolumeRowOf(priv.rootId, vol.id);

      await openFailedVolumesDialog(page);
      const row = rowOfFailedVolume(page, vol.source_path);
      await expect(row).toBeVisible({ timeout: 5000 });
      await row.getByRole('button', { name: '重新索引' }).click();
      const clearBtn = row.getByRole('button', { name: '清理错误信息' });
      await expect(clearBtn).toBeEnabled({ timeout: 5000 });

      const apiRes = await request.post(`${BASE_URL}/api/volumes/${vol.id}/reindex`);
      const apiBody = (await apiRes.json()) as { ok: boolean; error?: string };
      expect(apiBody.ok).toBe(false);
      const reason = apiBody.error ?? '';
      expect(reason.length, '失败原因文本应非空').toBeGreaterThan(0);
      await expect(row.getByText(reason, { exact: true })).toBeVisible({ timeout: 3000 });

      await expect(page.getByText(vol.source_path, { exact: true })).toBeVisible();
      const after = dbVolumeRowOf(priv.rootId, vol.id);
      expect(after.failureMask, '失败保留原 Thumb 位').toBe(before.failureMask);
      expect(after.failureMask & 2).toBe(2);
      expect(after.failureMask & 1, '首图失败不置打开位').toBe(0);
      expect(after.pageCount).toBe(before.pageCount);
      expect(after.indexed).toBe(before.indexed);
      expect(after.contentFingerprint).toBe(before.contentFingerprint);
    } finally {
      await cleanupPrivateRoot(request, priv);
    }
  });

  /**
   * 正常 - 失败卷行 在点击清理后应该收起错误信息并禁用清理
   * 场景：失败卷刷新失败使行内错误信息可见后，点击该行的清理按钮
   * 预期：行内该错误文本消失、清理按钮回到不可选、该行仍在列表中
   * 覆盖：docs/卷管理.md「前端交互」点击清理清除本次错误原因、行内错误信息收起、清理按钮回到不可选
   */
  test('正常 - 失败卷行 在点击清理后应该收起错误信息并禁用清理', async ({ page, request }) => {
    const priv = await createPrivateRoot(request, 'priv-volumes__dialog-clear-error');
    try {
      priv.addZipVolume('broken', { bytes: buildBrokenImageZip(priv.name) });
      expect(await priv.sync()).toBe(1);
      const vol = await priv.resolveVolume('broken');
      await triggerFailure(request, vol.id);

      await openFailedVolumesDialog(page);
      const row = rowOfFailedVolume(page, vol.source_path);
      await expect(row).toBeVisible({ timeout: 5000 });
      await row.getByRole('button', { name: '重新索引' }).click();
      const clearBtn = row.getByRole('button', { name: '清理错误信息' });
      await expect(clearBtn).toBeEnabled({ timeout: 5000 });

      const apiRes = await request.post(`${BASE_URL}/api/volumes/${vol.id}/reindex`);
      const reason = ((await apiRes.json()) as { error?: string }).error ?? '';
      expect(reason.length).toBeGreaterThan(0);
      await expect(row.getByText(reason, { exact: true })).toBeVisible({ timeout: 3000 });

      await clearBtn.click();
      await expect(row.getByText(reason, { exact: true })).toHaveCount(0);
      await expect(clearBtn).toBeDisabled();
      await expect(row).toBeVisible();
    } finally {
      await cleanupPrivateRoot(request, priv);
    }
  });

  /**
   * 正常 - 失败卷弹窗 在关闭重开与刷新页面后应该恢复初始状态且不持久化错误信息
   * 场景：失败卷行刷新失败展示错误原因后关闭弹窗重开；再触发错误后刷新页面重开
   * 预期：两种重开后同卷行均无错误信息且清理按钮不可选；浏览器本地 / 会话存储中不含本次错误原因
   * 覆盖：docs/卷管理.md「前端交互」弹窗关闭、重新打开或页面刷新后状态回到初始、不写浏览器本地存储
   */
  test('正常 - 失败卷弹窗 在关闭重开与刷新页面后应该恢复初始状态且不持久化错误信息', async ({ page, request }) => {
    const priv = await createPrivateRoot(request, 'priv-volumes__dialog-reopen-reset');
    try {
      priv.addZipVolume('broken', { bytes: buildBrokenImageZip(priv.name) });
      expect(await priv.sync()).toBe(1);
      const vol = await priv.resolveVolume('broken');
      await triggerFailure(request, vol.id);

      await openFailedVolumesDialog(page);
      const row = rowOfFailedVolume(page, vol.source_path);
      await expect(row).toBeVisible({ timeout: 5000 });
      await row.getByRole('button', { name: '重新索引' }).click();
      await expect(row.getByRole('button', { name: '清理错误信息' })).toBeEnabled({ timeout: 5000 });

      const apiRes = await request.post(`${BASE_URL}/api/volumes/${vol.id}/reindex`);
      const reason = ((await apiRes.json()) as { error?: string }).error ?? '';
      expect(reason.length).toBeGreaterThan(0);
      await expect(row.getByText(reason, { exact: true })).toBeVisible({ timeout: 3000 });

      // 关闭重开：状态回到初始
      await page.keyboard.press('Escape');
      await expect(page.getByRole('heading', { name: '失败卷' })).not.toBeVisible({
        timeout: 3000,
      });
      await page.locator('button[aria-label="失败卷"]').click();
      await expect(page.getByRole('heading', { name: '失败卷' })).toBeVisible({ timeout: 3000 });
      const reopenedRow = rowOfFailedVolume(page, vol.source_path);
      await expect(reopenedRow).toBeVisible({ timeout: 5000 });
      await expect(reopenedRow.getByRole('button', { name: '清理错误信息' })).toBeDisabled();
      await expect(reopenedRow.getByText(reason, { exact: true })).toHaveCount(0);

      // 不持久化：浏览器本地 / 会话存储中没有本次错误原因
      const stored = await page.evaluate(() => ({
        local: Object.entries(window.localStorage),
        session: Object.entries(window.sessionStorage),
      }));
      expect(JSON.stringify(stored).includes(reason), '错误原因不应写入浏览器存储').toBe(false);

      // 再次触发错误后刷新页面重开：同样回到初始
      await reopenedRow.getByRole('button', { name: '重新索引' }).click();
      await expect(reopenedRow.getByRole('button', { name: '清理错误信息' })).toBeEnabled({
        timeout: 5000,
      });
      await page.reload();
      await page.waitForLoadState('networkidle');
      await page.locator('button[aria-label="失败卷"]').click();
      await expect(page.getByRole('heading', { name: '失败卷' })).toBeVisible({ timeout: 3000 });
      const reloadedRow = rowOfFailedVolume(page, vol.source_path);
      await expect(reloadedRow).toBeVisible({ timeout: 5000 });
      await expect(reloadedRow.getByRole('button', { name: '清理错误信息' })).toBeDisabled();
      await expect(reloadedRow.getByText(reason, { exact: true })).toHaveCount(0);
    } finally {
      await cleanupPrivateRoot(request, priv);
    }
  });

  /**
   * 正常 - 失败卷弹窗 在库中无失败卷时应该展示空态
   * 场景：全库清索引（保留标签与缩略图）清掉全部失败标记，构造无失败卷前提后打开弹窗
   * 预期：失败卷接口总数为 0，弹窗展示空态文案「暂无失败卷」；用例结束前逐卷单卷查询恢复
   *       懒索引状态并对原失败卷重新触发失败落位（恢复共享基线）
   * 覆盖：docs/卷管理.md「前端交互」无失败卷时空态
   */
  test('正常 - 失败卷弹窗 在库中无失败卷时应该展示空态', async ({ page, request }) => {
    const beforeRes = await request.post(`${BASE_URL}/api/volumes`, {
      data: { failed: true, page: 0, per_page: 200 },
    });
    const previouslyFailed = ((await beforeRes.json()) as { items: Array<{ id: number }> }).items.map(
      (v) => v.id,
    );
    const resetRes = await request.post(`${BASE_URL}/api/reset`, {
      data: { clear_index: true, clear_labels: false, clear_thumbnails: false },
    });
    expect(resetRes.ok()).toBeTruthy();
    try {
      expect(await failedVolumeTotal(request), '重置后库中应无失败卷').toBe(0);
      // 不进入画廊（画廊卡片会请求共享坏卷缩略图并重新落位失败）：从阅读器路由打开弹窗
      const listRes = await request.post(`${BASE_URL}/api/volumes`, {
        data: { page: 0, per_page: 1 },
      });
      const first = ((await listRes.json()) as { items: Array<{ id: number }> }).items[0];
      expect(first, '重置后库中应有卷可打开').toBeDefined();
      await page.goto(`/read/${first!.id}`);
      await page.waitForLoadState('networkidle');
      await page.locator('button[aria-label="失败卷"]').click();
      await expect(page.getByRole('heading', { name: '失败卷' })).toBeVisible({ timeout: 3000 });
      await expect(page.getByText('暂无失败卷')).toBeVisible({ timeout: 3000 });
    } finally {
      const listRes = await request.post(`${BASE_URL}/api/volumes`, {
        data: { page: 0, per_page: 200 },
      });
      const items = ((await listRes.json()) as { items: Array<{ id: number }> }).items;
      for (const item of items) {
        await request.get(`${BASE_URL}/api/volumes/${item.id}`);
      }
      for (const id of previouslyFailed) {
        await request.get(`${BASE_URL}/api/volumes/${id}/pages/0`);
      }
    }
  });
});

// ---------------------------------------------------------------------------
// 卷服务行为：读页并行（同卷多页并行读取、不同卷互不影响、阻塞操作不占异步线程）
// ---------------------------------------------------------------------------

test.describe('Volume Page Read Scheduling', () => {
  test.afterAll(async ({ request }) => {
    await cleanupAllPrivateRoots(request);
    await assertNoStrayRoots(request);
  });

  /** 多页噪声 PNG ZIP 条目：页名按 natord 序编号，每页为高熵噪声图（读页成本可感知）。 */
  function buildPageBurstEntries(
    prefix: string,
    count: number,
  ): Array<{ name: string; data: Buffer }> {
    return Array.from({ length: count }, (_, i) => ({
      name: `${prefix}__${String(i).padStart(3, '0')}.png`,
      data: buildNoisePng(800, 800, i + 1),
    }));
  }

  /**
   * 正常 - 同卷并行读页期间普通 API 与另一卷读页应该及时返回且全部页读取成功
   * 场景：私有根造多页 ZIP 卷（高熵 PNG 页）与另一单页卷；对多页卷并行发起全部页的读页请求，
   *       同一时刻请求普通 API（POST /api/volumes）与另一卷的单页
   * 预期：普通 API 200、另一卷单页 200 且在性能基线缩放的限定时间内完成；多页卷的全部页请求
   *       均 200 且字节与原条目一致
   * 覆盖：docs/卷管理.md「页取用」的读页调度——同卷多页并行读取、不同卷互不影响、读页阻塞
   *       操作在阻塞线程池执行（并行页请求期间普通 API 与另一卷不被阻塞）
   */
  test('正常 - 同卷并行读页期间普通 API 与另一卷读页应该及时返回且全部页读取成功', async ({
    request,
    perfBaseline,
  }) => {
    const priv = await createPrivateRoot(request, 'priv-volumes__page-read-burst');
    try {
      const entries = buildPageBurstEntries(priv.name, 12);
      priv.addZipVolume('burst', { entries });
      priv.addZipVolume('other');
      expect(await priv.sync()).toBe(2);
      const burst = await priv.resolveVolume('burst');
      const other = await priv.resolveVolume('other');

      const started = Date.now();
      const pageReads = entries.map((_, i) =>
        request.get(`${BASE_URL}/api/volumes/${burst.id}/pages/${i}`),
      );
      const apiProbe = request.post(`${BASE_URL}/api/volumes`, { data: {} });
      const otherProbe = request.get(`${BASE_URL}/api/volumes/${other.id}/pages/0`);

      const [apiRes, otherRes] = await Promise.all([apiProbe, otherProbe]);
      const probeMs = Date.now() - started;
      const limitMs = scaleMs(2000, perfBaseline);
      expect(apiRes.ok(), '并行读页期间普通 API 应成功').toBeTruthy();
      expect(otherRes.status(), '并行读页期间另一卷读页应成功').toBe(200);
      expect(
        probeMs,
        `并行读页期间普通 API 与另一卷读页应在限定时间内返回（上限 ${limitMs}ms，实测 ${probeMs}ms）`,
      ).toBeLessThan(limitMs);

      const responses = await Promise.all(pageReads);
      for (let i = 0; i < entries.length; i++) {
        const res = responses[i]!;
        expect(res.status(), `页 ${i} 应返回 200`).toBe(200);
        expect(
          Buffer.compare(await res.body(), entries[i]!.data),
          `页 ${i} 字节应与原条目一致`,
        ).toBe(0);
      }
    } finally {
      await cleanupPrivateRoot(request, priv);
    }
  });

  /**
   * 异常 - 同卷并行读页含越界页时应该仅越界页返回 400 且卷不落失败位
   * 场景：私有根造 4 页 ZIP 卷；并行请求全部合法页与越界页（页号 99）
   * 预期：合法页均 200 且字节一致；越界页 400 且正文为统一错误 JSON；卷失败位保持为 0
   * 覆盖：docs/卷管理.md「页取用」与「打开与缓存口径」——页号越界属参数错误、原样透传不落位；
   *       并行读页互不影响，单条参数错误不影响其余页读取
   */
  test('异常 - 同卷并行读页含越界页时应该仅越界页返回 400 且卷不落失败位', async ({ request }) => {
    const priv = await createPrivateRoot(request, 'priv-volumes__page-read-out-of-range');
    try {
      const entries = buildPageBurstEntries(priv.name, 4);
      priv.addZipVolume('pages', { entries });
      expect(await priv.sync()).toBe(1);
      const vol = await priv.resolveVolume('pages');

      const responses = await Promise.all([
        ...entries.map((_, i) =>
          request.get(`${BASE_URL}/api/volumes/${vol.id}/pages/${i}`),
        ),
        request.get(`${BASE_URL}/api/volumes/${vol.id}/pages/99`),
      ]);

      for (let i = 0; i < entries.length; i++) {
        const res = responses[i]!;
        expect(res.status(), `页 ${i} 应返回 200`).toBe(200);
        expect(
          Buffer.compare(await res.body(), entries[i]!.data),
          `页 ${i} 字节应与原条目一致`,
        ).toBe(0);
      }
      const outOfRange = responses[entries.length]!;
      expect(outOfRange.status(), '越界页应返回 400').toBe(400);
      const body = (await outOfRange.json()) as { error?: string };
      expect(typeof body.error, '越界响应应为统一错误 JSON').toBe('string');

      const row = dbVolumeRowOf(priv.rootId, vol.id);
      expect(row.failureMask, '越界页属参数错误、不落失败位').toBe(0);
    } finally {
      await cleanupPrivateRoot(request, priv);
    }
  });
});

// ---------------------------------------------------------------------------
// 卷服务行为：阻塞点隔离（缩略图按需生成、重新索引首图验证、重置清空缩略图、缓存目录设置、
// 识别预处理）
// ---------------------------------------------------------------------------

test.describe('Volume Blocking Isolation', () => {
  test.afterAll(async ({ request }) => {
    await cleanupAllPrivateRoots(request);
    await assertNoStrayRoots(request);
  });

  /**
   * 在私有根下创建 `count` 个单页噪声图 ZIP 卷（高熵大图使封面生成 / 首图验证成本可感知），
   * 扫描入库并返回解析后的卷 id 列表。
   */
  async function addNoiseVolumeIds(priv: PrivateRoot, count: number): Promise<number[]> {
    for (let i = 0; i < count; i++) {
      priv.addZipVolume(`noise${i}`, {
        entries: [{ name: `${priv.name}__noise${i}.png`, data: buildNoisePng(800, 800, i + 1) }],
      });
    }
    expect(await priv.sync()).toBe(count);
    const ids: number[] = [];
    for (let i = 0; i < count; i++) {
      ids.push((await priv.resolveVolume(`noise${i}`)).id);
    }
    return ids;
  }

  /**
   * 正常 - 多卷未生成缩略图并发请求封面期间普通 API 应该及时返回且封面均为有效 JPEG
   * 场景：私有根造 12 个单页噪声大图 ZIP 卷（均无缩略图，按需生成耗时可感知）；并发请求各卷封面
   *       `GET /api/volumes/:id/thumbnails/0`，同时请求 `POST /api/volumes` 与 `GET /api/volumes/:id`
   * 预期：列表与详情在性能基线缩放的时限内返回（200）；各卷封面均 200 且为有效 JPEG（SOI 魔数 +
   *       可解析尺寸）、缩略图文件落盘 `<data-dir>/thumbnails/<id>/0.jpg`
   * 覆盖：docs/卷管理.md「缩略图」——缩略图按需生成的阻塞操作（读取、解码、缩放、编码、写盘）在
   *       阻塞线程池执行，不占用异步执行线程
   */
  test('正常 - 多卷未生成缩略图并发请求封面期间普通 API 应该及时返回且封面均为有效 JPEG', async ({
    request,
    perfBaseline,
  }) => {
    const priv = await createPrivateRoot(request, 'priv-volumes__thumb-blocking');
    try {
      const ids = await addNoiseVolumeIds(priv, 12);
      for (const id of ids) {
        expect(fs.existsSync(thumbFileOf(id)), `前置：卷 ${id} 不应已有缩略图`).toBe(false);
      }

      const thumbReads = ids.map((id) =>
        request.get(`${BASE_URL}/api/volumes/${id}/thumbnails/0`),
      );
      const started = Date.now();
      const [listRes, detailRes] = await Promise.all([
        request.post(`${BASE_URL}/api/volumes`, { data: {} }),
        request.get(`${BASE_URL}/api/volumes/${ids[0]}`),
      ]);
      const probeMs = Date.now() - started;
      const limitMs = scaleMs(2000, perfBaseline);
      expect(listRes.ok(), '并发生成缩略图期间列表 API 应成功').toBeTruthy();
      expect(detailRes.status(), '并发生成缩略图期间详情 API 应成功').toBe(200);
      expect(
        probeMs,
        `并发生成缩略图期间列表与详情应在限定时间内返回（上限 ${limitMs}ms，实测 ${probeMs}ms）`,
      ).toBeLessThan(limitMs);

      const responses = await Promise.all(thumbReads);
      for (let i = 0; i < ids.length; i++) {
        const res = responses[i]!;
        expect(res.status(), `卷 ${ids[i]} 封面应返回 200`).toBe(200);
        const body = await res.body();
        expect(body.length, `卷 ${ids[i]} 封面应非空`).toBeGreaterThan(0);
        expect(body[0] === 0xff && body[1] === 0xd8, `卷 ${ids[i]} 封面应为 JPEG（SOI 魔数）`).toBe(
          true,
        );
        const dims = jpegSize(body);
        expect(dims.width, `卷 ${ids[i]} 封面应可解析宽高`).toBeGreaterThan(0);
        expect(dims.height).toBeGreaterThan(0);
        expect(fs.existsSync(thumbFileOf(ids[i]!)), `卷 ${ids[i]} 缩略图应落盘`).toBe(true);
      }
    } finally {
      await cleanupPrivateRoot(request, priv);
    }
  });

  /**
   * 正常 - 并发重新索引首图验证期间普通 API 应该及时返回且重新索引成功
   * 场景：私有根造 8 个单页噪声大图 ZIP 卷；并发调用各卷 `POST /api/volumes/:id/reindex`
   *       （探测 + 读取解码首图），同时请求 `POST /api/volumes` 与 `GET /api/volumes/:id`
   * 预期：列表与详情在性能基线缩放的时限内返回（200）；各卷重新索引均成功（ok=true、
   *       indexed=true、failed=false、页数 1）
   * 覆盖：docs/卷管理.md「失败卷的重新索引」——重新索引的首图验证阻塞操作在阻塞线程池执行，
   *       不占用异步执行线程
   */
  test('正常 - 并发重新索引首图验证期间普通 API 应该及时返回且重新索引成功', async ({
    request,
    perfBaseline,
  }) => {
    const priv = await createPrivateRoot(request, 'priv-volumes__reindex-blocking');
    try {
      const ids = await addNoiseVolumeIds(priv, 8);

      const reindexes = ids.map((id) =>
        request.post(`${BASE_URL}/api/volumes/${id}/reindex`),
      );
      const started = Date.now();
      const [listRes, detailRes] = await Promise.all([
        request.post(`${BASE_URL}/api/volumes`, { data: {} }),
        request.get(`${BASE_URL}/api/volumes/${ids[0]}`),
      ]);
      const probeMs = Date.now() - started;
      const limitMs = scaleMs(2000, perfBaseline);
      expect(listRes.ok(), '并发重新索引期间列表 API 应成功').toBeTruthy();
      expect(detailRes.status(), '并发重新索引期间详情 API 应成功').toBe(200);
      expect(
        probeMs,
        `并发重新索引期间列表与详情应在限定时间内返回（上限 ${limitMs}ms，实测 ${probeMs}ms）`,
      ).toBeLessThan(limitMs);

      const responses = await Promise.all(reindexes);
      for (let i = 0; i < ids.length; i++) {
        const res = responses[i]!;
        expect(res.ok(), `卷 ${ids[i]} 重新索引请求应返回 200`).toBeTruthy();
        const body = (await res.json()) as {
          ok: boolean;
          volume?: { id: number; page_count: number; indexed: boolean; failed: boolean };
        };
        expect(body.ok, `卷 ${ids[i]} 探测与首图验证应通过`).toBe(true);
        expect(body.volume?.id).toBe(ids[i]);
        expect(body.volume?.indexed).toBe(true);
        expect(body.volume?.failed).toBe(false);
        expect(body.volume?.page_count).toBe(1);
      }
    } finally {
      await cleanupPrivateRoot(request, priv);
    }
  });

  /**
   * 正常 - 重置清空缩略图期间普通 API 应该及时返回且缩略图目录被清空
   * 场景：私有根造 4 个单页噪声大图 ZIP 卷并生成缩略图落盘；并发发起重置（仅清缩略图）与列表探测
   * 预期：列表在性能基线缩放的时限内返回（200）；重置成功；各卷缩略图子目录被清除、
   *       缩略图根目录保留
   * 覆盖：docs/卷管理.md「卷的变更事件」重置处理方——清空缩略图目录的同步文件系统操作在阻塞执行
   *       上下文中执行，不占用异步执行线程
   */
  test('正常 - 重置清空缩略图期间普通 API 应该及时返回且缩略图目录被清空', async ({
    request,
    perfBaseline,
  }) => {
    const priv = await createPrivateRoot(request, 'priv-volumes__reset-thumb-blocking');
    try {
      const ids = await addNoiseVolumeIds(priv, 4);
      for (const id of ids) {
        const res = await request.get(`${BASE_URL}/api/volumes/${id}/thumbnails/0`);
        expect(res.status(), `前置：卷 ${id} 缩略图应生成`).toBe(200);
        expect(fs.existsSync(thumbFileOf(id)), `前置：卷 ${id} 缩略图应落盘`).toBe(true);
      }

      const resetPromise = request.post(`${BASE_URL}/api/reset`, {
        data: { clear_index: false, clear_labels: false, clear_thumbnails: true },
      });
      const started = Date.now();
      const listRes = await request.post(`${BASE_URL}/api/volumes`, { data: {} });
      const probeMs = Date.now() - started;
      const limitMs = scaleMs(2000, perfBaseline);
      expect(listRes.ok(), '重置清空缩略图期间列表 API 应成功').toBeTruthy();
      expect(
        probeMs,
        `重置清空缩略图期间列表应在限定时间内返回（上限 ${limitMs}ms，实测 ${probeMs}ms）`,
      ).toBeLessThan(limitMs);

      const resetRes = await resetPromise;
      expect(resetRes.ok(), '重置请求应成功').toBeTruthy();
      for (const id of ids) {
        expect(fs.existsSync(thumbDirOf(id)), `重置后卷 ${id} 缩略图目录应被清空`).toBe(false);
      }
      expect(fs.existsSync(join(DATA_DIR, 'thumbnails')), '缩略图根目录应保留').toBe(true);
    } finally {
      await cleanupPrivateRoot(request, priv);
    }
  });

  /**
   * 正常 - 修改缓存目录设置期间普通 API 应该及时返回且设置写入成功
   * 场景：并发发起 `PATCH /api/settings` 修改 `compression_cache.cache_dir`（缓存目录校验与目标目录
   *       刷新含同步文件系统 / 同步数据库操作）与列表探测
   * 预期：列表在性能基线缩放的时限内返回（200）；设置写入成功且读回值等于新目录
   * 覆盖：docs/大型压缩包图片缓存.md「缓存目录与更换」——设置应用的阻塞操作在阻塞线程池执行，
   *       不占用异步执行线程
   */
  test('正常 - 修改缓存目录设置期间普通 API 应该及时返回且设置生效', async ({
    request,
    perfBaseline,
  }) => {
    const original = await readSettings(request);
    const cacheDir = join(DATA_DIR, 'cache-dirs', 'settings-blocking');
    fs.rmSync(cacheDir, { recursive: true, force: true });
    fs.mkdirSync(cacheDir, { recursive: true });
    try {
      const patchPromise = request.patch(`${BASE_URL}/api/settings`, {
        data: { 'compression_cache.cache_dir': cacheDir },
      });
      const started = Date.now();
      const listRes = await request.post(`${BASE_URL}/api/volumes`, { data: {} });
      const probeMs = Date.now() - started;
      const limitMs = scaleMs(2000, perfBaseline);
      expect(listRes.ok(), '修改缓存目录设置期间列表 API 应成功').toBeTruthy();
      expect(
        probeMs,
        `修改缓存目录设置期间列表应在限定时间内返回（上限 ${limitMs}ms，实测 ${probeMs}ms）`,
      ).toBeLessThan(limitMs);

      const patchRes = await patchPromise;
      expect(patchRes.ok(), '缓存目录设置应写入成功').toBeTruthy();
      const values = (await (
        await request.get(`${BASE_URL}/api/settings`)
      ).json()) as Record<string, string>;
      expect(values['compression_cache.cache_dir']).toBe(cacheDir);
    } finally {
      await request.patch(`${BASE_URL}/api/settings`, {
        data: { 'compression_cache.cache_dir': original['compression_cache.cache_dir'] ?? '' },
      });
      fs.rmSync(cacheDir, { recursive: true, force: true });
    }
  });

  /**
   * 正常 - 并发识别预处理期间普通 API 应该及时返回
   * 场景：并发提交 4 个高熵大图（800×800 噪声 PNG）到 `POST /api/recognition`
   * 预期：列表在性能基线缩放的时限内返回（200）；识别响应均为成功或引擎不可用降级（200 / 503）
   * 覆盖：docs/自动翻译.md「识别内置管线」——预处理（解码 / 缩放 / 归一化）在阻塞线程池执行，
   *       不占用异步执行线程
   */
  test('正常 - 并发识别预处理期间普通 API 应该及时返回', async ({ request, perfBaseline }) => {
    const png = buildNoisePng(800, 800, 21);
    const recognitions = Array.from({ length: 4 }, () =>
      request.post(`${BASE_URL}/api/recognition`, {
        data: png,
        headers: { 'Content-Type': 'application/octet-stream' },
      }),
    );
    const started = Date.now();
    const listRes = await request.post(`${BASE_URL}/api/volumes`, { data: {} });
    const probeMs = Date.now() - started;
    const limitMs = scaleMs(2000, perfBaseline);
    expect(listRes.ok(), '并发识别期间列表 API 应成功').toBeTruthy();
    expect(
      probeMs,
      `并发识别期间列表应在限定时间内返回（上限 ${limitMs}ms，实测 ${probeMs}ms）`,
    ).toBeLessThan(limitMs);

    const responses = await Promise.all(recognitions);
    for (const res of responses) {
      expect(
        [200, 503],
        `识别响应应为成功（200）或引擎不可用降级（503），实际 ${res.status()}`,
      ).toContain(res.status());
    }
  });
});
