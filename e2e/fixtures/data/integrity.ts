/**
 * Copyright 2026 Arayuz
 * SPDX-License-Identifier: AGPL-3.0-only
 */

/**
 * 共享组数据完整性校验（机器强制）。
 *
 * 能力：
 * - 完整性清单构建与落盘：物化后记录已物化组根下全部条目的相对路径、类型、大小与内容摘要（文件另记 mtime）
 * - 用例窗口快照与差分：用例前捕获共享组根条目表与目录 mtime，用例结束后比对窗口内目录 mtime 变化与条目增删
 * - 清单校验：共享文件未被改 / 删 / 移，共享组根内无清单外新增条目
 * - 期望组根集合校验：清单声明的共享组根必须处于已注册状态
 *
 * 契约：
 * - 清单路径固定为 `INTEGRITY_MANIFEST_PATH`（workspace tmp 下），启动期写入、teardown 回收
 * - 清单按「全部已物化组」构建，统计口径与 `materialize.ts` 的物化结果一致
 * - 判罚只在用例结束发生：前置 `captureSharedSnapshot` 只做快照、不判罚；后置 `verifySharedIntegrity`
 *   合并清单对照与窗口差分后一次抛出，错误逐条指明对象与违例类别
 * - 目录 mtime 不参与清单对照；目录 mtime 变化与条目增删一律由快照窗口差分判定，只判肇事用例
 * - 校验失败抛 `SharedIntegrityError`，清单缺失或版本不符同样抛错（静默跳过会让强制失效）
 */
import { createHash } from 'crypto';
import { existsSync, lstatSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'fs';
import { dirname, join, relative, resolve } from 'path';
import { listRoots, type E2eApi } from '../core/api';
import { FIXTURES_BASE, GROUPS, type GroupId } from './registry';

/** 共享完整性清单的固定路径（workspace 内，与启动期 agentTmp 同目录） */
export const INTEGRITY_MANIFEST_PATH = resolve(
  FIXTURES_BASE,
  '..',
  '..',
  '.agent-workspace',
  'tmp',
  'e2e-integrity-manifest.json',
);

/** 清单版本：目录条目不记 mtime；版本号随清单格式变更，读到旧版本即拒 */
const MANIFEST_VERSION = 2;

export class SharedIntegrityError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'SharedIntegrityError';
  }
}

export interface IntegrityEntry {
  /** 绝对路径 */
  readonly path: string;
  /** 相对组根路径 */
  readonly rel: string;
  readonly group: GroupId;
  readonly type: 'dir' | 'file';
  /** 文件字节数；目录为 null */
  readonly size: number | null;
  /** 文件整数毫秒 mtime；目录为 null（目录 mtime 不进清单对照） */
  readonly mtimeMs: number | null;
  /** 文件内容 sha256；目录为 null */
  readonly sha256: string | null;
}

export interface IntegrityManifest {
  readonly version: number;
  /** 期望已注册的共享组根 */
  readonly roots: readonly string[];
  readonly entries: readonly IntegrityEntry[];
}

function sha256File(path: string): string {
  return createHash('sha256').update(readFileSync(path)).digest('hex');
}

function collectEntries(root: string, dir: string, group: GroupId, out: IntegrityEntry[]): void {
  const names = readdirSync(dir).sort();
  for (const name of names) {
    const abs = join(dir, name);
    const rel = relative(root, abs);
    const st = lstatSync(abs);
    if (st.isDirectory()) {
      out.push({ path: abs, rel, group, type: 'dir', size: null, mtimeMs: null, sha256: null });
      collectEntries(root, abs, group, out);
    } else if (st.isFile()) {
      out.push({
        path: abs,
        rel,
        group,
        type: 'file',
        size: st.size,
        mtimeMs: Math.round(st.mtimeMs),
        sha256: sha256File(abs),
      });
    } else {
      throw new SharedIntegrityError(`共享组根下存在非普通文件系统条目：${abs}`);
    }
  }
}

/** 按当前磁盘状态构建完整性清单（全部已物化组，含组根目录自身）。 */
export function buildIntegrityManifest(): IntegrityManifest {
  const roots: string[] = [];
  const entries: IntegrityEntry[] = [];
  for (const group of GROUPS) {
    if (!group.materialized) continue;
    if (!existsSync(group.root)) {
      throw new SharedIntegrityError(`共享组根不存在，无法生成完整性清单：${group.root}`);
    }
    roots.push(group.root);
    entries.push({
      path: group.root,
      rel: '.',
      group: group.id,
      type: 'dir',
      size: null,
      mtimeMs: null,
      sha256: null,
    });
    collectEntries(group.root, group.root, group.id, entries);
  }
  return { version: MANIFEST_VERSION, roots, entries };
}

