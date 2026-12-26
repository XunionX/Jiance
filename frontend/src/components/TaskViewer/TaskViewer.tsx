/**
 * Copyright 2026 Arayuz
 * SPDX-License-Identifier: AGPL-3.0-only
 */

/**
 * 任务进度查看器浮窗。
 *
 * 能力：
 * - 悬停侧栏任务入口按钮显示浮窗、移入浮窗保持、离开后延迟隐藏
 * - 浮窗显示期间按固定间隔轮询全部任务并展示任务类型原文、任务标识、进度与标签键值、失败原因
 *
 * 契约：
 * - 只读展示，不提供任务创建、启动或停止操作
 * - 浮窗隐藏时不渲染任何节点且不发起任务查询，中止后不再发请求
 * - 仅由悬停触发，不设关闭按钮与其他关闭交互
 * - 请求失败保留上次取得的数据并继续轮询，从未成功取得数据时显示加载占位
 * - 任务按进行中优先、组内任务标识降序呈现
 */
import { useEffect, useState } from 'react';
import { api } from '@/api/client';
import type { Task } from '@/api/types';
import { TaskIcon } from '@/components/icons';
import { useHoverVisibility } from '@/lib/hoverVisibility';
import { LoadingIndicator } from '../LoadingIndicator/LoadingIndicator';
import { sortTasksRunningFirst, taskProgressPercent } from './taskDisplay';
import styles from './TaskViewer.module.css';

const POLL_INTERVAL_MS = 2000;

/** 浮窗显示期间轮询全部任务：返回任务列表，尚未成功取得首批数据时为 null；浮窗隐藏即中止并停止轮询。 */
function useTaskPolling(show: boolean): Task[] | null {
  const [tasks, setTasks] = useState<Task[] | null>(null);

  useEffect(() => {
    if (!show) return;
    const ac = new AbortController();
    let cancelled = false;

    async function tick() {
      while (!cancelled) {
        try {
          const list = await api.tasks.list({}, ac.signal);
          if (!cancelled) setTasks(list);
        } catch (err) {
          if (err instanceof DOMException && err.name === 'AbortError') return;
        }
        await new Promise((r) => setTimeout(r, POLL_INTERVAL_MS));
      }
    }

    void tick();
    return () => {
      cancelled = true;
      ac.abort();
    };
  }, [show]);

  return tasks;
}

function TaskItem({ task }: { task: Task }) {
  const percent = taskProgressPercent(task.progress);
  const tagEntries = Object.entries(task.tags);
  const failure = task.status === 'failed' ? task.failure_reason : null;
  const hasSecondRow = tagEntries.length > 0 || Boolean(failure);
  return (
    <li className={styles.item} data-testid="task-viewer-item" data-status={task.status}>
      <div className={styles.itemMain}>
        <span className={styles.taskType}>{task.task_type}</span>
        <span className={styles.taskId}>{task.task_id}</span>
        <div className={styles.progressTrack}>
          <div className={styles.progressFill} style={{ width: `${percent}%` }} />
        </div>
        <span className={styles.percent}>{percent}%</span>
      </div>
      {hasSecondRow && (
        <div className={styles.itemMeta}>
          {tagEntries.map(([key, value]) => (
            <span key={key} className={styles.tag}>
              {key}={value}
            </span>
          ))}
          {failure && <span className={styles.failure}>{failure}</span>}
        </div>
      )}
    </li>
  );
}

export function TaskViewer({ buttonClassName }: { buttonClassName: string }) {
  const { visible, anchorProps, panelProps } = useHoverVisibility({
    openDelayMs: 0,
    closeDelayMs: 300,
  });
  const tasks = useTaskPolling(visible);
  const sorted = tasks === null ? null : sortTasksRunningFirst(tasks);

  return (
    <>
      <button className={buttonClassName} title="任务" aria-label="任务" {...anchorProps}>
        <TaskIcon />
      </button>
      {visible && (
        <div className={styles.viewer} data-testid="task-viewer" {...panelProps}>
          <div className={styles.list}>
            {sorted === null ? (
              <LoadingIndicator text="加载中..." />
            ) : sorted.length === 0 ? (
              <div className={styles.empty}>暂无任务</div>
            ) : (
              <ul className={styles.items}>
                {sorted.map((task) => (
                  <TaskItem key={task.task_id} task={task} />
                ))}
              </ul>
            )}
          </div>
        </div>
      )}
    </>
  );
}
