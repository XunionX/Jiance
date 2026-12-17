/**
 * Copyright 2026 Arayuz
 * SPDX-License-Identifier: AGPL-3.0-only
 */

/**
 * 共享卷取数（registry 驱动）。
 *
 * 能力：
 * - 按标题精确解析共享卷，并校验源路径归属特征表声明的组根（防同名卷串根）
 *
 * 契约：
 * - 取数一律以 `registry.ts` 特征表为事实源，不在用例内硬编码卷路径或页数
 * - 特征表未物化的卷不参与解析
 */
import type { APIRequestContext } from '@playwright/test';
import { apiFromRequest, listAllVolumes, type VolumeRow } from '../core/api';
import { volumeByTitle, volumeDiskPath, type VolumeSpec } from './registry';

export interface ResolvedVolume {
  readonly spec: VolumeSpec;
  readonly row: VolumeRow;
}

function rowOf(spec: VolumeSpec, rows: readonly VolumeRow[]): VolumeRow | undefined {
  const expectedPath = volumeDiskPath(spec);
  return rows.find((r) => r.source_path === expectedPath);
}

/** 按标题找共享卷；未物化、未入库或路径不匹配时返回 undefined。 */
export async function findSharedVolume(
  request: APIRequestContext,
  title: string,
): Promise<ResolvedVolume | undefined> {
  const spec = volumeByTitle(title);
  if (!spec || !spec.materialized) return undefined;
  const row = rowOf(spec, await listAllVolumes(apiFromRequest(request)));
  return row ? { spec, row } : undefined;
}

/** 按标题解析共享卷；未入库即抛错（并给出特征表声明的期望路径）。 */
export async function resolveSharedVolume(request: APIRequestContext, title: string): Promise<ResolvedVolume> {
  const found = await findSharedVolume(request, title);
  if (found) return found;
  const spec = volumeByTitle(title);
  if (!spec) throw new Error(`特征表中不存在标题为「${title}」的共享卷`);
  if (!spec.materialized) throw new Error(`共享卷「${title}」尚未物化（${spec.materializedIn ?? '无批次'}），不可取用`);
  throw new Error(`共享卷「${title}」未入库（期望路径 ${volumeDiskPath(spec)}）`);
}
