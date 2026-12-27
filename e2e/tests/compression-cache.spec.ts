/**
 * Copyright 2026 Arayuz
 * SPDX-License-Identifier: AGPL-3.0-only
 */

/**
 * 压缩包图片缓存 e2e
 *
 * 覆盖功能域：大型压缩包图片缓存（读取决策、解压任务、读取重试、失效清理）
 *
 * 关键点：
 * - 读取阈值取设置下限 1 MiB：大卷以高熵 PNG 撑过阈值，小卷低于阈值
 * - 缓存目录位于库根之外，由用例自建自删；设置改动在 finally 恢复
 * - 解压任务经 /api/tasks/query 按 volume_id 标签取用，不依赖任务列表位置
 * - 解压成功完成的任务进度为 1（progress === 1），失败任务保持已上报进度 0
 * - 前端重试：单页经 SmartImage 的 202 轮询重取、行填充经 RowFillMode 的 202 重试
 * - 前置：共享组根由 `ensureSharedRoots` 自愈注册；本文件全部卷为私有根自造并在用例内清理
 */
import { existsSync, mkdirSync, readdirSync, realpathSync, rmSync, writeFileSync } from 'fs';
import { join, resolve } from 'path';
import {
  test,
  expect,
  BASE_URL,
  DATA_DIR,
  PRIVATE_ROOTS_BASE,
  createPrivateRoot,
  cleanupPrivateRoot,
  cleanupAllPrivateRoots,
  assertNoStrayRoots,
  ensureSharedRoots,
  openVolumeInReader,
  seedSettings,
  waitImageLoaded,
  readCompressionCacheRows,
  type APIRequestContext,
  type CompressionCacheDbRow,
} from '../fixtures';
import { buildNoisePng, buildPng, buildStoredZip } from '../fixtures/data/builders';

const DB_PATH = join(DATA_DIR, 'db', 'jiance.db');

/** 读取阈值的最小合法值（1 MiB）：大卷体积须超过它、小卷低于它。 */
const THRESHOLD = 1024 * 1024;

/** 缓存目录基底：与私有根同级（库根之外），用例自建自删。 */
const CACHE_DIRS_BASE = resolve(PRIVATE_ROOTS_BASE, '..', 'cache-dirs');

// --------------------------- 设置 ---------------------------

/** 读取全部可见设置值。 */
async function readSettings(request: APIRequestContext): Promise<Record<string, string>> {
  const res = await request.get(`${BASE_URL}/api/settings`);
  expect(res.ok()).toBeTruthy();
  return (await res.json()) as Record<string, string>;
}

/** PATCH 设置并断言写入成功。 */
async function patchSettings(
  request: APIRequestContext,
  data: Record<string, string>,
): Promise<void> {
  const res = await request.patch(`${BASE_URL}/api/settings`, { data });
  expect(res.ok(), `设置写入失败：${JSON.stringify(data)}`).toBeTruthy();
}

/** 恢复给定键到用例开始前的值。 */
async function restoreSettings(
  request: APIRequestContext,
  original: Record<string, string>,
  keys: readonly string[],
): Promise<void> {
  const data: Record<string, string> = {};
  for (const key of keys) data[key] = original[key]!;
  await patchSettings(request, data);
}

// --------------------------- 缓存目录 ---------------------------

/** 创建（并清空）一个缓存目录；返回绝对路径。 */
function createCacheDir(name: string): string {
  const dir = join(CACHE_DIRS_BASE, name);
  rmSync(dir, { recursive: true, force: true });
  mkdirSync(dir, { recursive: true });
  return dir;
}

/** 删除缓存目录（幂等）。 */
function removeCacheDir(dir: string): void {
  rmSync(dir, { recursive: true, force: true });
}

// --------------------------- 任务 ---------------------------

interface TaskJson {
  task_id: string;
  task_type: string;
  display_name: string;
  status: string;
  progress: number;
  failure_reason: string | null;
  tags: Record<string, string>;
  details?: unknown;
}

/** 任务列表查询。 */
async function queryTasks(
  request: APIRequestContext,
  query: Record<string, unknown>,
): Promise<TaskJson[]> {
  const res = await request.post(`${BASE_URL}/api/tasks/query`, { data: query });
  expect(res.ok()).toBeTruthy();
  return (await res.json()) as TaskJson[];
}

/** 指定卷的解压任务（按类型与 volume_id 标签过滤）。 */
function volumeTasks(request: APIRequestContext, volumeId: number): Promise<TaskJson[]> {
  return queryTasks(request, {
    task_type: 'decompression',
    tags: { volume_id: String(volumeId) },
  });
}

/** 单任务查询。 */
async function getTask(request: APIRequestContext, taskId: string): Promise<TaskJson> {
  const res = await request.get(`${BASE_URL}/api/tasks/${taskId}`);
  expect(res.ok()).toBeTruthy();
  return (await res.json()) as TaskJson;
}

