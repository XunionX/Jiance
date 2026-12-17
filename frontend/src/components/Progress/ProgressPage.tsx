/**
 * Copyright 2026 Arayuz
 * SPDX-License-Identifier: AGPL-3.0-only
 */

import { useState, useMemo } from 'react';
import { useToastStore } from '@/stores/toast';
import { ConfirmDialog } from '@/components/ConfirmDialog/ConfirmDialog';
import {
  clearProgress,
  deleteProgress,
  listProgress,
  type ProgressEntry,
} from '@/components/ProgressStore/service';
import styles from './ProgressPage.module.css';

type SortField = 'lastViewedAt' | 'title';

function formatTime(ts: number): string {
  if (!ts) return '未知';
  const now = Date.now();
  const diff = now - ts;
  const minute = 60000;
  const hour = 3600000;
  const day = 86400000;

  if (diff < minute) return '刚刚';
  if (diff < hour) return `${Math.floor(diff / minute)} 分钟前`;
  if (diff < day) return `${Math.floor(diff / hour)} 小时前`;
  if (diff < 30 * day) return `${Math.floor(diff / day)} 天前`;

  const d = new Date(ts);
  const m = String(d.getMonth() + 1).padStart(2, '0');
  const dd = String(d.getDate()).padStart(2, '0');
  return `${m}-${dd}`;
}

export function ProgressPage() {
  const showToast = useToastStore((s) => s.showToast);

  const [sortField, setSortField] = useState<SortField>('lastViewedAt');
  const [version, setVersion] = useState(0);
  const [clearConfirmOpen, setClearConfirmOpen] = useState(false);

  const entries = useMemo(() => {
    void version;
    const list: { volumeId: number; entry: ProgressEntry }[] = listProgress();
    if (sortField === 'lastViewedAt') {
      list.sort((a, b) => b.entry.lastViewedAt - a.entry.lastViewedAt);
    } else {
      list.sort((a, b) => a.entry.title.localeCompare(b.entry.title, 'zh'));
    }
    return list;
  }, [sortField, version]);

  const handleDelete = (volumeId: number) => {
    deleteProgress(volumeId);
    setVersion((v) => v + 1);
    showToast('已删除');
  };

  const handleClearAll = () => {
    clearProgress();
    setVersion((v) => v + 1);
    setClearConfirmOpen(false);
    showToast('已清除所有记录');
  };

  return (
    <div className={styles.content}>
      <div className={styles.actions}>
        <select
          className={styles.sortSelect}
          value={sortField}
          onChange={(e) => setSortField(e.target.value as SortField)}
        >
          <option value="lastViewedAt">按最近阅读</option>
          <option value="title">按名称排序</option>
        </select>
        {entries.length > 0 && (
          <button className={styles.clearAllBtn} onClick={() => setClearConfirmOpen(true)}>
            全部清理
          </button>
        )}
      </div>

      {entries.length === 0 ? (
        <div className={styles.empty}>暂无阅读记录</div>
      ) : (
        <div className={styles.table}>
          <div className={styles.tableHeader}>
            <span className={styles.colTitle}>标题</span>
            <span className={styles.colProgress}>进度</span>
            <span className={styles.colTime}>最后阅读</span>
            <span className={styles.colAction}>操作</span>
          </div>
          {entries.map(({ volumeId, entry }) => (
            <div key={volumeId} className={styles.tableRow}>
              <span className={styles.colTitle} title={entry.title}>
                {entry.title}
              </span>
              <span className={styles.colProgress}>
                {entry.totalPages > 0
                  ? `${Math.min(entry.lastPage + 1, entry.totalPages)} / ${entry.totalPages}`
                  : `${entry.lastPage} / ?`}
              </span>
              <span className={styles.colTime}>
                {formatTime(entry.lastViewedAt)}
              </span>
              <span className={styles.colAction}>
                <button
                  className={styles.deleteBtn}
                  onClick={() => handleDelete(volumeId)}
                  title="删除此记录"
                >
                  ✕
                </button>
              </span>
            </div>
          ))}
        </div>
      )}
      <ConfirmDialog
        open={clearConfirmOpen}
        title="确认清理"
        message="确定清除所有阅读记录？"
        confirmLabel="全部清理"
        danger
        onConfirm={handleClearAll}
        onCancel={() => setClearConfirmOpen(false)}
      />
    </div>
  );
}
