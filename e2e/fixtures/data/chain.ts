/**
 * Copyright 2026 Arayuz
 * SPDX-License-Identifier: AGPL-3.0-only
 */

/**
 * 链位自证断言（真实 API）。
 *
 * 能力：
 * - 单方向邻居断言：某卷 next / prev 必须恰好是期望卷，`null` 表达「无下一卷 / 无上一卷」
 * - 共享基线断言：按 `registry.ts` 的共享顺序推导期望邻居（私有卷不参与，须用单方向断言自证）
 *
 * 契约：
 * - 断言一律走真实 API（`POST /api/volumes/:id/prev|next`），不依赖本地数组或特征表内插
 * - 私有卷的链位不得按共享基线声明：引入私有卷后只能对自身边界做单方向自证
 * - 共享基线断言的前提是库中只有共享组根且相关失败卷未被标记（失败卷会被邻居查询跳过）
 */
import type { APIRequestContext } from '@playwright/test';
import { apiFromRequest, neighborId } from '../core/api';
import { findSharedVolume } from './pick';
import { SHARED_ORDER, volumeByTitle } from './registry';

export type NeighborDirection = 'prev' | 'next';

/** 单方向邻居查询（真实 API）。 */
export async function neighbor(
  request: APIRequestContext,
  volumeId: number,
  direction: NeighborDirection,
): Promise<number | null> {
  return neighborId(apiFromRequest(request), volumeId, direction);
}

/** 断言某卷单方向邻居恰好是期望卷；`expectedVolumeId === null` 表达无邻居（链首 / 链尾）。 */
export async function assertNeighborIs(
  request: APIRequestContext,
  fromVolumeId: number,
  direction: NeighborDirection,
  expectedVolumeId: number | null,
  note = '',
): Promise<void> {
  const actual = await neighbor(request, fromVolumeId, direction);
  if (actual !== expectedVolumeId) {
    throw new Error(
      `链位断言失败${note ? `（${note}）` : ''}：卷 ${fromVolumeId} 的 ${direction} 期望 ${expectedVolumeId}，实际 ${actual}`,
    );
  }
}

/** 断言某卷单方向无邻居（链首的 prev / 链尾的 next）。 */
export async function assertChainEdge(
  request: APIRequestContext,
  volumeId: number,
  direction: NeighborDirection,
  note = '',
): Promise<void> {
  await assertNeighborIs(request, volumeId, direction, null, note);
}

/**
 * 按特征表共享基线断言某共享卷的单方向邻居。
 *
 * 期望值 = `SHARED_ORDER` 的已物化卷子序列中的相邻项；特征表链位指向尚未物化的卷时，
 * 以已物化子序列的相邻项为准（全部组物化后两者一致）。
 */
export async function assertSharedChain(
  request: APIRequestContext,
  fromTitle: string,
  direction: NeighborDirection,
  note = '',
): Promise<void> {
  const spec = volumeByTitle(fromTitle);
  if (!spec) throw new Error(`特征表中不存在标题为「${fromTitle}」的共享卷`);

  const materializedOrder = SHARED_ORDER.filter((t) => volumeByTitle(t)?.materialized);
  const index = materializedOrder.indexOf(fromTitle);
  if (index < 0) throw new Error(`共享卷「${fromTitle}」尚未物化，不可按共享基线断言链位`);

  const expectedTitle = direction === 'next' ? materializedOrder[index + 1] ?? null : materializedOrder[index - 1] ?? null;
  const from = await findSharedVolume(request, fromTitle);
  if (!from) throw new Error(`共享卷「${fromTitle}」未入库（特征表声明路径 ${JSON.stringify(spec.relPath)}）`);

  let expectedId: number | null = null;
  if (expectedTitle !== null) {
    const expected = await findSharedVolume(request, expectedTitle);
    if (!expected) throw new Error(`期望邻居「${expectedTitle}」未入库，无法完成链位断言`);
    expectedId = expected.row.id;
  }
  await assertNeighborIs(request, from.row.id, direction, expectedId, note || `共享基线：${fromTitle}`);
}
