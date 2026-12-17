/**
 * Copyright 2026 Arayuz
 * SPDX-License-Identifier: AGPL-3.0-only
 */

/**
 * 图片管理器：以本体的实例标识保管图片本体，并按标签查找取用，跨视图存活。
 *
 * 能力：
 * - 查找：按标签做且匹配查询，返回全部命中的本体或首个命中，无副作用
 * - 取用：以首个命中复用已有本体或新建，并记一次视图引用
 * - 预载：以首个命中注入外部字节或新建带字节的本体，不记视图引用
 * - 去引用：摘掉一次视图引用，计数归零时记下最后一次没人用的时间
 * - 淘汰：条数超过上限时，按最后一次没人用的时间从旧到新分批释放
 *
 * 契约：
 * - 条目身份是本体的实例标识：标签只是条目上的元数据
 * - 查找按且匹配：逐条比对条目自身标签，条目包含全部给定标签即命中；未给出的标签不约束，
 *   空过滤命中全部，无命中分别返回空数组 / `null`
 * - 查找无副作用：不创建条目、不改使用计数、不更新最后一次没人用的时间
 * - 取用与预载都是查找的使用方：取首个命中即返回，命中即复用，无命中才以给定标签新建
 * - 预载不记视图引用、不更新最后一次没人用的时间：同一标签组只保管一个本体，重复预载返回
 *   同一本体（注入的幂等与加载抢占由本体负责）
 * - 释放只由淘汰触发：视图卸载只去引用，不释放本体
 * - 在用的本体永不淘汰：使用计数大于零的本体不参与淘汰
 * - 已释放的本体不留存：淘汰时条目移除，旧句柄仍指向已释放的旧本体
 */
import { SmartImage, type Labels } from './SmartImage';

/** 本体条数上限：超过即按最后一次没人用的时间淘汰。 */
const MAX_IMAGES = 96;

/** 每次淘汰的条数：超限一次释放一批。 */
const EVICT_BATCH = 16;

/** 图片管理器的条目：本体、引用它的视图数，以及最后一次没人用的时刻。 */
interface ImageEntry {
  image: SmartImage;
  /** 使用计数：当前引用本体的视图数 */
  useCount: number;
  /** 最后一次没人用的时刻（毫秒时间戳）；仍在用时为 null */
  releasedAt: number | null;
}

/** 条目表：实例标识 → 条目；插入顺序即登记顺序。 */
const entries = new Map<string, ImageEntry>();

/** 条目自身标签是否包含全部给定标签（且匹配）：键与值严格相等；空标签组命中全部条目。 */
const matchesLabels = (image: SmartImage, labels: Labels): boolean =>
  labels.every((label) =>
    image.labels.some((own) => own.key === label.key && own.value === label.value),
  );

/**
 * 通用标签查找：返回自身标签包含全部给定标签（且匹配）的全部本体，保持登记顺序。
 *
 * 空过滤返回全部；不存在的键或值不命中；无命中返回空数组。
 * 无副作用：不创建条目、不改使用计数、不更新最后一次没人用的时间。
 */
export function findImages(labels: Labels): SmartImage[] {
  return [...entries.values()]
    .map((entry) => entry.image)
    .filter((image) => matchesLabels(image, labels));
}

/**
 * 通用标签查找（首个即返回）：按登记顺序返回第一个自身标签包含全部给定标签（且匹配）的本体。
 *
 * 空过滤返回首个条目（无条目时为 `null`）；无命中返回 `null`；找到即返回，不遍历全集。
 * 无副作用：不创建条目、不改使用计数、不更新最后一次没人用的时间。
 */
export function findFirst(labels: Labels): SmartImage | null {
  for (const entry of entries.values()) {
    if (matchesLabels(entry.image, labels)) return entry.image;
  }
  return null;
}

/**
 * 取用：以通用查找（首个即返回）取本体并记一次视图引用——有命中复用该条目，无命中才以给定标签新建并登记。
 *
 * 取用是查找的一个使用方：命中多个不报错，复用最早登记的条目。
 */
export function acquireImage(labels: Labels, src: string): SmartImage {
  const matched = findFirst(labels);
  const existing = matched === null ? undefined : entries.get(matched.instanceId);
  let entry: ImageEntry;
  if (existing === undefined) {
    const image = new SmartImage(labels, src);
    entry = { image, useCount: 0, releasedAt: null };
    entries.set(image.instanceId, entry);
  } else {
    entry = existing;
  }
  entry.useCount += 1;
  entry.releasedAt = null;
  return entry.image;
}

/**
 * 预载：以通用查找（首个即返回）取本体，命中则注入本次字节并返回该本体；无命中才以给定标签与
 * 字节新建本体并按实例标识登记（使用计数为 0）。
 *
 * 预载是查找的一个使用方：不增加视图引用、不更新最后一次没人用的时间。同一标签组只保管一个
 * 本体，重复预载返回同一本体；注入的幂等与加载抢占语义由本体负责。
 */
export function preloadImage(labels: Labels, bytes: Uint8Array): SmartImage {
  const matched = findFirst(labels);
  if (matched !== null) {
    matched.adoptBytes(bytes);
    return matched;
  }
  const image = new SmartImage(labels, undefined, bytes);
  entries.set(image.instanceId, { image, useCount: 0, releasedAt: null });
  return image;
}

/**
 * 去一次视图引用：按本体的实例标识定位条目并把使用计数减一，计数归零时记下此刻并执行淘汰。
 *
 * 表中没有该本体的条目时无效果。
 */
export function releaseView(image: SmartImage): void {
  const entry = entries.get(image.instanceId);
  if (entry === undefined) return;
  entry.useCount -= 1;
  if (entry.useCount > 0) return;
  entry.releasedAt = Date.now();
  evict();
}

/** 超限淘汰：无视图引用的本体按最后一次没人用的时间升序、每批固定条数释放，直到不超限或无可淘汰者。 */
function evict(): void {
  while (entries.size > MAX_IMAGES) {
    const idle = [...entries.values()]
      .filter((entry) => entry.useCount === 0)
      .sort((a, b) => (a.releasedAt ?? 0) - (b.releasedAt ?? 0))
      .slice(0, EVICT_BATCH);
    if (idle.length === 0) return;
    for (const entry of idle) {
      entry.image.dispose();
      entries.delete(entry.image.instanceId);
    }
  }
}