/** 轮询直到任务终止，返回最终视图。 */
async function waitTask(request: APIRequestContext, taskId: string): Promise<TaskJson> {
  const deadline = Date.now() + 30_000;
  for (;;) {
    const task = await getTask(request, taskId);
    if (task.status === 'succeeded' || task.status === 'failed') return task;
    if (Date.now() > deadline) throw new Error(`等待任务 ${taskId} 结束超时`);
    await new Promise((r) => setTimeout(r, 100));
  }
}

// --------------------------- 卷读取 ---------------------------

interface PageRead {
  status: number;
  body: Buffer;
  taskId?: string;
}

/** 读一页：202 时解析任务 id。 */
async function readPage(
  request: APIRequestContext,
  volumeId: number,
  page: number,
): Promise<PageRead> {
  const res = await request.get(`${BASE_URL}/api/volumes/${volumeId}/pages/${page}`);
  const body = await res.body();
  if (res.status() === 202) {
    return { status: 202, body, taskId: (JSON.parse(body.toString()) as { task_id: string }).task_id };
  }
  return { status: res.status(), body };
}

// --------------------------- 卷数据 ---------------------------

/** 大卷条目：一张高熵大图（撑过 1 MiB 阈值）+ 若干小图；页序按 natord，big 在前。 */
function buildLargeZipEntries(prefix: string, smallPages = 2): Array<{ name: string; data: Buffer }> {
  return [
    { name: `${prefix}__big.png`, data: buildNoisePng(800, 800, 7) },
    ...Array.from({ length: smallPages }, (_, i) => ({
      name: `${prefix}__p${String(i + 1).padStart(2, '0')}.png`,
      data: buildPng(100, 150, [20 + i * 30, 120, 200]),
    })),
  ];
}

// --------------------------- 账目 ---------------------------

/** 直读指定卷的缓存账目行；数据库暂不可读时返回 null（由调用方重试或断言）。 */
function cacheRows(volumeId: number): CompressionCacheDbRow[] | null {
  return readCompressionCacheRows(DB_PATH, volumeId);
}

/** 轮询直到条件成立。 */
async function waitUntil(
  what: string,
  probe: () => boolean | Promise<boolean>,
  timeoutMs = 15_000,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await probe()) return;
    await new Promise((r) => setTimeout(r, 200));
  }
  throw new Error(`等待超时：${what}`);
}

// 共享数据基线自愈：任何前序用例删光库根后，本文件用例开始前重建共享组根
test.beforeAll(async ({ request }) => {
  await ensureSharedRoots(request);
});

test.afterAll(async ({ request }) => {
  await cleanupAllPrivateRoots(request);
  await assertNoStrayRoots(request);
});

