/**
 * Copyright 2026 Arayuz
 * SPDX-License-Identifier: AGPL-3.0-only
 */

/**
 * 侧栏功能入口。
 *
 * 能力：
 * - 提供监控、任务入口与浮窗、扫描、缩略图、阅读进度、标签与设置入口
 * - 提供完整扫描按钮与双图标扫描模式菜单
 *
 * 契约：
 * - 扫描模式取值与显示名来自后端扫描模式清单
 */

import { useEffect, useRef, useState } from 'react';
import { useUIStore } from '@/stores/ui';
import { useLibraryStore } from '@/stores/library';
import { useToastStore } from '@/stores/toast';
import { api } from '@/api/client';
import { useScanModes, useScanModeResolver } from '@/stores/scanModes';
import {
  FailedVolumesIcon,
  HelpCircleIcon,
  LightningIcon,
  MonitorIcon,
  ReadingProgressIcon,
  ResetIcon,
  ScanIcon,
  SettingsIcon,
  TagIcon,
  ThumbnailIcon,
} from '@/components/icons';
import { TaskViewer } from '@/components/TaskViewer/TaskViewer';
import { useHoverVisibility } from '@/lib/hoverVisibility';
import styles from './Sidebar.module.css';

const SCAN_LONG_PRESS_MS = 600;