/** 物化后生成并落盘完整性清单（启动期调用）。 */
export function writeIntegrityManifest(): IntegrityManifest {
  const manifest = buildIntegrityManifest();
  mkdirSync(dirname(INTEGRITY_MANIFEST_PATH), { recursive: true });
  writeFileSync(INTEGRITY_MANIFEST_PATH, JSON.stringify(manifest, null, 2));
  return manifest;
}

let cachedManifest: IntegrityManifest | null = null;

/** 读取完整性清单（进程内缓存）；缺失或版本不符即抛错。 */
export function readIntegrityManifest(): IntegrityManifest {
  if (cachedManifest) return cachedManifest;
  if (!existsSync(INTEGRITY_MANIFEST_PATH)) {
    throw new SharedIntegrityError(
      `共享完整性清单缺失：${INTEGRITY_MANIFEST_PATH}（应由启动期在共享组物化后生成）`,
    );
  }
  const parsed = JSON.parse(readFileSync(INTEGRITY_MANIFEST_PATH, 'utf-8')) as IntegrityManifest;
  if (parsed.version !== MANIFEST_VERSION) {
    throw new SharedIntegrityError(`共享完整性清单版本不符：${parsed.version} ≠ ${MANIFEST_VERSION}`);
  }
  cachedManifest = parsed;
  return parsed;
}

/** 回收清单文件（teardown 调用）。 */
export function removeIntegrityManifest(): void {
  cachedManifest = null;
  rmSync(INTEGRITY_MANIFEST_PATH, { force: true });
}

/**
 * 窗口快照条目：判定窗口内变化所需的最小字段。
 *
 * 只记条目路径 / 类型与目录 mtime——文件内容由清单对照负责，快照不重复摘要。
 */
export interface SharedSnapshotEntry {
  /** 绝对路径 */
  readonly path: string;
  /** 相对组根路径（组根自身为 `.`） */
  readonly rel: string;
  readonly group: GroupId;
  readonly type: 'dir' | 'file';
  /** 目录的整数毫秒 mtime；文件为 null */
  readonly mtimeMs: number | null;
}

export interface SharedRootSnapshot {
  readonly root: string;
  readonly group: GroupId;
  /** 条目表（含组根自身）；用例开始时组根缺失则为 null */
  readonly entries: readonly SharedSnapshotEntry[] | null;
}

/** 用例窗口快照（用例开始时捕获，用例结束后差分） */
export interface SharedSnapshot {
  readonly roots: readonly SharedRootSnapshot[];
}

function collectSnapshotEntries(root: string, dir: string, group: GroupId, out: SharedSnapshotEntry[]): void {
  const names = readdirSync(dir).sort();
  for (const name of names) {
    const abs = join(dir, name);
    const st = lstatSync(abs);
    if (st.isDirectory()) {
      out.push({ path: abs, rel: relative(root, abs), group, type: 'dir', mtimeMs: Math.round(st.mtimeMs) });
      collectSnapshotEntries(root, abs, group, out);
    } else if (st.isFile()) {
      out.push({ path: abs, rel: relative(root, abs), group, type: 'file', mtimeMs: null });
    }
  }
}

/**
 * 用例开始时捕获共享组根快照，供用例结束后做窗口差分。
 *
 * 只读文件系统、不做任何判罚：存在性 / 内容类违例一律由后置清单对照报告。
 */
export function captureSharedSnapshot(): SharedSnapshot {
  const roots: SharedRootSnapshot[] = [];
  for (const group of GROUPS) {
    if (!group.materialized) continue;
    if (!existsSync(group.root)) {
      roots.push({ root: group.root, group: group.id, entries: null });
      continue;
    }
    const entries: SharedSnapshotEntry[] = [
      {
        path: group.root,
        rel: '.',
        group: group.id,
        type: 'dir',
        mtimeMs: Math.round(lstatSync(group.root).mtimeMs),
      },
    ];
    collectSnapshotEntries(group.root, group.root, group.id, entries);
    roots.push({ root: group.root, group: group.id, entries });
  }
  return { roots };
}

function describeEntry(entry: IntegrityEntry): string {
  return entry.rel === '.' ? `组根 ${entry.group}` : `${entry.group}/${entry.rel}`;
}

function describeSnapshotEntry(entry: SharedSnapshotEntry): string {
  return entry.rel === '.' ? `组根 ${entry.group}` : `${entry.group}/${entry.rel}`;
}

function collectUnknownEntries(dir: string, known: Set<string>, problems: string[]): void {
  let names: string[];
  try {
    names = readdirSync(dir);
  } catch {
    return; // 目录缺失由清单条目的存在性检查报告
  }
  for (const name of names) {
    const abs = join(dir, name);
    if (!known.has(abs)) {
      problems.push(`新增清单外条目：${abs}`);
      continue;
    }
    try {
      if (lstatSync(abs).isDirectory()) collectUnknownEntries(abs, known, problems);
    } catch {
      /* 条目存在性由清单检查报告 */
    }
  }
}

