/**
 * Copyright 2026 Arayuz
 * SPDX-License-Identifier: AGPL-3.0-only
 */

/**
 * 私有库根助手（改数据用例的独立数据域）。
 *
 * 能力：
 * - 命名规范校验（`priv-<spec>__<case>`）与私有根目录创建（workspace tmp 的 `private-roots/` 下）
 * - 注册 + 扫描 + 本根卷数就绪等待（`sync`）
 * - folder / zip 卷便利构造（字节构造器复用 `builders.ts`），内部文件名带根名前缀保证跨根指纹互异
 * - 按标题解析本根卷行（`resolveVolume`，经列表按根过滤，不依赖列表位置）
 * - mtime 带强制：默认私有尾带（1980 及更早），可选私有头带（2020 及以后）；带内逐卷错开
 * - 私有条目 mtime 打标（`stampPrivateTail`）与唯一 folder 卷的图片字节来源（`FOLDER_PAGE_SOURCE`）
 * - 清理封装：删根（级联删卷）+ 删目录；用例 afterAll 用 `cleanupAllPrivateRoots` 兜底
 * - 根下批量 / 唯一 folder 卷构造（内容唯一，避免同内容副本被指纹去重折叠）
 *
 * 契约：
 * - 私有根不得建在共享组根内；所有卷 mtime 必须落在所选带内且带内互不相等（由 `allocatePrivateMtime` 分配）
 * - 卷目录名即 display_title，需在同一库内唯一；内部文件名带根名前缀，避免跨根同内容被指纹去重折叠
 * - `sync` 按 `root` 过滤等待本根卷数达标；新增卷后必须 `sync` 才可断言
 * - 清理幂等：重复清理不抛错；未清理的私有根由用例结束快照校验判红
 */
import { mkdirSync, readFileSync, rmSync, statSync, utimesSync, writeFileSync } from 'fs';
import { join, resolve } from 'path';
import type { APIRequestContext } from '@playwright/test';
import { apiFromRequest, deleteRoot, listRoots, listVolumes, registerRoot, scanLibrary, type VolumeRow } from '../core/api';
import { buildPng, buildStoredZip } from './builders';
import { FIXTURES_BASE, MTIME_BANDS, volumeByTitle, volumeDiskPath } from './registry';

export type PrivateMtimeBand = 'head' | 'tail';

/** 私有根目录基底（与启动期 agentTmp 同目录树） */
export const PRIVATE_ROOTS_BASE = resolve(FIXTURES_BASE, '..', '..', '.agent-workspace', 'tmp', 'private-roots');

/** 命名规范：`priv-<spec-slug>__<case-slug>`（小写字母 / 数字 / 连字符） */
const PRIVATE_ROOT_NAME_PATTERN = /^priv-[a-z0-9]+(?:-[a-z0-9]+)*__[a-z0-9]+(?:-[a-z0-9]+)*$/;

let staggerSeq = 0;

/**
 * 分配带内唯一的私有卷 mtime（秒）。
 *
 * 头带取 `privateHead + 序号`，尾带取 `privateTail - 序号`——序号全局递增，保证同一进程内
 * 任意两次分配互不相等，且始终落在所选带内。
 */
export function allocatePrivateMtime(band: PrivateMtimeBand = 'tail'): number {
  staggerSeq += 1;
  return band === 'head' ? MTIME_BANDS.privateHead + staggerSeq : MTIME_BANDS.privateTail - staggerSeq;
}

/** 断言 mtime（秒）落在私有头带 / 尾带内。 */
export function assertPrivateMtimeBand(mtimeSec: number, band: PrivateMtimeBand, what = '私有卷'): void {
  const inBand = band === 'head' ? mtimeSec >= MTIME_BANDS.privateHead : mtimeSec <= MTIME_BANDS.privateTail;
  if (!inBand) {
    throw new Error(
      `${what} mtime=${mtimeSec} 不在私有${band === 'head' ? '头带（≥ ' : '尾带（≤ '}${band === 'head' ? MTIME_BANDS.privateHead : MTIME_BANDS.privateTail}）内`,
    );
  }
}

/** 校验私有根命名规范；不合规即抛错。 */
export function assertPrivateRootName(name: string): void {
  if (!PRIVATE_ROOT_NAME_PATTERN.test(name)) {
    throw new Error(`私有根命名不合规：${name}（要求 priv-<spec-slug>__<case-slug>，小写字母 / 数字 / 连字符）`);
  }
}

/** 私有条目 mtime 一律取私有尾带（1980 及更早），带内逐卷错开——不扰动共享链位与排序 */
export function stampPrivateTail(target: string): void {
  const mtime = allocatePrivateMtime('tail');
  utimesSync(target, mtime, mtime);
  assertPrivateMtimeBand(Math.round(statSync(target).mtimeMs / 1000), 'tail', `私有条目 ${target}`);
}

