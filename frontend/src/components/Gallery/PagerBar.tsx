/**
 * Copyright 2026 Arayuz
 * SPDX-License-Identifier: AGPL-3.0-only
 */

/**
 * 画廊页脚分页与展示控制栏：排序、显示模式控制，以及分页导航。
 *
 * 能力：
 * - 排序、显示模式控制（取值经 `useGallerySettings()` 订阅；改动经 `setSortBy()` /
 *   `setDisplayMode()` 落持久化，并经 `refreshGallery()` 驱动重载）
 * - 分页导航（翻页一律经画廊状态的 `setPage()`）
 *
 * 契约：
 * - 显示模式选项来自 `listDisplayModes()`、排序选项来自 `listSortOptions()`，
 *   本组件不另立取值清单、不读句柄的字段定义
 * - 当前页 / 总页数 / 总卷数取自画廊状态
 * - 上一页 / 下一页 / 跳页一律经画廊状态的 `setPage()` 发起；每页卷数向当前显示模式取，
 *   本组件不参与
 */
import { PagerNav } from '@/components/PagerNav/PagerNav';
import {
  listDisplayModes,
  listSortOptions,
  setDisplayMode,
  setSortBy,
  useGallery,
  useGallerySettings,
} from '@/components/Gallery/service';
import { GallerySortKey } from '@/stores/frontendSettings';
import styles from './PagerBar.module.css';

export function PagerBar() {
  const currentPage = useGallery((s) => s.currentPage);
  const totalPages = useGallery((s) => s.totalPages);
  const totalVolumes = useGallery((s) => s.totalVolumes);
  const refreshGallery = useGallery((s) => s.refreshGallery);
  const setPage = useGallery((s) => s.setPage);
  const { sortBy, displayMode } = useGallerySettings();
  const sortOptions = listSortOptions();

  if (totalVolumes === 0) return null;

  const handleSortChange = (value: string) => {
    setSortBy(value as GallerySortKey);
    refreshGallery();
  };

  return (
    <div className={styles.bar}>
      <div className={styles.left}>
        <span className={styles.total}>共 {totalVolumes} 卷</span>
      </div>

      <div className={styles.right}>
        <select
          className={styles.displaySelect}
          value={displayMode}
          onChange={(e) => {
            setDisplayMode(e.target.value);
            refreshGallery();
          }}
        >
          {listDisplayModes().map(mode => (
            <option key={mode.id} value={mode.id} disabled={!!mode.disabled}>
              {mode.label}
            </option>
          ))}
        </select>
        <select
          className={styles.sortSelect}
          value={sortBy}
          onChange={(e) => handleSortChange(e.target.value)}
        >
          {sortOptions.map(opt => (
            <option key={opt.value} value={opt.value}>{opt.label}</option>
          ))}
        </select>
        <PagerNav
          current={[currentPage, currentPage]}
          total={totalPages}
          onPrev={() => setPage(currentPage - 1)}
          onNext={() => setPage(currentPage + 1)}
          onGoTo={setPage}
        />
      </div>
    </div>
  );
}