/**
 * 窗口差分：用例期间目录 mtime 变化与条目增删只判本用例。
 *
 * 对照清单可报的问题不在此重复：清单外新增条目由清单对照的持久检查报告，
 * 清单条目的删除由清单对照的存在性检查报告；这里只补两类清单覆盖不到的窗口痕迹——
 * 清单条目的窗口内重现，以及「增后又删」留下的目录 mtime 变化（目录 mtime 只在直属条目增删时变化）。
 */
function diffSharedSnapshot(before: SharedSnapshot, knownPaths: ReadonlySet<string>): string[] {
  const problems: string[] = [];
  for (const pre of before.roots) {
    if (pre.entries === null) continue; // 用例开始时组根已缺失：存在性由清单对照报告
    if (!existsSync(pre.root)) {
      problems.push(`用例期间共享组根被删除：${pre.root}`);
      continue;
    }
    const postEntries: SharedSnapshotEntry[] = [
      {
        path: pre.root,
        rel: '.',
        group: pre.group,
        type: 'dir',
        mtimeMs: Math.round(lstatSync(pre.root).mtimeMs),
      },
    ];
    collectSnapshotEntries(pre.root, pre.root, pre.group, postEntries);

    const postPaths = new Set(postEntries.map((e) => e.path));
    const preByPath = new Map<string, SharedSnapshotEntry>();
    for (const entry of pre.entries) preByPath.set(entry.path, entry);

    for (const entry of postEntries) {
      const prev = preByPath.get(entry.path);
      if (!prev) {
        if (knownPaths.has(entry.path)) {
          problems.push(`用例期间新增条目（清单条目在窗口内重现）：${describeSnapshotEntry(entry)}`);
        }
        continue;
      }
      if (entry.type === 'dir' && prev.type === 'dir' && entry.mtimeMs !== prev.mtimeMs) {
        problems.push(`用例期间目录 mtime 被改动（其下条目有增删）：${describeSnapshotEntry(entry)}`);
      }
    }
    for (const entry of pre.entries) {
      if (postPaths.has(entry.path)) continue;
      if (knownPaths.has(entry.path)) continue; // 清单条目的删除由清单对照报告，避免重复
      problems.push(`用例期间删除条目：${describeSnapshotEntry(entry)}`);
    }
  }
  return problems;
}

/**
 * 用例结束后对当前磁盘与 API 状态执行一次完整性校验。
 *
 * `phase` 指明校验时机与用例；`before` 为用例开始时经 `captureSharedSnapshot` 捕获的快照，
 * 用于把窗口内目录 mtime 变化与条目增删只判给本用例。
 */
export async function verifySharedIntegrity(
  api: E2eApi,
  phase: string,
  before: SharedSnapshot,
): Promise<void> {
  const manifest = readIntegrityManifest();
  const problems: string[] = [];

  const registered = new Set((await listRoots(api)).map((r) => r.path));
  for (const root of manifest.roots) {
    if (!registered.has(root)) problems.push(`共享组根未注册（被删除/移除绑定）：${root}`);
  }

  for (const entry of manifest.entries) {
    if (!existsSync(entry.path)) {
      problems.push(`条目被删除或移走：${describeEntry(entry)}`);
      continue;
    }
    const st = lstatSync(entry.path);
    if (entry.type === 'dir') {
      if (!st.isDirectory()) problems.push(`目录被替换为非目录：${describeEntry(entry)}`);
      continue;
    }
    if (!st.isFile()) {
      problems.push(`文件被替换为非普通文件：${describeEntry(entry)}`);
      continue;
    }
    if (st.size !== entry.size) {
      problems.push(`文件大小被改动：${describeEntry(entry)}（${entry.size} → ${st.size} 字节）`);
    } else if (sha256File(entry.path) !== entry.sha256) {
      problems.push(`文件内容被改动：${describeEntry(entry)}`);
    }
    if (entry.mtimeMs !== null && Math.round(st.mtimeMs) !== entry.mtimeMs) {
      problems.push(`文件 mtime 被改动：${describeEntry(entry)}`);
    }
  }

  const knownPaths = new Set(manifest.entries.map((e) => e.path));
  for (const root of manifest.roots) collectUnknownEntries(root, knownPaths, problems);
  problems.push(...diffSharedSnapshot(before, knownPaths));

  if (problems.length > 0) {
    throw new SharedIntegrityError(`${phase}：共享组数据完整性校验未通过\n- ${problems.join('\n- ')}`);
  }
}
