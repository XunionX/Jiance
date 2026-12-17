/**
 * Copyright 2026 Arayuz
 * SPDX-License-Identifier: AGPL-3.0-only
 */

/**
 * 异步任务轮询工具。
 *
 * 能力：
 * - 等待任务到达成功或失败状态
 * - 同一任务并发等待去重：只轮询一次，等待者共享同一结果
 *
 * 目标：
 * - 以固定间隔等待长耗时任务完成
 *
 * 契约：
 * - 任务状态只取服务端响应，不重试请求
 * - 任务记录不存在时抛 `TaskNotFoundError`
 * - 任务失败向全部等待者传播同一错误
 */
import { ApiError, api } from '@/api/client';
import type { Task } from '@/api/types';

/** 轮询期间任务记录不存在。 */
export class TaskNotFoundError extends Error {
  constructor(taskId: string) {
    super(`任务不存在：${taskId}`);
    this.name = 'TaskNotFoundError';
  }
}

/** 默认轮询间隔（毫秒）。 */
const TASK_POLL_INTERVAL_MS = 1000;

function waitForPollInterval(intervalMs: number): Promise<void> {
  return new Promise((resolve) => {
    setTimeout(resolve, intervalMs);
  });
}

const sharedWaits = new Map<string, Promise<void>>();

/** 等待任务结束：同一任务只轮询一次，并发等待者共享结果；任务结束后移除登记。 */
export function waitForTask(taskId: string): Promise<void> {
  let wait = sharedWaits.get(taskId);
  if (!wait) {
    wait = pollTask(taskId).finally(() => sharedWaits.delete(taskId));
    sharedWaits.set(taskId, wait);
  }
  return wait;
}

/** 轮询直到任务成功或失败（内部实现，不导出）。 */
async function pollTask(taskId: string): Promise<void> {
  if (taskId === '') throw new Error('task_id 不能为空');
  while (true) {
    let task: Task;
    try {
      task = await api.tasks.get(taskId);
    } catch (error) {
      if (error instanceof ApiError && error.status === 404) throw new TaskNotFoundError(taskId);
      throw error;
    }
    if (task.status === 'succeeded') return;
    if (task.status === 'failed') throw new Error(task.failure_reason ?? '任务执行失败');
    await waitForPollInterval(TASK_POLL_INTERVAL_MS);
  }
}
