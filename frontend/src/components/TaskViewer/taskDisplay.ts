/**
 * Copyright 2026 Arayuz
 * SPDX-License-Identifier: AGPL-3.0-only
 */

/**
 * 任务展示换算。
 *
 * 能力：
 * - 进度百分比换算
 * - 任务列表排序（进行中优先、组内任务标识降序）
 *
 * 契约：
 * - 进度百分比只做四舍五入，不校验、不钳位
 * - 排序返回新数组，不修改入参
 */
import type { Task } from '@/api/types';

/** 进度换算为 0..100 的整数百分比（四舍五入）。 */
export function taskProgressPercent(progress: number): number {
  return Math.round(progress * 100);
}

/** 任务按进行中优先、同组按任务标识字典序降序排列（最新在前），返回新数组。 */
export function sortTasksRunningFirst(tasks: Task[]): Task[] {
  return [...tasks].sort((a, b) => {
    const aRunning = a.status === 'running' ? 0 : 1;
    const bRunning = b.status === 'running' ? 0 : 1;
    if (aRunning !== bRunning) return aRunning - bRunning;
    return a.task_id < b.task_id ? 1 : a.task_id > b.task_id ? -1 : 0;
  });
}
