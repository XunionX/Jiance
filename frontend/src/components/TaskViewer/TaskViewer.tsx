/**
 * Copyright 2026 Arayuz
 * SPDX-License-Identifier: AGPL-3.0-only
 */

/**
 * 任务进度查看器浮窗。
 *
 * 能力：
 * - 悬停侧栏任务入口按钮显示浮窗、移入浮窗保持、离开后延迟隐藏
 * - 浮窗显示期间按固定间隔轮询全部任务，列表页呈现百分比、任务显示名字与「详细信息」按钮，进度以卡片底色填充表达
 * - 浮窗内切换列表页与详细页，详细页呈现失败原因、标签表格与详情文本
 *
 * 契约：
 * - 只读展示，不提供任务创建、启动或停止操作
 * - 浮窗隐藏时不渲染任何节点且不发起任务查询，中止后不再发请求
 * - 仅由悬停触发，不设关闭按钮与其他关闭交互；详细页「返回」按钮属于查看器内部导航
 * - 请求失败保留上次取得的数据并继续轮询，从未成功取得数据时显示加载占位
 * - 任务按进行中优先、组内任务标识降序呈现
 * - 页面状态由本组件持有；隐藏后重开或当前详细任务不再出现在任务列表时回到列表页
 */
import { useEffect, useState } from 'react';
import { api } from '@/api/client';
import type { Task } from '@/api/types';
import { ChevronRightIcon, TaskIcon } from '@/components/icons';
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

function TaskItem({
  task,
  onOpenDetail,
}: {
  task: Task;
  onOpenDetail: (taskId: string) => void;
}) {
  const percent = taskProgressPercent(task.progress);
  return (
    <li className={styles.item} data-testid="task-viewer-item" data-status={task.status}>
      <div
        className={styles.progressFill}
        style={{ width: `${percent}%` }}
        aria-hidden="true"
      />
      <span className={styles.percent}>{percent}%</span>
      <span className={styles.separator} />
      <span className={styles.taskType}>{task.display_name}</span>
      <button
        type="button"
        className={styles.detailButton}
        title="详细信息"
        aria-label="详细信息"
        onClick={() => onOpenDetail(task.task_id)}
      >
        <ChevronRightIcon className={styles.detailIcon} />
      </button>
    </li>
  );
}

function TaskDetail({ task, onBack }: { task: Task; onBack: () => void }) {
  const tagEntries = Object.entries(task.tags);
  const failure = task.status === 'failed' ? task.failure_reason : null;
  return (
    <div className={styles.detail}>
      <div className={styles.detailHeader}>
        <button type="button" className={styles.backButton} onClick={onBack}>
          返回
        </button>
      </div>
      <div className={styles.detailContent}>
        {failure && <div className={styles.detailFailure}>{failure}</div>}
        {tagEntries.length > 0 ? (
          <table className={styles.tagTable}>
            <thead>
              <tr>
                <th>键</th>
                <th>值</th>
              </tr>
            </thead>
            <tbody>
              {tagEntries.map(([key, value]) => (
                <tr key={key}>
                  <td>{key}</td>
                  <td>{value}</td>
                </tr>
              ))}
            </tbody>
          </table>
        ) : (
          <div className={styles.detailEmpty}>无标签</div>
        )}
        {task.details !== null ? (
          <pre className={styles.detailText}>{JSON.stringify(task.details, null, 2)}</pre>
        ) : (
          <div className={styles.detailEmpty}>无详情</div>
        )}
      </div>
    </div>
  );
}

export function TaskViewer({ buttonClassName }: { buttonClassName: string }) {
  const { visible, anchorProps, panelProps } = useHoverVisibility({
    openDelayMs: 0,
    closeDelayMs: 300,
  });
  const tasks = useTaskPolling(visible);
  const sorted = tasks === null ? null : sortTasksRunningFirst(tasks);
  const [detailTaskId, setDetailTaskId] = useState<string | null>(null);
  const detailTask =
    detailTaskId === null
      ? null
      : (tasks?.find((task) => task.task_id === detailTaskId) ?? null);

  // 浮窗隐藏后重开回到列表页
  useEffect(() => {
    if (!visible) {
      // eslint-disable-next-line react-hooks/set-state-in-effect
      setDetailTaskId(null);
    }
  }, [visible]);

  // 轮询取得的列表不含当前详细任务时回到列表页
  useEffect(() => {
    if (detailTaskId !== null && detailTask === null) {
      // eslint-disable-next-line react-hooks/set-state-in-effect
      setDetailTaskId(null);
    }
  }, [detailTaskId, detailTask]);

  return (
    <>
      <button className={buttonClassName} title="任务" aria-label="任务" {...anchorProps}>
        <TaskIcon />
      </button>
      {visible && (
        <div className={styles.viewer} data-testid="task-viewer" {...panelProps}>
          {detailTask !== null ? (
            <TaskDetail task={detailTask} onBack={() => setDetailTaskId(null)} />
          ) : (
            <div className={styles.list}>
              {sorted === null ? (
                <LoadingIndicator text="加载中..." />
              ) : sorted.length === 0 ? (
                <div className={styles.empty}>暂无任务</div>
              ) : (
                <ul className={styles.items}>
                  {sorted.map((task) => (
                    <TaskItem
                      key={task.task_id}
                      task={task}
                      onOpenDetail={setDetailTaskId}
                    />
                  ))}
                </ul>
              )}
            </div>
          )}
        </div>
      )}
    </>
  );
}
