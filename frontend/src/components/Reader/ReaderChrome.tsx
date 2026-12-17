/**
 * Copyright 2026 Arayuz
 * SPDX-License-Identifier: AGPL-3.0-only
 */

import { useEffect, useState } from 'react';
import type { RefObject } from 'react';
import { ArrowLeftIcon, InfoIcon, PlayIcon, ToolbarIcon, TranslateIcon } from '@/components/icons';
import { PagerNav } from '@/components/PagerNav/PagerNav';
import { ReaderMessages } from './ReaderMessages';
import { messageService } from './messageService';
import { getDisplayMode, listDisplayModes, readerSettings } from './service';
import { CONTEXT_MODAL, onNativeEvent, pushContext } from '@/lib/native';
import { normalizeDisplayPath, type VolumeInfo } from '@/api/types';
import { labelTypeClassName } from '@/constants';
import type { ZoomMode } from '@/stores/frontendSettings';
import { useVolumeKindResolver } from '@/stores/volumeKinds';
import styles from './ReaderChrome.module.css';

/**
 * 阅读器底部状态栏 UI：翻页导航、显示/缩放模式切换、卷信息浮窗与消息窗口。
 *
 * 能力：
 * - 翻页导航
 * - 显示/缩放模式切换
 * - 开关入口：自动翻译与图片工具栏各一个独立开关按钮（自动翻译开关由阅读器持有，图片工具栏
 *   归图片模块全局运行态）
 * - 卷信息浮窗（完整标题、来源路径、类型、页数、标签）
 * - 承载阅读器消息窗口（与控件行同为浮层子节点，自身状态由消息服务持有）
 *
 * 注意：zoom_mode 的 options 取自阅读器设置声明（因需按当前显示模式的
 * supportedZoomModes 过滤缩放选项）；display_mode 的 options 由本组件按模式注册表映射。
 *
 * 契约：
 * - volumeInfo 为 null（卷信息不可用）时浮窗字段显示「—」占位
 * - translationEnabled 是阅读器持有的开关当前状态、toolbarEnabled 是图片模块全局运行态的当前
 *   值：本组件只按它呈现按钮高亮、把点击交回切换动作，两者互不影响；开关的归属与生命周期见
 *   docs/阅读器.md
 * - 控件行背景区域不接收指针事件，仅各分组容器与其中控件可点击
 *   （控件行空白处点击穿透到阅读区）
 * - 控件行带半透明黑底板（--reader-chrome-bg、圆角同卷信息浮窗）
 * - 浮窗与遮罩渲染在控件行 DOM 子树之外：不参与控件行布局；浮窗自控件行上方展开
 *   （底边不越过控件行上缘、右缘与控件行右缘对齐），遮罩覆盖整个视口，外部点击
 *   （含控件行区域）只关闭浮窗、不穿透到下层控件；点击浮窗内部不关闭
 * - 浮窗打开期间推入 modal 上下文：Esc 关闭浮窗（不触发阅读器返回），
 *   翻页业务事件（键盘/滚轮）被上下文翻译屏蔽
 * - 状态暴露（供 e2e 断言）：控件行 data-testid="status-bar"、
 *   信息图标按钮 data-testid="reader-info-btn"（title 属性 = 当前卷标题）、
 *   自动翻译开关 data-testid="translate-toggle"、图片工具栏开关 data-testid="toolbar-toggle"、
 *   浮窗面板 data-testid="reader-info-popup"（关闭时从 DOM 移除）、浮窗内完整标题
 *   data-testid="reader-title"、全屏遮罩 data-testid="reader-info-backdrop"
 */

// 标签类型对应的颜色样式类（未匹配类型不附加样式类）
function labelTypeClass(type: string): string {
  return styles[labelTypeClassName(type)] ?? '';
}