export function Sidebar() {
  const openOverlay = useUIStore((s) => s.openOverlay);
  const toggleMonitor = useUIStore((s) => s.toggleMonitor);
  const triggerScan = useLibraryStore((s) => s.triggerScan);
  const scanning = useLibraryStore((s) => s.scanning);
  const showToast = useToastStore((s) => s.showToast);
  const [generating, setGenerating] = useState(false);
  const {
    visible: menuOpen,
    anchorProps: scanAnchorProps,
    show: showScanMenu,
    hide: closeScanMenu,
  } = useHoverVisibility({ openDelayMs: 0, closeDelayMs: 0 });
  const scanControlRef = useRef<HTMLDivElement>(null);
  const scanLongPressTimerRef = useRef<number | null>(null);
  const scanPressPointerIdRef = useRef<number | null>(null);
  const scanLongPressedRef = useRef(false);
  const suppressScanClickRef = useRef(false);
  const focusScanMenuItemRef = useRef(false);

  // 扫描模式取值来自后端清单。
  // 缺项时省略 mode，交后端默认处理；标签使用既有模式名称。
  const scanModes = useScanModes();
  const scanModeLabel = useScanModeResolver();
  const completeMode = scanModes[0]?.value;
  const quickMode = scanModes[1]?.value;
  const completeLabel = completeMode ? scanModeLabel(completeMode) : '完整扫描';
  const quickLabel = quickMode ? scanModeLabel(quickMode) : '快速扫描';

  useEffect(() => {
    if (!menuOpen) return;

    const handleOutsidePointerDown = (event: PointerEvent) => {
      if (event.target instanceof Node && !scanControlRef.current?.contains(event.target)) {
        closeScanMenu();
      }
    };
    const handleEscape = (event: KeyboardEvent) => {
      if (event.key === 'Escape') closeScanMenu();
    };

    document.addEventListener('pointerdown', handleOutsidePointerDown);
    document.addEventListener('keydown', handleEscape);
    return () => {
      document.removeEventListener('pointerdown', handleOutsidePointerDown);
      document.removeEventListener('keydown', handleEscape);
    };
  }, [menuOpen, closeScanMenu]);

  useEffect(() => {
    if (!menuOpen || !focusScanMenuItemRef.current) return;
    focusScanMenuItemRef.current = false;
    scanControlRef.current
      ?.querySelector<HTMLButtonElement>('[role="menuitem"]:not(:disabled)')
      ?.focus();
  }, [menuOpen]);

  useEffect(() => {
    return () => {
      if (scanLongPressTimerRef.current !== null) {
        window.clearTimeout(scanLongPressTimerRef.current);
      }
    };
  }, []);

  const runScan = (mode?: string) => {
    if (scanning) return;
    closeScanMenu();
    void triggerScan(mode);
  };

  const clearScanLongPress = () => {
    if (scanLongPressTimerRef.current !== null) {
      window.clearTimeout(scanLongPressTimerRef.current);
      scanLongPressTimerRef.current = null;
    }
    scanPressPointerIdRef.current = null;
  };

  const focusFirstScanMenuItem = () => {
    scanControlRef.current
      ?.querySelector<HTMLButtonElement>('[role="menuitem"]:not(:disabled)')
      ?.focus();
  };

  const openScanMenu = (focusFirstItem: boolean) => {
    if (menuOpen) {
      if (focusFirstItem) focusFirstScanMenuItem();
      return;
    }
    focusScanMenuItemRef.current = focusFirstItem;
    showScanMenu();
  };

  const handleScanPointerDown = (event: React.PointerEvent<HTMLButtonElement>) => {
    if (scanning || event.button !== 0) return;
    suppressScanClickRef.current = false;
    scanLongPressedRef.current = false;
    clearScanLongPress();
    scanPressPointerIdRef.current = event.pointerId;
    scanLongPressTimerRef.current = window.setTimeout(() => {
      scanLongPressTimerRef.current = null;
      scanLongPressedRef.current = true;
      showScanMenu();
    }, SCAN_LONG_PRESS_MS);
  };

  const handleControlPointerUp = (event: React.PointerEvent<HTMLDivElement>) => {
    if (event.pointerId !== scanPressPointerIdRef.current) return;
    clearScanLongPress();
    if (scanLongPressedRef.current) suppressScanClickRef.current = true;
  };

  const handleControlPointerCancel = (event: React.PointerEvent<HTMLDivElement>) => {
    if (event.pointerId !== scanPressPointerIdRef.current) return;
    clearScanLongPress();
    scanLongPressedRef.current = false;
    suppressScanClickRef.current = false;
  };

  const handleScanClick = () => {
    if (suppressScanClickRef.current) {
      suppressScanClickRef.current = false;
      return;
    }
    runScan(completeMode);
  };

  const handleScanKeyDown = (event: React.KeyboardEvent<HTMLButtonElement>) => {
    suppressScanClickRef.current = false;
    if (
      event.key === 'ArrowDown' ||
      event.key === 'ContextMenu' ||
      (event.key === 'F10' && event.shiftKey)
    ) {
      event.preventDefault();
      openScanMenu(true);
    }
  };

  const handleScanContextMenu = (event: React.MouseEvent<HTMLButtonElement>) => {
    event.preventDefault();
    if (scanning) return;
    openScanMenu(true);
  };

  const handleControlBlur = (event: React.FocusEvent<HTMLDivElement>) => {
    const nextTarget = event.relatedTarget;
    if (!(nextTarget instanceof Node) || !event.currentTarget.contains(nextTarget)) {
      closeScanMenu();
    }
  };

  const handleMenuKeyDown = (event: React.KeyboardEvent<HTMLDivElement>) => {
    if (event.key !== 'ArrowDown' && event.key !== 'ArrowUp') return;
    event.preventDefault();
    const items = Array.from(
      event.currentTarget.querySelectorAll<HTMLButtonElement>('[role="menuitem"]:not(:disabled)'),
    );
    if (items.length === 0) return;
    const currentIndex = items.indexOf(document.activeElement as HTMLButtonElement);
    const offset = event.key === 'ArrowDown' ? 1 : -1;
    const nextIndex = (currentIndex + offset + items.length) % items.length;
    items[nextIndex]?.focus();
  };

  const handleGenerateThumbnails = async () => {
    setGenerating(true);
    try {
      const res = await api.volumes.generateThumbnails();
      showToast(res.message);
    } catch (e) {
      const msg = e instanceof Error ? e.message : '启动失败';
      showToast(msg);
    } finally {
      setGenerating(false);
    }
  };

  return (
    <aside className={styles.sidebar}>
      <button
        className={styles.button}
        onClick={() => toggleMonitor()}
        title="监控"
        aria-label="监控"
      >
        <MonitorIcon />
      </button>
      <TaskViewer buttonClassName={styles.button ?? ''} />
      <div
        ref={scanControlRef}
        className={styles.scanControl}
        {...scanAnchorProps}
        onPointerLeave={(event) => {
          scanAnchorProps.onPointerLeave(event);
          clearScanLongPress();
          scanLongPressedRef.current = false;
        }}
        onPointerUp={handleControlPointerUp}
        onPointerCancel={handleControlPointerCancel}
        onBlur={handleControlBlur}
      >
        <button
          type="button"
          className={styles.button}
          onPointerDown={handleScanPointerDown}
          onClick={handleScanClick}
          onKeyDown={handleScanKeyDown}
          onContextMenu={handleScanContextMenu}
          disabled={scanning}
          title={`扫描书库：${completeLabel}`}
          aria-label="扫描书库"
          aria-haspopup="menu"
          aria-expanded={menuOpen}
          aria-controls="sidebar-scan-menu"
          id="sidebar-scan"
        >
          <ScanIcon />
        </button>
        {menuOpen && (
          <div
            id="sidebar-scan-menu"
            className={styles.scanMenu}
            role="menu"
            aria-label="扫描模式"
            onKeyDown={handleMenuKeyDown}
          >
            <button
              type="button"
              role="menuitem"
              className={styles.scanMenuItem}
              onClick={() => runScan(completeMode)}
              disabled={scanning}
              title={completeLabel}
              aria-label={completeLabel}
            >
              <ScanIcon />
            </button>
            <button
              type="button"
              role="menuitem"
              className={styles.scanMenuItem}
              onClick={() => runScan(quickMode)}
              disabled={scanning || !quickMode}
              title={quickLabel}
              aria-label={quickLabel}
            >
              <LightningIcon />
            </button>
          </div>
        )}
      </div>
      <button
        className={styles.button}
        onClick={handleGenerateThumbnails}
        disabled={generating}
        title="生成缩略图"
        aria-label="生成缩略图"
      >
        <ThumbnailIcon />
      </button>
      <button
        className={styles.button}
        onClick={() => openOverlay('progress')}
        title="阅读进度"
        aria-label="阅读进度"
      >
        <ReadingProgressIcon />
      </button>
      <button
        className={styles.button}
        onClick={() => openOverlay('labelManager')}
        title="标签管理"
        aria-label="标签管理"
      >
        <TagIcon />
      </button>
      <button
        className={styles.button}
        onClick={() => openOverlay('failedVolumes')}
        title="失败卷"
        aria-label="失败卷"
      >
        <FailedVolumesIcon />
      </button>
      <button
        className={styles.button}
        onClick={() => openOverlay('settings')}
        title="设置"
        aria-label="设置"
        id="sidebar-settings"
      >
        <SettingsIcon />
      </button>
      <button
        className={styles.button}
        onClick={() => openOverlay('resetData')}
        title="重置数据"
        aria-label="重置数据"
      >
        <ResetIcon />
      </button>
      <div className={styles.spacer} />
      <button
        className={styles.button}
        onClick={() => openOverlay('help')}
        title="快捷键帮助"
        aria-label="快捷键帮助"
      >
        <HelpCircleIcon />
      </button>
    </aside>
  );
}
