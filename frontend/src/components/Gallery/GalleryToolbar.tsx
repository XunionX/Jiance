/**
 * Copyright 2026 Arayuz
 * SPDX-License-Identifier: AGPL-3.0-only
 */

/**
 * 画廊过滤工具栏：提供库根、搜索、标签筛选与清空过滤的输入入口。
 *
 * 能力：
 * - 提供库根、搜索、标签筛选与清空过滤的输入入口
 * - 过滤条件写入画廊卷列表状态并触发画廊重载；库根选项取自库根状态
 */
import { normalizeDisplayPath } from '@/api/types';
import { useGallery } from '@/components/Gallery/service';
import { useLibraryStore } from '@/stores/library';
import { useUIStore } from '@/stores/ui';
import styles from './GalleryToolbar.module.css';

export function GalleryToolbar() {
  const roots = useLibraryStore((s) => s.roots);
  const filterRoot = useGallery((s) => s.filterRoot);
  const filterQuery = useGallery((s) => s.filterQuery);
  const filterLabels = useGallery((s) => s.filterLabels);
  const setFilterRoot = useGallery((s) => s.setFilterRoot);
  const setFilterQueryDebounced = useGallery((s) => s.setFilterQueryDebounced);
  const clearFilters = useGallery((s) => s.clearFilters);
  const openOverlay = useUIStore((s) => s.openOverlay);

  const hasFilters = filterRoot !== null || filterQuery !== '' || filterLabels.length > 0;

  return (
    <div className={styles.toolbar}>
      {roots.length > 0 && (
        <select
          className={styles.select}
          value={filterRoot ?? ''}
          onChange={(e) => setFilterRoot(e.target.value ? Number(e.target.value) : null)}
        >
          <option value="">全部目录</option>
          {roots.map((r) => (
            <option key={r.id} value={r.id}>{normalizeDisplayPath(r.path)}</option>
          ))}
        </select>
      )}

      <input
        className={styles.filter}
        type="text"
        placeholder="搜索..."
        value={filterQuery}
        onChange={(e) => setFilterQueryDebounced(e.target.value)}
      />

      <button
        className={`${styles.filterBtn} ${filterLabels.length > 0 ? styles.filterBtnActive : ''}`}
        onClick={() => openOverlay('labelPicker')}
        title="标签筛选"
      >
        标签{filterLabels.length > 0 && <span className={styles.badge}>{filterLabels.length}</span>}
      </button>

      {hasFilters && (
        <button className={styles.clearBtn} onClick={clearFilters} title="清空筛选条件">
          清空
        </button>
      )}
    </div>
  );
}
