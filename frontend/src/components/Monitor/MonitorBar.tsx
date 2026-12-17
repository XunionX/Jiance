/**
 * Copyright 2026 Arayuz
 * SPDX-License-Identifier: AGPL-3.0-only
 */

/**
 * 监控栏组件。
 *
 * 能力：
 * - 渲染全局注册的监控项
 * - 管理 API 轮询生命周期
 * - 按 Token 活跃状态过滤显示项
 */
import { useEffect } from 'react';
import type { ReactNode } from 'react';
import { useUIStore } from '@/stores/ui';
import { useMonitorStore } from '@/stores/monitor';
import { useMonitorTokens } from '@/stores/monitorTokens';
import { LoadingIndicator } from '../LoadingIndicator/LoadingIndicator';
import { getMonitorItems, type MonitorItemDef } from './monitorItems';
import styles from './MonitorBar.module.css';

const POLL_INTERVAL_MS = 2000;

function MonitorSection({ item }: { item: MonitorItemDef }) {
  const value = useMonitorStore((s) => s.values[item.id]?.value);
  return (
    <div className={styles.section} data-monitor-id={item.id}>
      <span className={styles.label}>{item.label}</span>
      <span className={styles.metrics}>
        {value === undefined ? (
          <LoadingIndicator text="..." inline />
        ) : (
          (item.format(value) as ReactNode)
        )}
      </span>
    </div>
  );
}

/** 监控轮询生命周期：仅对提供 poll 的项按固定间隔拉取并写入 store；栏隐藏时中止并清理，除 AbortError 外错误静默忽略。 */
function useMonitorPolling() {
  const show = useUIStore((s) => s.showMonitor);
  useEffect(() => {
    if (!show) return;
    const ac = new AbortController();
    let cancelled = false;

    async function tick() {
      while (!cancelled) {
        for (const item of getMonitorItems()) {
          if (!item.poll) continue;
          try {
            const v = await item.poll(ac.signal);
            if (!cancelled) useMonitorStore.getState().record(item.id, v);
          } catch (err) {
            if (err instanceof DOMException && err.name === 'AbortError') return;
          }
        }
        await new Promise((r) => setTimeout(r, POLL_INTERVAL_MS));
      }
    }

    tick();
    return () => {
      cancelled = true;
      ac.abort();
    };
  }, [show]);
}

export function MonitorBar() {
  const show = useUIStore((s) => s.showMonitor);
  const toggle = useUIStore((s) => s.toggleMonitor);
  const activeTokens = useMonitorTokens((s) => s.active);

  useMonitorPolling();

  if (!show) {
    return <div className={styles.bar} data-testid="monitor-bar" hidden />;
  }

  // 过滤显示：无 token 的项始终显示；有 token 的项仅当其 Token 在 active 集合中时显示
  const items = getMonitorItems().filter(
    (item) => !item.token || activeTokens.has(item.token),
  );

  return (
    <div className={`${styles.bar} ${styles.open}`} data-testid="monitor-bar">
      <div className={styles.inner}>
        {items.map((item) => (
          <MonitorSection key={item.id} item={item} />
        ))}
        <button className={styles.closeBtn} onClick={toggle} title="关闭监控">
          ✕
        </button>
      </div>
    </div>
  );
}
