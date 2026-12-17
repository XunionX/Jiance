/**
 * Copyright 2026 Arayuz
 * SPDX-License-Identifier: AGPL-3.0-only
 */

/**
 * 画廊主容器：渲染工具栏、显示模式组件与分页栏（纯框架职责）。
 *
 * 能力：
 * - 依据当前显示模式渲染模式组件、工具栏与分页栏
 * - 滚轮 / 方向键翻页（画廊内容不自带滚动）
 * - 加载指示（基于画廊加载标记与总卷数）
 *
 * 契约：
 * - 一屏容量（每页卷数）不属本组件职责：由显示模式按自身布局测定、经 `getPageSize()`
 *   对外回答
 * - 卷列表不经本组件中转：画廊取到的一页直接经当前显示模式的 `drawPage()` 交付
 * - 翻页一律经画廊状态 `setPage()`（滚轮 / 方向键与分页栏共用）
 */
import { useEffect, useRef } from 'react';
import { useNavigate } from 'react-router-dom';
import { getDisplayMode, useGallery, useGallerySettings } from '@/components/Gallery/service';
import { GalleryToolbar } from './GalleryToolbar';
import { PagerBar } from './PagerBar';
import { LoadingIndicator } from '../LoadingIndicator/LoadingIndicator';
import { onNativeEvent } from '@/lib/native';
import styles from './GalleryHost.module.css';

export function GalleryHost() {
  const loading = useGallery((s) => s.loading);
  const totalVolumes = useGallery((s) => s.totalVolumes);
  const selectedVolumeId = useGallery((s) => s.selectedVolumeId);
  const selectVolume = useGallery((s) => s.selectVolume);
  const navigate = useNavigate();
  const contentRef = useRef<HTMLDivElement>(null);
  const lastWheelTime = useRef(0);

  // 显示模式切换后本组件需重渲染：订阅设置运行态。当前模式声明按运行态当下值取，
  // 不硬编码任何模式标识作兜底
  const { displayMode } = useGallerySettings();
  const modeDef = getDisplayMode(displayMode);
  const ModeComponent = modeDef && !modeDef.disabled ? modeDef.component : undefined;

  // 统一业务事件：翻页下/上。画廊内容不自带滚动，滚轮/方向键直接翻页（防抖避免连翻）。
  useEffect(() => {
    const off = onNativeEvent('turn_page_down', () => {
      const now = Date.now();
      if (now - lastWheelTime.current < 400) return;
      lastWheelTime.current = now;
      const st = useGallery.getState();
      if (st.currentPage < st.totalPages - 1) st.setPage(st.currentPage + 1);
    }, { element: contentRef.current });
    return off;
  }, []);

  useEffect(() => {
    const off = onNativeEvent('turn_page_up', () => {
      const now = Date.now();
      if (now - lastWheelTime.current < 400) return;
      lastWheelTime.current = now;
      const st = useGallery.getState();
      if (st.currentPage > 0) st.setPage(st.currentPage - 1);
    }, { element: contentRef.current });
    return off;
  }, []);

  return (
    <div className={styles.host}>
      <GalleryToolbar />
      <div className={styles.content} ref={contentRef}>
        {ModeComponent ? (
          <ModeComponent
            selectedVolumeId={selectedVolumeId}
            onSelectVolume={(id) => selectVolume(id)}
            onOpenVolume={(vol) => navigate(`/read/${vol.id}`)}
          />
        ) : null}
        {/* 尚无任何卷数据（总卷数为 0）时的首次加载以指示层覆盖内容区；翻页等其他加载
            期间保留当前网格，由显示模式组件自身持续渲染。 */}
        {loading && totalVolumes === 0 && (
          <LoadingIndicator className={styles.loadingOverlay} />
        )}
      </div>
      <PagerBar />
    </div>
  );
}