test.describe('缓存读取决策', () => {
  /**
   * 正常 - 缓存功能停用时大卷读页应该直读原包且不创建解压任务
   * 场景：缓存目录为空（功能停用）、读取阈值调到下限，读取体积超过阈值的大卷首页
   * 预期：200 且字节为包内原图；该卷无解压任务
   * 覆盖：docs/大型压缩包图片缓存.md「缓存目录为空（功能停用）→ 读原包」
   */
  test('正常 - 缓存功能停用时大卷读页应该直读原包且不创建解压任务', async ({ request }) => {
    const original = await readSettings(request);
    const priv = await createPrivateRoot(request, 'priv-compression-cache__disabled');
    try {
      await patchSettings(request, {
        'compression_cache.cache_dir': '',
        'compression_cache.threshold': String(THRESHOLD),
      });
      const entries = buildLargeZipEntries(priv.name);
      priv.addZipVolume('big', { entries });
      expect(await priv.sync()).toBe(1);
      const vol = await priv.resolveVolume('big');

      const read = await readPage(request, vol.id, 0);
      expect(read.status).toBe(200);
      expect(Buffer.compare(read.body, entries[0]!.data), '应返回原包字节').toBe(0);
      expect(await volumeTasks(request, vol.id)).toEqual([]);
    } finally {
      await restoreSettings(request, original, ['compression_cache.cache_dir', 'compression_cache.threshold']);
      await cleanupPrivateRoot(request, priv);
    }
  });

  /**
   * 正常 - 未达读取阈值时读页应该直读原包且不创建解压任务
   * 场景：缓存目录已配置，读取低于 1 MiB 阈值的小 zip 卷首页
   * 预期：200；该卷无解压任务（阈值判定不查账目）
   * 覆盖：docs/大型压缩包图片缓存.md「size_bytes 小于读取阈值 → 读原包」
   */
  test('正常 - 未达读取阈值时读页应该直读原包且不创建解压任务', async ({ request }) => {
    const original = await readSettings(request);
    const cacheDir = createCacheDir('threshold');
    const priv = await createPrivateRoot(request, 'priv-compression-cache__threshold');
    try {
      await patchSettings(request, {
        'compression_cache.cache_dir': cacheDir,
        'compression_cache.threshold': String(THRESHOLD),
      });
      priv.addZipVolume('small');
      expect(await priv.sync()).toBe(1);
      const vol = await priv.resolveVolume('small');

      const read = await readPage(request, vol.id, 0);
      expect(read.status).toBe(200);
      expect(await volumeTasks(request, vol.id)).toEqual([]);
    } finally {
      await restoreSettings(request, original, ['compression_cache.cache_dir', 'compression_cache.threshold']);
      await cleanupPrivateRoot(request, priv);
      removeCacheDir(cacheDir);
    }
  });

  /**
   * 正常 - folder 卷在缓存启用时读页应该直读原包且不创建解压任务
   * 场景：缓存目录已配置、阈值调到下限，读取 folder 卷首页
   * 预期：200；无解压任务（folder 卷不进入资格判定）
   * 覆盖：docs/大型压缩包图片缓存.md「folder 卷不调用 Decide / 不进入缓存」
   */
  test('正常 - folder 卷在缓存启用时读页应该直读原包且不创建解压任务', async ({ request }) => {
    const original = await readSettings(request);
    const cacheDir = createCacheDir('folder');
    const priv = await createPrivateRoot(request, 'priv-compression-cache__folder');
    try {
      await patchSettings(request, {
        'compression_cache.cache_dir': cacheDir,
        'compression_cache.threshold': String(THRESHOLD),
      });
      priv.addFolderVolume('v', { pages: 2 });
      expect(await priv.sync()).toBe(1);
      const vol = await priv.resolveVolume('v');

      const read = await readPage(request, vol.id, 0);
      expect(read.status).toBe(200);
      expect(await volumeTasks(request, vol.id)).toEqual([]);
    } finally {
      await restoreSettings(request, original, ['compression_cache.cache_dir', 'compression_cache.threshold']);
      await cleanupPrivateRoot(request, priv);
      removeCacheDir(cacheDir);
    }
  });

  /**
   * 正常 - 未索引卷在缓存启用时读页应该不创建解压任务
   * 场景：缓存目录已配置、阈值调到下限，读取探测失败的损坏大 zip 卷（保持未索引）
   * 预期：读页 500（打开失败落位）；无解压任务（未索引不发起解压）
   * 覆盖：docs/大型压缩包图片缓存.md「卷尚未完成索引时读取原包」
   */
  test('正常 - 未索引卷在缓存启用时读页应该不创建解压任务', async ({ request }) => {
    const original = await readSettings(request);
    const cacheDir = createCacheDir('unindexed');
    const priv = await createPrivateRoot(request, 'priv-compression-cache__unindexed');
    try {
      await patchSettings(request, {
        'compression_cache.cache_dir': cacheDir,
        'compression_cache.threshold': String(THRESHOLD),
      });
      // 损坏大 zip：扫描探测失败 → 保持未索引
      priv.addZipVolume('broken', { bytes: Buffer.alloc(THRESHOLD + 512 * 1024, 0x5a) });
      expect(await priv.sync()).toBe(1);
      const vol = await priv.resolveVolume('broken');

      const read = await readPage(request, vol.id, 0);
      expect(read.status).toBe(500);
      expect(await volumeTasks(request, vol.id)).toEqual([]);
    } finally {
      await restoreSettings(request, original, ['compression_cache.cache_dir', 'compression_cache.threshold']);
      await cleanupPrivateRoot(request, priv);
      removeCacheDir(cacheDir);
    }
  });

  /**
   * 正常 - 已索引卷未就绪时读页应该返回 202 且解压成功后可从缓存目录读页
   * 场景：缓存目录已配置，读取大卷首页（首次未就绪）
   * 预期：202 携带任务 id，任务类型 decompression、标签含 volume_id；任务成功后正式缓存目录与
   *       账目就绪，重试同一页 200 且字节一致；再次读页不新增任务（已就绪）
   * 覆盖：docs/大型压缩包图片缓存.md「创建解压任务并返回 202」「账目就绪时直接读缓存目录」
   */
  test('正常 - 已索引卷未就绪时读页应该返回 202 且解压成功后从缓存目录读页', async ({ request }) => {
    const original = await readSettings(request);
    const cacheDir = createCacheDir('decompress-success');
    const priv = await createPrivateRoot(request, 'priv-compression-cache__decompress-success');
    try {
      await patchSettings(request, {
        'compression_cache.cache_dir': cacheDir,
        'compression_cache.threshold': String(THRESHOLD),
      });
      const entries = buildLargeZipEntries(priv.name);
      priv.addZipVolume('big', { entries });
      expect(await priv.sync()).toBe(1);
      const vol = await priv.resolveVolume('big');

      const first = await readPage(request, vol.id, 0);
      expect(first.status, '未就绪首读应 202').toBe(202);
      expect(first.taskId).toBeTruthy();

      const tasks = await volumeTasks(request, vol.id);
      expect(tasks.map((t) => t.task_id)).toEqual([first.taskId]);
      expect(tasks[0]!.task_type).toBe('decompression');
      expect(tasks[0]!.display_name).toBe('解压');
      expect(tasks[0]!.tags).toEqual({ volume_id: String(vol.id) });

      const finalTask = await waitTask(request, first.taskId!);
      expect(finalTask.status).toBe('succeeded');
      expect(finalTask.progress, '解压成功任务进度应为 1').toBe(1);
      expect(finalTask.failure_reason, '成功任务无失败原因').toBeNull();

      // 正式目录与账目就绪（设置值经后端 canonicalize 后落账目）
      const volumeDir = join(realpathSync(cacheDir), String(vol.id));
      expect(existsSync(volumeDir), '解压成功后正式缓存目录应存在').toBe(true);
      expect(readdirSync(volumeDir).length).toBeGreaterThan(0);
      await waitUntil('解压成功后账目就绪', () => (cacheRows(vol.id)?.length ?? 0) > 0);
      const rows = cacheRows(vol.id);
      expect(rows, '解压成功后账目应可直读').not.toBeNull();
      expect(rows!.length).toBe(1);
      expect(rows![0]!.currentDir).toBe(volumeDir);

      const retry = await readPage(request, vol.id, 0);
      expect(retry.status, '任务成功后重试应读缓存').toBe(200);
      expect(Buffer.compare(retry.body, entries[0]!.data), '缓存读出的字节应与原图一致').toBe(0);

      const again = await readPage(request, vol.id, 0);
      expect(again.status).toBe(200);
      expect((await volumeTasks(request, vol.id)).length, '已就绪不新增任务').toBe(1);
    } finally {
      await restoreSettings(request, original, ['compression_cache.cache_dir', 'compression_cache.threshold']);
      await cleanupPrivateRoot(request, priv);
      removeCacheDir(cacheDir);
    }
  });

  /**
   * 正常 - 同卷并发未就绪读页应该复用同一个解压任务
   * 场景：缓存目录已配置，读大卷首页取得 202 后（任务仍在执行），并发读同卷其余页 8 次
   * 预期：全部返回 202 且任务 id 与首个任务相同；该卷解压任务始终只有 1 个
   * 覆盖：docs/大型压缩包图片缓存.md「同卷并发的未就绪请求复用同一未结束任务」
   */
  test('正常 - 同卷并发未就绪读页应该复用同一个解压任务', async ({ request }) => {
    const original = await readSettings(request);
    const cacheDir = createCacheDir('task-reuse');
    const priv = await createPrivateRoot(request, 'priv-compression-cache__task-reuse');
    try {
      await patchSettings(request, {
        'compression_cache.cache_dir': cacheDir,
        'compression_cache.threshold': String(THRESHOLD),
      });
      // 数千个条目使导出写文件持续一段时间，保证并发请求落在任务未结束的窗口内
      const slowEntries: Array<{ name: string; data: Buffer }> = [
        { name: `${priv.name}__slow_filler.png`, data: buildNoisePng(800, 800, 13) },
      ];
      for (let i = 0; i < 5000; i++) {
        slowEntries.push({
          name: `${priv.name}__slow_${String(i).padStart(4, '0')}.png`,
          data: buildPng(10, 10, [i % 256, (i * 7) % 256, (i * 13) % 256]),
        });
      }
      priv.addZipVolume('slow', { entries: slowEntries });
      expect(await priv.sync()).toBe(1);
      const vol = await priv.resolveVolume('slow');

      // 同时发出多个首次读页请求：它们几乎同时进入缓存决策，后到者在启停锁内看到未结束任务
      const concurrent = await Promise.all(
        Array.from({ length: 4 }, () => readPage(request, vol.id, 1)),
      );
      const accepted = concurrent.filter((r) => r.status === 202);
      expect(accepted.length, '并发请求应仍落在未就绪窗口内').toBeGreaterThanOrEqual(2);
      const taskIds = new Set(accepted.map((r) => r.taskId!));
      expect(taskIds.size, '并发请求应复用同一任务').toBe(1);
      expect((await volumeTasks(request, vol.id)).length, '同卷只应有一个解压任务').toBe(1);

      const finalTask = await waitTask(request, [...taskIds][0]!);
      expect(finalTask.status).toBe('succeeded');
      expect(finalTask.progress, '解压成功任务进度应为 1').toBe(1);
    } finally {
      await restoreSettings(request, original, ['compression_cache.cache_dir', 'compression_cache.threshold']);
      await cleanupPrivateRoot(request, priv);
      removeCacheDir(cacheDir);
    }
  });

  /**
   * 正常 - 缓存目录中的子目录图片应该按目录树纳入页集合并按自然序读取
   * 场景：压缩包条目全部位于子目录（1 / 2 / 10 命名的 3 张图 + 一张大图），解压落位后从缓存目录读页
   * 预期：页 0 / 1 / 2 分别为 1 / 2 / 10 命名的图片字节（子目录图片可读、natord 自然排序）
   * 覆盖：folder 读取按目录树建立页索引（缓存目录形态含子目录）
   */
  test('正常 - 缓存目录中的子目录图片应该按目录树纳入页集合并按自然序读取', async ({ request }) => {
    const original = await readSettings(request);
    const cacheDir = createCacheDir('subdir-pages');
    const priv = await createPrivateRoot(request, 'priv-compression-cache__subdir-pages');
    try {
      await patchSettings(request, {
        'compression_cache.cache_dir': cacheDir,
        'compression_cache.threshold': String(THRESHOLD),
      });
      const entries = [
        { name: `sub/${priv.name}__1.png`, data: buildPng(100, 150, [200, 10, 10]) },
        { name: `sub/${priv.name}__2.png`, data: buildPng(100, 150, [10, 200, 10]) },
        { name: `sub/${priv.name}__10.png`, data: buildPng(100, 150, [10, 10, 200]) },
        { name: `zz/${priv.name}__filler.png`, data: buildNoisePng(800, 800, 11) },
      ];
      priv.addZipVolume('subdir', { bytes: buildStoredZip(entries) });
      expect(await priv.sync()).toBe(1);
      const vol = await priv.resolveVolume('subdir');

      const first = await readPage(request, vol.id, 0);
      expect(first.status).toBe(202);
      const finalTask = await waitTask(request, first.taskId!);
      expect(finalTask.status).toBe('succeeded');
      expect(finalTask.progress, '解压成功任务进度应为 1').toBe(1);
      expect(existsSync(join(cacheDir, String(vol.id), 'sub')), '缓存目录应保留子目录结构').toBe(true);

      for (let page = 0; page < 3; page++) {
        const read = await readPage(request, vol.id, page);
        expect(read.status, `页 ${page} 应可读`).toBe(200);
        expect(Buffer.compare(read.body, entries[page]!.data), `页 ${page} 应为 natord 序第 ${page} 张`).toBe(0);
      }
    } finally {
      await restoreSettings(request, original, ['compression_cache.cache_dir', 'compression_cache.threshold']);
      await cleanupPrivateRoot(request, priv);
      removeCacheDir(cacheDir);
    }
  });
});

