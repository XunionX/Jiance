/**
 * Copyright 2026 Arayuz
 * SPDX-License-Identifier: AGPL-3.0-only
 */

/**
 * 失败卷弹窗内容组件（Overlay 内容组件，`overlay === 'failedVolumes'` 时渲染）。
 *
 * 能力：
 * - 失败卷分页列表：展示显示标题与源路径，支持上一页 / 下一页并展示总数
 * - 行内刷新（重新索引）：成功移除该行并刷新画廊，失败记录本次原因并自动展示行内错误信息
 * - 行内清理：清除该行本次错误原因，清理按钮回到不可选
 *
 * 契约：
 * - 列表经卷清单分页查询的失败状态过滤取得（每页 24 条），分页口径与卷清单一致
 * - 行内两个动作按钮为固定语义的图标按钮：刷新（重新索引）与清理（清理错误信息）
 * - 错误原因与进行中标记仅为组件本地会话状态：弹窗关闭或页面刷新即回到初始，不持久化
 */
import { useEffect, useRef, useState } from 'react';
import { api } from '@/api/client';
import type { VolumeInfo } from '@/api/types';
import { useGallery } from '@/components/Gallery/service';
import { useToastStore } from '@/stores/toast';
import { ClearIcon, RefreshIcon } from '@/components/icons';
import { LoadingIndicator } from '../LoadingIndicator/LoadingIndicator';
import styles from './FailedVolumes.module.css';

const PER_PAGE = 24;

export function FailedVolumes() {
  const showToast = useToastStore((s) => s.showToast);

  const [page, setPage] = useState(0);
  const [items, setItems] = useState<VolumeInfo[]>([]);
  const [total, setTotal] = useState(0);
  const [loadedKey, setLoadedKey] = useState<string | null>(null);
  const [reloadKey, setReloadKey] = useState(0);
  const [reindexingIds, setReindexingIds] = useState<Set<number>>(new Set());
  const [errors, setErrors] = useState<Record<number, string>>({});
  // 重新索引成功后的列表刷新标记：刷新响应为空且非第 0 页时回退上一页重新加载
  const fallbackOnEmptyRef = useRef(false);

  const loadKey = `${page}:${reloadKey}`;
  const loading = loadedKey !== loadKey;

  // 打开与页码变化时加载失败卷列表；清理时中止在途请求
  useEffect(() => {
    const ac = new AbortController();
    (async () => {
      try {
        const res = await api.volumes.list({ failed: true, page, per_page: PER_PAGE }, ac.signal);
        if (ac.signal.aborted) return;
        if (fallbackOnEmptyRef.current && res.items.length === 0 && page > 0) {
          fallbackOnEmptyRef.current = false;
          setPage(page - 1);
          return;
        }
        fallbackOnEmptyRef.current = false;
        setItems(res.items);
        setTotal(res.total);
      } catch (e) {
        if (e instanceof DOMException && e.name === 'AbortError') return;
        if (!ac.signal.aborted) {
          showToast(e instanceof Error ? e.message : '加载失败');
        }
      } finally {
        if (!ac.signal.aborted) setLoadedKey(`${page}:${reloadKey}`);
      }
    })();
    return () => ac.abort();
  }, [page, reloadKey, showToast]);

  const setRowReindexing = (volumeId: number, active: boolean) => {
    setReindexingIds((prev) => {
      const next = new Set(prev);
      if (active) next.add(volumeId);
      else next.delete(volumeId);
      return next;
    });
  };

  const clearRowError = (volumeId: number) => {
    setErrors((prev) => {
      if (!(volumeId in prev)) return prev;
      const next = { ...prev };
      delete next[volumeId];
      return next;
    });
  };

  const goToPage = (next: number) => {
    fallbackOnEmptyRef.current = false;
    setPage(next);
  };

  const handleReindex = async (volumeId: number) => {
    setRowReindexing(volumeId, true);
    try {
      const res = await api.volumes.reindex(volumeId);
      if (res.ok) {
        setRowReindexing(volumeId, false);
        clearRowError(volumeId);
        setItems((prev) => prev.filter((v) => v.id !== volumeId));
        setTotal((prev) => Math.max(0, prev - 1));
        useGallery.getState().refreshGallery();
        fallbackOnEmptyRef.current = true;
        setReloadKey((k) => k + 1);
      } else {
        setRowReindexing(volumeId, false);
        setErrors((prev) => ({ ...prev, [volumeId]: res.error }));
      }
    } catch (e) {
      if (e instanceof DOMException && e.name === 'AbortError') return;
      setRowReindexing(volumeId, false);
      showToast(e instanceof Error ? e.message : '重新索引失败');
    }
  };

  const hasNext = (page + 1) * PER_PAGE < total;

  return (
    <div className={styles.content}>
      <div className={styles.list}>
        {loading && items.length === 0 ? (
          <LoadingIndicator />
        ) : items.length === 0 ? (
          <div className={styles.empty}>暂无失败卷</div>
        ) : (
          items.map((volume) => {
            const error = errors[volume.id];
            const reindexing = reindexingIds.has(volume.id);
            return (
              <div key={volume.id} className={styles.row}>
                <div className={styles.rowMain}>
                  <div className={styles.info}>
                    <span className={styles.title} title={volume.display_title}>
                      {volume.display_title}
                    </span>
                    <span className={styles.path} title={volume.source_path}>
                      {volume.source_path}
                    </span>
                  </div>
                  <div className={styles.actions}>
                    <button
                      className={styles.iconBtn}
                      onClick={() => void handleReindex(volume.id)}
                      disabled={reindexing}
                      title="重新索引"
                      aria-label="重新索引"
                    >
                      <RefreshIcon />
                    </button>
                    <button
                      className={styles.iconBtn}
                      onClick={() => clearRowError(volume.id)}
                      disabled={error === undefined}
                      title="清理错误信息"
                      aria-label="清理错误信息"
                    >
                      <ClearIcon />
                    </button>
                  </div>
                </div>
                {error !== undefined && (
                  <div className={styles.errorText}>{error}</div>
                )}
              </div>
            );
          })
        )}
      </div>

      <div className={styles.pager}>
        <span>共 {total} 条</span>
        <div className={styles.pagerButtons}>
          <button
            className={styles.pageBtn}
            onClick={() => goToPage(page - 1)}
            disabled={page === 0}
          >
            上一页
          </button>
          <span>{page + 1}</span>
          <button
            className={styles.pageBtn}
            onClick={() => goToPage(page + 1)}
            disabled={!hasNext}
          >
            下一页
          </button>
        </div>
      </div>
    </div>
  );
}
