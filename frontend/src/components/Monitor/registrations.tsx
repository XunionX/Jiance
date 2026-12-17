/**
 * Copyright 2026 Arayuz
 * SPDX-License-Identifier: AGPL-3.0-only
 */

/**
 * 前端监控项注册模块。
 *
 * 职责：集中注册前端监控项。
 *
 * 能力：
 * - 声明各监控项的 id、label 与数据驱动方式
 */
import { api } from '@/api/client';
import type { PageCacheStats, IOCacheStats } from '@/api/types';
import { registerMonitorItem } from './monitorItems';
import { ROW_FILL_LAYOUT_TOKEN } from '@/displayModes/reader/RowFillMode';
import { formatBytes } from '@/lib/format';
import styles from './MonitorBar.module.css';

function pct(value: number, max: number): number {
  if (max === 0) return 0;
  return Math.min((value / max) * 100, 100);
}

function PageCacheView({ value }: { value: unknown }) {
  const v = value as PageCacheStats;
  return (
    <>
      <span className={styles.miniBar} data-testid="monitor-page-cache-entries">
        <span className={styles.miniTrack}>
          <span className={styles.miniFill} style={{ width: `${pct(v.entries, v.max_entries)}%` }} />
        </span>
        <span className={styles.miniText}>{v.entries} 条目</span>
      </span>
      <span className={styles.miniBar} data-testid="monitor-page-cache-bytes">
        <span className={styles.miniTrack}>
          <span className={styles.miniFill} style={{ width: `${pct(v.total_bytes, v.max_bytes)}%` }} />
        </span>
        <span className={styles.miniText}>{formatBytes(v.total_bytes)}</span>
      </span>
    </>
  );
}

function IOCacheView({ value }: { value: unknown }) {
  const v = value as IOCacheStats;
  return (
    <>
      <span className={styles.stat}>打开 {v.open_handles}</span>
      <span className={styles.divider}>|</span>
      <span className={styles.stat}>TTL {v.handle_ttl_secs}s</span>
      <span className={styles.divider}>|</span>
      <span className={styles.stat}>清理 {v.sweep_interval_secs}s</span>
    </>
  );
}

/** Page 缓存监控项（API 轮询驱动）。 */
registerMonitorItem({
  id: 'page_cache',
  label: 'Page 缓存',
  format: (value) => <PageCacheView value={value} />,
  poll: (signal) => api.monitoring.pageCache(signal),
});

/** IO 句柄监控项（API 轮询驱动）。 */
registerMonitorItem({
  id: 'io_handles',
  label: 'IO 句柄',
  format: (value) => <IOCacheView value={value} />,
  poll: (signal) => api.monitoring.ioCache(signal),
});

/** 行填充布局耗时监控项（Token 驱动，仅 reader 模式消费）。 */
registerMonitorItem({
  id: 'row_fill_layout',
  token: ROW_FILL_LAYOUT_TOKEN,
  label: '行填充 layout',
  format: (value) => ` ${Math.round(value as number)} ms`,
});