test.describe('批量取页重试', () => {
  /**
   * 正常 - 缓存未就绪时批量取页应该返回 202 并在解压任务成功后取回页
   * 场景：缓存目录已配置、阈值调到下限，同步大 zip 卷后以覆盖整卷的闭区间请求批量取页（首次未就绪）
   * 预期：首次 202 且携带任务标识（decompression 任务，标签含 volume_id）；任务成功后重试同一请求
   *       200，分帧页数等于请求区间页数、页号升序且正文恰好被完整消费
   * 覆盖：docs/卷管理.md「批量取用」的整批 202 重试；docs/大型压缩包图片缓存.md「创建解压任务并返回 202」
   */
  test('正常 - 缓存未就绪时批量取页应该返回 202 并在解压任务成功后取回页', async ({ request }) => {
    const original = await readSettings(request);
    const cacheDir = createCacheDir('batch-retry');
    const priv = await createPrivateRoot(request, 'priv-compression-cache__batch-retry');
    try {
      await patchSettings(request, {
        'compression_cache.cache_dir': cacheDir,
        'compression_cache.threshold': String(THRESHOLD),
      });
      const entries = buildLargeZipEntries(priv.name, 2);
      priv.addZipVolume('big', { entries });
      expect(await priv.sync()).toBe(1);
      const vol = await priv.resolveVolume('big');
      const batchUrl = `${BASE_URL}/api/volumes/${vol.id}/pages`;
      const range = { start: 0, end: entries.length - 1 };

      const first = await request.post(batchUrl, { data: range });
      expect(first.status(), '未就绪首读应 202').toBe(202);
      const firstBody = (await first.json()) as { task_id?: string };
      expect(firstBody.task_id).toBeTruthy();

      const tasks = await volumeTasks(request, vol.id);
      expect(tasks.map((t) => t.task_id)).toEqual([firstBody.task_id]);
      expect(tasks[0]!.task_type).toBe('decompression');
      expect(tasks[0]!.display_name).toBe('解压');
      expect(tasks[0]!.tags).toEqual({ volume_id: String(vol.id) });
      const finalTask = await waitTask(request, firstBody.task_id!);
      expect(finalTask.status).toBe('succeeded');
      expect(finalTask.progress, '解压成功任务进度应为 1').toBe(1);

      const retry = await request.post(batchUrl, { data: range });
      expect(retry.status(), '任务成功后重试应 200').toBe(200);
      const batch = await retry.body();
      // 分帧（小端）：u32 页数，随后逐页 u32 页号、u32 字节长度与原始字节
      const pageCount = batch.readUInt32LE(0);
      expect(pageCount, '分帧页数应等于请求区间页数').toBe(entries.length);
      let offset = 4;
      const pageIndexes: number[] = [];
      for (let i = 0; i < pageCount; i++) {
        pageIndexes.push(batch.readUInt32LE(offset));
        const length = batch.readUInt32LE(offset + 4);
        offset += 8 + length;
      }
      expect(pageIndexes, '帧按页号升序').toEqual(entries.map((_, i) => i));
      expect(offset, '分帧正文应恰好被完整消费').toBe(batch.length);
    } finally {
      await restoreSettings(request, original, ['compression_cache.cache_dir', 'compression_cache.threshold']);
      await cleanupPrivateRoot(request, priv);
      removeCacheDir(cacheDir);
    }
  });
});