interface ReaderChromeProps {
  /** 状态栏控件行元素引用（供阅读器判定状态栏区域，结构化引用而非测试钩子） */
  statusBarRef: RefObject<HTMLDivElement>;
  /** 当前卷完整信息；null = 信息不可用（打开失败等），浮窗字段显示「—」占位、信息按钮 title 为空字符串 */
  volumeInfo: VolumeInfo | null;
  zoomMode: string;
  displayMode: string;
  pageRange: [number, number];
  totalPages: number;
  onClose: () => void;
  onZoomModeChange: (mode: ZoomMode) => void;
  onDisplayModeChange: (mode: string) => void;
  onPrevPage: () => void;
  onNextPage: () => void;
  onGoToPage: (page: number) => void;
  onAutoPlayToggle?: () => void;
  /** 自动翻译开关当前状态（状态栏开关按钮高亮） */
  translationEnabled: boolean;
  onTranslateToggle: () => void;
  /** 图片工具栏开关当前状态（状态栏开关按钮高亮）；开关键值归图片模块全局运行态，本组件只呈现并交回切换动作 */
  toolbarEnabled: boolean;
  onToolbarToggle: () => void;
}

export function ReaderChrome({ statusBarRef, volumeInfo, zoomMode, displayMode, pageRange, totalPages, onClose, onZoomModeChange, onDisplayModeChange, onPrevPage, onNextPage, onGoToPage, onAutoPlayToggle, translationEnabled, onTranslateToggle, toolbarEnabled, onToolbarToggle }: ReaderChromeProps) {
  const zoomOptions = readerSettings.fields.find((f) => f.key === 'zoom_mode')?.options;

  // 显示模式选项按模式注册表映射（`display_mode` 字段不声明选项）
  const displayOptions = listDisplayModes().map(mode => ({ value: mode.id, label: mode.label }));

  const modeDef = getDisplayMode(displayMode);
  const supportedZoom = modeDef?.supportedZoomModes;
  const filteredZoomOptions = supportedZoom
    ? zoomOptions?.filter(o => supportedZoom.includes(o.value))
    : zoomOptions;

  // 卷类型显示名取自卷类型清单来源；接口不可用时降级回显取值
  const volumeKindLabel = useVolumeKindResolver();
  const sourceKindLabel = volumeKindLabel(volumeInfo?.source_kind ?? '');

  const [infoOpen, setInfoOpen] = useState(false);

  // 浮窗打开期间推入 modal 上下文并向阅读器让出事件翻译：Esc 映射为 cancel
  // （关闭浮窗，不触发阅读器返回），方向键/滚轮不再映射翻页业务事件；关闭时还原。
  useEffect(() => {
    if (!infoOpen) return;
    const restore = pushContext({ mode: CONTEXT_MODAL });
    const offCancel = onNativeEvent('cancel', () => setInfoOpen(false));
    return () => {
      offCancel();
      restore();
    };
  }, [infoOpen]);

  return (
    <div className={styles.overlay}>
      {/* 控件行：背景区域不接收指针事件，仅各分组容器与其中控件可点击，
          控件行空白处点击穿透到阅读区 */}
      <div className={styles.status} data-testid="status-bar" ref={statusBarRef}>
        <div className={styles.group}>
          <button
            className={styles.backButton}
            onClick={onClose}
            title="返回画廊 (Esc)"
            aria-label="返回画廊"
          >
            <ArrowLeftIcon className={styles.icon} />
          </button>
          <button
            className={styles.infoButton}
            data-testid="reader-info-btn"
            onClick={() => setInfoOpen((v) => !v)}
            title={volumeInfo?.display_title ?? ''}
            aria-label="卷信息"
            aria-expanded={infoOpen}
            type="button"
          >
            <InfoIcon className={styles.icon} />
          </button>
        </div>
        <div className={styles.group}>
          <select
            className={styles.combo}
            value={displayMode}
            onChange={(e) => {
              const val = e.target.value;
              const mode = getDisplayMode(val);
              if (mode?.disabled) {
                // 选中未实现的显示模式：经消息服务发一条一次性提示（每次选择各成一条）
                messageService.notify(
                  typeof mode.disabled === 'string' ? mode.disabled : '该模式尚未实现',
                );
                return;
              }
              onDisplayModeChange(val);
            }}
          >
            {displayOptions?.map(opt => (
              <option key={opt.value} value={opt.value}>{opt.label}</option>
            ))}
          </select>
          <select
            className={styles.combo}
            value={zoomMode}
            onChange={(e) => onZoomModeChange(e.target.value as ZoomMode)}
          >
            {filteredZoomOptions?.map(opt => (
              <option key={opt.value} value={opt.value}>{opt.label}</option>
            ))}
          </select>
        </div>
        <div className={styles.group}>
          <PagerNav
            className={styles.readerPagerNav}
            current={pageRange}
            total={totalPages}
            onPrev={onPrevPage}
            onNext={onNextPage}
            onGoTo={onGoToPage}
          />
          <button
            className={styles.translateButton}
            data-testid="translate-toggle"
            data-active={translationEnabled ? 'true' : 'false'}
            onClick={onTranslateToggle}
            title="自动翻译 (T)"
            aria-label="自动翻译"
            aria-pressed={translationEnabled}
            type="button"
          >
            <TranslateIcon className={styles.icon} />
          </button>
          <button
            className={styles.toolbarButton}
            data-testid="toolbar-toggle"
            data-active={toolbarEnabled ? 'true' : 'false'}
            onClick={onToolbarToggle}
            title="图片工具栏"
            aria-label="图片工具栏"
            aria-pressed={toolbarEnabled}
            type="button"
          >
            <ToolbarIcon className={styles.icon} />
          </button>
          <button
            className={styles.autoPlayBtn}
            onClick={onAutoPlayToggle}
            title="自动播放 (A)"
            aria-label="自动播放"
            data-testid="auto-play-toggle"
            type="button"
          >
            <PlayIcon className={styles.icon} />
          </button>
        </div>
      </div>
      {/* 消息窗口同样是控件行的兄弟节点：绝对定位、自控件行上缘向上展开、右缘与其对齐，
          宽度取操作框宽度的固定比例；无消息时自身不渲染 */}
      <ReaderMessages />
      {/* 浮窗与遮罩是控件行的兄弟节点（不进入控件行 DOM 子树、不参与其 flex 布局）。
          遮罩经 click 关闭而非 pointerdown：点击由遮罩自身消费，不会在关闭瞬间穿透到
          点击下方露出的控件（点击图标只关闭、不重开）。 */}
      {infoOpen && (
        <>
          <div
            className={styles.infoBackdrop}
            data-testid="reader-info-backdrop"
            onClick={() => setInfoOpen(false)}
          />
          <div
            className={styles.infoPopup}
            data-testid="reader-info-popup"
            role="dialog"
            aria-label="卷信息"
          >
            <div className={styles.infoTitle} data-testid="reader-title">
              {volumeInfo?.display_title ?? '—'}
            </div>
            <div className={styles.infoRow}>
              <span className={styles.infoKey}>来源</span>
              <span className={styles.infoValue} data-testid="reader-info-path">
                {volumeInfo ? normalizeDisplayPath(volumeInfo.source_path) : '—'}
              </span>
            </div>
            <div className={styles.infoRow}>
              <span className={styles.infoKey}>类型</span>
              <span className={styles.infoValue} data-testid="reader-info-kind">
                {volumeInfo ? sourceKindLabel : '—'}
              </span>
            </div>
            <div className={styles.infoRow}>
              <span className={styles.infoKey}>页数</span>
              <span className={styles.infoValue} data-testid="reader-info-pages">
                {volumeInfo ? volumeInfo.page_count : '—'}
              </span>
            </div>
            {volumeInfo && volumeInfo.labels.length > 0 && (
              <div className={styles.infoLabels} data-testid="reader-info-labels">
                {volumeInfo.labels.map((label) => (
                  <span
                    key={label.id}
                    className={`${styles.infoLabel} ${labelTypeClass(label.type)}`}
                    data-testid="reader-info-label"
                  >
                    <span className={`${styles.infoLabelDot} ${labelTypeClass(label.type)}`} />
                    {label.name}
                  </span>
                ))}
              </div>
            )}
          </div>
        </>
      )}
    </div>
  );
}
