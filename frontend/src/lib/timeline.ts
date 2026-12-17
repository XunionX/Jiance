/**
 * Copyright 2026 Arayuz
 * SPDX-License-Identifier: AGPL-3.0-only
 */

/**
 * 有效时间轴：播放取时的统一来源，页面不可见的时间段不推进。
 *
 * 能力：
 * - 有效时间：读取扣除全部不可见时间段后的时间读数
 * - 可见性事实：读取当前是否处于不可见
 * - 可见性订阅：可见与不可见的切换通知
 *
 * 契约：
 * - 有效时间只在页面可见时推进：不可见期间读数停在隐藏时刻，恢复可见后从同一读数继续
 * - 不可见时间段按「隐藏时刻 → 恢复时刻」逐段记录，累计不可见时长由已结束的时间段汇总
 * - 可见性只由浏览器的可见性切换驱动；订阅方在每次切换时收到切换后的可见性，可见时也通知
 * - 模块加载时页面已不可见则当场记下隐藏时刻
 */

/** 不可见时间段：起止都是未扣减的时间读数（毫秒）。 */
interface InvisibleRange {
  start: number;
  end: number;
}

/** 已结束的不可见时间段：按发生顺序记录。 */
const invisibleRanges: InvisibleRange[] = [];

/** 累计不可见时长（毫秒）：汇总自已结束的时间段，有效时间逐帧读取时不必重算。 */
let invisibleTotalMs = 0;

/** 进行中的不可见段起点（毫秒）；页面可见时为 null。 */
let hiddenAt: number | null = document.hidden ? performance.now() : null;

/** 可见性订阅方：切换时按切换后的可见性通知。 */
const listeners = new Set<(hidden: boolean) => void>();

/** 当前有效时间（毫秒）：当前读数扣除累计不可见时长——页面不可见期间不推进。 */
export function now(): number {
  return performance.now() - invisibleTotalMs;
}

/** 页面当前是否不可见。 */
export function isHidden(): boolean {
  return hiddenAt !== null;
}

/** 订阅可见性切换；返回退订函数。 */
export function subscribe(listener: (hidden: boolean) => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

document.addEventListener('visibilitychange', () => {
  const hidden = document.hidden;
  if (hidden) {
    if (hiddenAt === null) hiddenAt = performance.now();
  } else if (hiddenAt !== null) {
    const start = hiddenAt;
    const end = performance.now();
    hiddenAt = null;
    invisibleRanges.push({ start, end });
    invisibleTotalMs += end - start;
  }
  for (const listener of [...listeners]) listener(hidden);
});