test.describe('解压任务失败', () => {
  /**
   * 异常 - 解压任务文件读取失败时应该回传 failure_reason 并使卷不可用
   * 场景：大 zip 卷入库后原地替换为损坏字节（仍超过阈值），读页触发解压
   *   - 任务 failed，对外 JSON 的 failure_reason 非空、无内部 error 字段
   *   - 重试读页 500「已标记为不可用」，卷落位失败，且不重复创建任务
   * 覆盖：docs/任务系统.md 的 TaskVo failure_reason 形态；docs/大型压缩包图片缓存.md
   *       「file_read 失败回传，不回退直读原包、不自动重试」
   */
  test('异常 - 解压任务文件读取失败时应该回传 failure_reason 并使卷不可用', async ({ request }) => {
    const original = await readSettings(request);
    const cacheDir = createCacheDir('task-failure');
    const priv = await createPrivateRoot(request, 'priv-compression-cache__task-failure');
    try {
      await patchSettings(request, {
        'compression_cache.cache_dir': cacheDir,
        'compression_cache.threshold': String(THRESHOLD),
      });
      const entries = buildLargeZipEntries(priv.name);
      const zipPath = priv.addZipVolume('big', { entries });
      expect(await priv.sync()).toBe(1);
      const vol = await priv.resolveVolume('big');

      // 入库后替换为无法打开的损坏字节：卷记录仍是已索引，解压导出打开失败
      writeFileSync(zipPath, Buffer.alloc(THRESHOLD + 512 * 1024, 0x33));

      const first = await readPage(request, vol.id, 0);
      expect(first.status).toBe(202);
      const finalTask = await waitTask(request, first.taskId!);
      expect(finalTask.status).toBe('failed');
      expect(finalTask.progress, '失败任务保持已上报进度 0').toBe(0);
      expect(typeof finalTask.failure_reason, '失败任务 failure_reason 应为字符串').toBe('string');
      expect(finalTask.failure_reason!.length).toBeGreaterThan(0);
      expect(finalTask).not.toHaveProperty('error');

      const retry = await readPage(request, vol.id, 0);
      expect(retry.status, 'file_read 失败回传后卷不可用').toBe(500);
      expect((JSON.parse(retry.body.toString()) as { error: string }).error).toContain('已标记为不可用');

      const list = await request.post(`${BASE_URL}/api/volumes`, { data: { root: priv.rootId, per_page: 200 } });
      const rows = (await list.json()) as { items: Array<{ id: number; failed: boolean }> };
      expect(rows.items.find((v) => v.id === vol.id)!.failed, '卷应落位失败').toBe(true);
      expect((await volumeTasks(request, vol.id)).length, '失败后不重复建任务').toBe(1);
    } finally {
      await restoreSettings(request, original, ['compression_cache.cache_dir', 'compression_cache.threshold']);
      await cleanupPrivateRoot(request, priv);
      removeCacheDir(cacheDir);
    }
  });
});