export interface PrivateRoot {
  readonly name: string;
  readonly dir: string;
  readonly band: PrivateMtimeBand;
  readonly rootId: number;
  /** 已创建卷的磁盘路径（卷目录 / zip 文件） */
  readonly volumePaths: readonly string[];
  /** 在根下创建 folder 卷（可选 `segment` 置入路径段，供 path 标签场景） */
  addFolderVolume(name: string, options?: { readonly segment?: string; readonly pages?: number }): string;
  /** 在根下创建 zip 卷（默认单页 PNG 条目；显式条目 / 字节须自带跨根唯一命名） */
  addZipVolume(name: string, options?: { readonly entries?: ReadonlyArray<{ name: string; data: Buffer }>; readonly bytes?: Buffer }): string;
  /** 注册后触发扫描并等待本根卷数达标，返回本根当前卷数 */
  sync(): Promise<number>;
  /** 按 display_title 解析本根下的卷行（经列表按根过滤，不依赖列表位置）；未入库即抛错 */
  resolveVolume(volumeName: string): Promise<VolumeRow>;
}

interface PrivateRootState {
  readonly request: APIRequestContext;
  readonly name: string;
  readonly dir: string;
  readonly band: PrivateMtimeBand;
  readonly rootId: number;
  readonly volumePaths: string[];
  expectedVolumes: number;
}

const tracked = new Set<PrivateRootState>();

function setPathMtime(path: string, mtimeSec: number, band: PrivateMtimeBand, what: string): void {
  utimesSync(path, mtimeSec, mtimeSec);
  assertPrivateMtimeBand(Math.round(statSync(path).mtimeMs / 1000), band, what);
}

function buildHandle(state: PrivateRootState): PrivateRoot {
  const { dir, band, name } = state;
  return {
    name,
    dir,
    band,
    rootId: state.rootId,
    get volumePaths() {
      return [...state.volumePaths];
    },
    addFolderVolume(volumeName, options = {}) {
      const volumeDir = options.segment ? join(dir, options.segment, volumeName) : join(dir, volumeName);
      mkdirSync(volumeDir, { recursive: true });
      const pages = options.pages ?? 1;
      const mtime = allocatePrivateMtime(band);
      // 内部文件名带根名与路径段前缀：跨根、跨路径段的同名卷不会因指纹相同被去重折叠
      const fileStem = `${name}__${options.segment ? `${options.segment}-` : ''}${volumeName}`;
      for (let i = 1; i <= pages; i++) {
        const file = pages === 1 ? `${fileStem}.png` : `${fileStem}_${String(i).padStart(3, '0')}.png`;
        const filePath = join(volumeDir, file);
        writeFileSync(filePath, buildPng(100, 150, [64, 160, 220]));
        setPathMtime(filePath, mtime, band, `私有卷 ${volumeName} 的页文件`);
      }
      setPathMtime(volumeDir, mtime, band, `私有卷 ${volumeName}`);
      state.volumePaths.push(volumeDir);
      state.expectedVolumes += 1;
      return volumeDir;
    },
    addZipVolume(volumeName, options = {}) {
      const zipPath = join(dir, `${volumeName}.zip`);
      const bytes =
        options.bytes ??
        buildStoredZip(
          options.entries !== undefined
            ? [...options.entries]
            : [{ name: `${name}__${volumeName}.png`, data: buildPng(100, 150, [220, 120, 60]) }],
        );
      writeFileSync(zipPath, bytes);
      setPathMtime(zipPath, allocatePrivateMtime(band), band, `私有卷 ${volumeName}`);
      state.volumePaths.push(zipPath);
      state.expectedVolumes += 1;
      return zipPath;
    },
    async sync() {
      const api = apiFromRequest(state.request);
      const scan = await scanLibrary(api);
      if (!scan.ok) throw new Error(`私有根 ${name} 扫描失败：HTTP ${scan.status}`);
      const deadline = Date.now() + 20_000;
      for (;;) {
        const page = await listVolumes(api, { root: state.rootId, per_page: 200 });
        if (page.total >= state.expectedVolumes) {
          return page.total;
        }
        if (Date.now() >= deadline) {
          throw new Error(
            `私有根 ${name} 卷未在超时内入库（当前 ${page.total}，期望 ≥ ${state.expectedVolumes}）`,
          );
        }
        await new Promise((r) => setTimeout(r, 250));
      }
    },
    async resolveVolume(volumeName) {
      const page = await listVolumes(apiFromRequest(state.request), { root: state.rootId, per_page: 200 });
      const row = page.items.find((v) => v.display_title === volumeName);
      if (!row) throw new Error(`私有根 ${name} 下未找到卷「${volumeName}」`);
      return row;
    },
  };
}

/**
 * 创建私有根：命名校验 → 清空同名旧目录 → 注册为库根。
 *
 * 返回句柄后经 `addFolderVolume` / `addZipVolume` 构造卷，再 `sync`。
 */
export async function createPrivateRoot(
  request: APIRequestContext,
  name: string,
  options: { readonly band?: PrivateMtimeBand } = {},
): Promise<PrivateRoot> {
  assertPrivateRootName(name);
  const band = options.band ?? 'tail';
  const dir = join(PRIVATE_ROOTS_BASE, name);
  rmSync(dir, { recursive: true, force: true });
  mkdirSync(dir, { recursive: true });
  setPathMtime(dir, allocatePrivateMtime(band), band, `私有根 ${name}`);

  const api = apiFromRequest(request);
  const created = await registerRoot(api, dir);
  if (!created.ok && created.status !== 400) {
    throw new Error(`私有根注册失败（${dir}）：HTTP ${created.status}`);
  }
  const registered = (await listRoots(api)).find((r) => r.path === dir);
  if (!registered) throw new Error(`私有根注册后未出现在库根列表：${dir}`);

  const state: PrivateRootState = {
    request,
    name,
    dir,
    band,
    rootId: registered.id,
    volumePaths: [],
    expectedVolumes: 0,
  };
  const handle = buildHandle(state);
  tracked.add(state);
  return handle;
}

/** 清理单个私有根：删根（级联删卷）+ 删目录；幂等。 */
export async function cleanupPrivateRoot(request: APIRequestContext, root: PrivateRoot): Promise<void> {
  const state = [...tracked].find((s) => s.rootId === root.rootId && s.dir === root.dir);
  const res = await deleteRoot(apiFromRequest(request), root.rootId);
  if (!res.ok && res.status !== 404) {
    throw new Error(`私有根删除失败（${root.dir}）：HTTP ${res.status}`);
  }
  rmSync(root.dir, { recursive: true, force: true });
  if (state) tracked.delete(state);
}

/** 清理本进程登记的全部私有根（afterAll 兜底）；逐个执行并在末尾汇总失败。 */
export async function cleanupAllPrivateRoots(request: APIRequestContext): Promise<void> {
  const failures: string[] = [];
  for (const state of [...tracked]) {
    const handle = buildHandle(state);
    try {
      await cleanupPrivateRoot(request, handle);
    } catch (error) {
      failures.push(`${state.dir}：${error instanceof Error ? error.message : String(error)}`);
    }
  }
  if (failures.length > 0) {
    throw new Error(`私有根清理未全部成功：\n- ${failures.join('\n- ')}`);
  }
}

/**
 * 私有唯一卷的图片字节来源：取特征表基础组 sample-folder 的首个页文件
 * （仅作合法 PNG 字节源——folder 卷指纹由卷目录直属文件名决定，与字节内容无关）。
 */
export const FOLDER_PAGE_SOURCE = (() => {
  const spec = volumeByTitle('sample-folder');
  if (!spec) throw new Error('特征表中缺少共享卷 sample-folder');
  return join(volumeDiskPath(spec), spec.pages[0]!.name);
})();

/**
 * 在 `parentDir` 下创建一个内容唯一的 folder 卷目录。
 *
 * `dirName` 同时决定 display_title（目录名）与内部图片文件名，故同一 `parentDir` 下每个
 * `dirName` 对应一个指纹唯一的卷；`sourceImage` 为内部图片的字节来源。mtime 经
 * `allocatePrivateMtime('tail')` 分配（私有尾带、带内错开）。返回创建的卷目录绝对路径。
 */
export function createUniqueFolderVolume(parentDir: string, dirName: string, sourceImage: string): string {
  const dir = join(parentDir, dirName);
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, `${dirName}.png`), readFileSync(sourceImage));
  const mtime = allocatePrivateMtime('tail');
  utimesSync(dir, mtime, mtime);
  assertPrivateMtimeBand(Math.round(statSync(dir).mtimeMs / 1000), 'tail', `临时卷 ${dirName}`);
  return dir;
}

/** 在 `parentDir` 下批量创建 `count` 个内容唯一的 folder 卷目录，命名 `prefix_01` 到 `prefix_NN` */
export function createUniqueFolderVolumes(
  parentDir: string,
  prefix: string,
  count: number,
  sourceImage: string,
): void {
  for (let i = 1; i <= count; i++) {
    createUniqueFolderVolume(parentDir, `${prefix}_${String(i).padStart(2, '0')}`, sourceImage);
  }
}