test.describe('缓存失效清理', () => {
  /**
   * 正常 - 内容变化重扫后应该移除缓存账目与目录
   * 场景：大卷解压落位后原地改写压缩包内容并完整重扫（内容变更事件）
   * 预期：账目行与正式缓存目录被清除；再次读页重新返回 202（重新解压）
   * 覆盖：docs/大型压缩包图片缓存.md「原包内容变化 → 停止任务、删除目录、账目移除」
   */
  test('正常 - 内容变化重扫后应该移除缓存账目与目录', async ({ request }) => {
    const original = await readSettings(request);
    const cacheDir = createCacheDir('invalidate-content');
    const priv = await createPrivateRoot(request, 'priv-compression-cache__invalidate-content');
    try {
      await patchSettings(request, {
        'compression_cache.cache_dir': cacheDir,
        'compression_cache.threshold': String(THRESHOLD),
      });
      const entries = buildLargeZipEntries(priv.name);
      const zipPath = priv.addZipVolume('big', { entries });
      expect(await priv.sync()).toBe(1);
      const vol = await priv.resolveVolume('big');

      const first = await readPage(request, vol.id, 0);
      expect(first.status).toBe(202);
      const finalTask = await waitTask(request, first.taskId!);
      expect(finalTask.status).toBe('succeeded');
      expect(finalTask.progress, '解压成功任务进度应为 1').toBe(1);
      const volumeDir = join(cacheDir, String(vol.id));
      await waitUntil('内容变化前账目就绪', () => (cacheRows(vol.id)?.length ?? 0) > 0);
      const beforeRows = cacheRows(vol.id);
      expect(beforeRows, '内容变化前账目应可直读').not.toBeNull();
      expect(beforeRows!.length).toBe(1);
      expect(existsSync(volumeDir)).toBe(true);

      // 原地改写内容（新增一个条目 → 指纹变化）并完整重扫
      writeFileSync(
        zipPath,
        buildStoredZip([...entries, { name: `${priv.name}__extra.png`, data: buildPng(80, 80, [1, 2, 3]) }]),
      );
      expect(await priv.sync()).toBeGreaterThanOrEqual(1);
      await waitUntil('内容变化后账目被移除', () => cacheRows(vol.id)?.length === 0);
      await waitUntil('内容变化后缓存目录被移除', () => !existsSync(volumeDir));

      const reread = await readPage(request, vol.id, 0);
      expect(reread.status, '账目移除后再读应重新发起解压').toBe(202);
      await waitTask(request, reread.taskId!);
    } finally {
      await restoreSettings(request, original, ['compression_cache.cache_dir', 'compression_cache.threshold']);
      await cleanupPrivateRoot(request, priv);
      removeCacheDir(cacheDir);
    }
  });

  /**
   * 正常 - 删卷重扫后应该移除缓存账目与目录
   * 场景：大卷解压落位后删除压缩包文件并完整重扫（删卷事件）
   * 预期：卷被删除，账目行与正式缓存目录被清除
   * 覆盖：docs/大型压缩包图片缓存.md「卷删除 → 停止任务、删除目录、账目移除」
   */
  test('正常 - 删卷重扫后应该移除缓存账目与目录', async ({ request }) => {
    const original = await readSettings(request);
    const cacheDir = createCacheDir('invalidate-removed');
    const priv = await createPrivateRoot(request, 'priv-compression-cache__invalidate-removed');
    try {
      await patchSettings(request, {
        'compression_cache.cache_dir': cacheDir,
        'compression_cache.threshold': String(THRESHOLD),
      });
      const entries = buildLargeZipEntries(priv.name);
      const zipPath = priv.addZipVolume('big', { entries });
      expect(await priv.sync()).toBe(1);
      const vol = await priv.resolveVolume('big');

      const first = await readPage(request, vol.id, 0);
      expect(first.status).toBe(202);
      const finalTask = await waitTask(request, first.taskId!);
      expect(finalTask.status).toBe('succeeded');
      expect(finalTask.progress, '解压成功任务进度应为 1').toBe(1);
      const volumeDir = join(cacheDir, String(vol.id));
      await waitUntil('删卷前账目就绪', () => (cacheRows(vol.id)?.length ?? 0) > 0);
      const beforeRows = cacheRows(vol.id);
      expect(beforeRows, '删卷前账目应可直读').not.toBeNull();
      expect(beforeRows!.length).toBe(1);

      // 卷已从磁盘消失，不能再等「本根卷数达标」：直接触发扫描
      rmSync(zipPath, { force: true });
      const scan = await request.post(`${BASE_URL}/api/library-roots/scan`, { data: { mode: 'complete' } });
      expect(scan.ok()).toBeTruthy();
      await waitUntil('删卷后账目被移除', () => cacheRows(vol.id)?.length === 0);
      await waitUntil('删卷后缓存目录被移除', () => !existsSync(volumeDir));
    } finally {
      await restoreSettings(request, original, ['compression_cache.cache_dir', 'compression_cache.threshold']);
      await cleanupPrivateRoot(request, priv);
      removeCacheDir(cacheDir);
    }
  });
});

test.describe('前端读取重试', () => {
  /**
   * 正常 - 阅读器在页面读取返回 202 后应该等待解压任务并显示图片
   * 场景：缓存目录已配置，阅读器打开大卷首页（页面请求首次返回 202）
   * 预期：页面请求出现 202，随后图片组件进入 static/ready 且 <img> 实际加载成功
   * 覆盖：SmartImage 的 202 → waitForTask → 重新取图链路
   */
  test('正常 - 阅读器在页面读取返回 202 后应该等待解压任务并显示图片', async ({ page, request }) => {
    const original = await readSettings(request);
    const cacheDir = createCacheDir('reader-page-retry');
    const priv = await createPrivateRoot(request, 'priv-compression-cache__reader-page-retry');
    try {
      await patchSettings(request, {
        'compression_cache.cache_dir': cacheDir,
        'compression_cache.threshold': String(THRESHOLD),
      });
      priv.addZipVolume('readerbig', { entries: buildLargeZipEntries(priv.name, 3) });
      expect(await priv.sync()).toBe(1);
      const vol = await priv.resolveVolume('readerbig');

      const accepted = page.waitForResponse(
        (r) =>
          r.url().includes(`/api/volumes/${vol.id}/pages/`) &&
          r.request().method() === 'GET' &&
          r.status() === 202,
        { timeout: 15_000 },
      );
      await openVolumeInReader(page, vol.id, 'readerbig');
      await accepted;

      const ready = page.locator('[data-testid="smart-image"][data-kind="static"][data-load-state="ready"]');
      await expect(ready.first(), '等待解压任务后图片应就绪').toBeVisible({ timeout: 15_000 });
      const img = ready.first().locator('img').first();
      expect(await waitImageLoaded(img), '图片应实际加载成功').toBe(true);

      const tasks = await volumeTasks(request, vol.id);
      expect(tasks.length, '大卷应只创建一个解压任务').toBe(1);
      const finalTask = await waitTask(request, tasks[0]!.task_id);
      expect(finalTask.status).toBe('succeeded');
      expect(finalTask.progress, '解压成功任务进度应为 1').toBe(1);
    } finally {
      await restoreSettings(request, original, ['compression_cache.cache_dir', 'compression_cache.threshold']);
      await cleanupPrivateRoot(request, priv);
      removeCacheDir(cacheDir);
    }
  });

  /**
   * 正常 - 行填充模式在批量取页返回 202 后应该等待解压任务并渲染行
   * 场景：预置显示模式 row_fill 后打开大卷（批量取页首次返回 202）
   * 预期：批量取页出现 202，随后行容器出现行与页，且行内图片实际加载成功
   * 覆盖：RowFillMode 的 202 → waitForTask → 重试同一请求链路
   */
  test('正常 - 行填充模式在批量取页返回 202 后应该等待解压任务并渲染行', async ({ page, request }) => {
    const original = await readSettings(request);
    const cacheDir = createCacheDir('reader-batch-retry');
    const priv = await createPrivateRoot(request, 'priv-compression-cache__reader-batch-retry');
    try {
      await patchSettings(request, {
        'compression_cache.cache_dir': cacheDir,
        'compression_cache.threshold': String(THRESHOLD),
      });
      priv.addZipVolume('batchbig', { entries: buildLargeZipEntries(priv.name, 3) });
      expect(await priv.sync()).toBe(1);
      const vol = await priv.resolveVolume('batchbig');

      await page.goto('/');
      await page.waitForLoadState('networkidle');
      await seedSettings(page, { 'reader.display_mode': 'row_fill' }, { merge: true });

      const accepted = page.waitForResponse(
        (r) =>
          r.url().includes(`/api/volumes/${vol.id}/pages`) &&
          r.request().method() === 'POST' &&
          r.status() === 202,
        { timeout: 15_000 },
      );
      await openVolumeInReader(page, vol.id, 'batchbig');
      await accepted;

      const rows = page.locator('[data-testid="row-fill-row"]');
      await expect(rows.first(), '等待解压任务后应渲染行').toBeVisible({ timeout: 15_000 });
      const pageImg = rows.first().locator('[data-testid="row-fill-page"] img').first();
      expect(await waitImageLoaded(pageImg), '行内图片应实际加载成功').toBe(true);

      const tasks = await volumeTasks(request, vol.id);
      expect(tasks.length, '大卷应只创建一个解压任务').toBe(1);
      const finalTask = await waitTask(request, tasks[0]!.task_id);
      expect(finalTask.status).toBe('succeeded');
      expect(finalTask.progress, '解压成功任务进度应为 1').toBe(1);
    } finally {
      await restoreSettings(request, original, ['compression_cache.cache_dir', 'compression_cache.threshold']);
      await cleanupPrivateRoot(request, priv);
      removeCacheDir(cacheDir);
    }
  });
});
