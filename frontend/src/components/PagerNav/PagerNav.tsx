/**
 * Copyright 2026 Arayuz
 * SPDX-License-Identifier: AGPL-3.0-only
 */

/**
 * 分页导航控件：翻页按钮、页码显示与内联编辑、跳页弹窗。
 *
 * 能力：
 * - 翻页：按当前页区间启用/禁用上一页、下一页按钮
 * - 内联编辑：点击页码进入编辑态，Enter 确认、Esc 取消、失焦提交（越界值钳位到 [1, total]）
 * - 跳页弹窗：request_navigate 业务事件触发，非法页码提示后留在弹窗内
 *
 * 契约：
 * - current 为当前页区间 [start, end]（0-based 闭区间）；total <= 0 时页码显示 `- / -` 且翻页按钮禁用
 * - 编辑态与跳页弹窗打开期间推入 modal 上下文（Enter 映射 confirm、Esc 映射 cancel）
 */

import { useState, useRef, useEffect, useCallback } from 'react';
import { createPortal } from 'react-dom';
import { ChevronLeftIcon, ChevronRightIcon } from '@/components/icons';
import { useUIStore } from '@/stores/ui';
import { useToastStore } from '@/stores/toast';
import { CONTEXT_MODAL, onNativeEvent, pushContext } from '@/lib/native';
import styles from './PagerNav.module.css';

interface PagerNavProps {
  current: [number, number];
  total: number;
  onPrev: () => void;
  onNext: () => void;
  onGoTo: (page: number) => void;
  className?: string;
}

export function PagerNav({ current, total, onPrev, onNext, onGoTo, className }: PagerNavProps) {
  const [editing, setEditing] = useState(false);
  const [inputValue, setInputValue] = useState('');
  const inputRef = useRef<HTMLInputElement>(null);

  const [jumpOpen, setJumpOpen] = useState(false);
  const [jumpValue, setJumpValue] = useState('');
  const jumpInputRef = useRef<HTMLInputElement>(null);

  const [currentStart, currentEnd] = current;

  const canPrev = total > 0 && currentStart > 0;
  const canNext = total > 0 && currentEnd < total - 1;

  const isSingle = total > 0 && currentStart === currentEnd;
  const displayLabel = total <= 0
    ? '- / -'
    : isSingle
      ? `${currentStart + 1} / ${total}`
      : `${currentStart + 1}-${currentEnd + 1} / ${total}`;

  const startEditing = useCallback(() => {
    if (total <= 0) return;
    setInputValue(String(currentStart + 1));
    setEditing(true);
  }, [currentStart, total]);

  const commitEdit = useCallback(() => {
    setEditing(false);
    const parsed = parseInt(inputValue, 10);
    if (!isNaN(parsed)) {
      const clamped = Math.max(1, Math.min(parsed, total));
      onGoTo(clamped - 1);
    }
  }, [inputValue, total, onGoTo]);

  const cancelEdit = useCallback(() => {
    setEditing(false);
  }, []);

  // 最新回调经 ref 桥接（每次渲染后同步）：confirm 监听读取 ref 内的最新闭包。
  const commitEditRef = useRef(commitEdit);
  useEffect(() => {
    commitEditRef.current = commitEdit;
  });

  // 统一事件消费：进入编辑瞬间推入 modal 上下文（输入框内按键放行），聚焦输入框并全选
  // 当前页码一次；输入过程中 effect 不重跑（不再 focus/select/重复注册监听）。
  // Enter=确认跳页、Esc=取消编辑。不再在 input 上挂 onKeyDown。
  useEffect(() => {
    if (!editing) return;
    inputRef.current?.focus();
    inputRef.current?.select();
    const restore = pushContext({ mode: CONTEXT_MODAL, enterConfirm: true });
    const offConfirm = onNativeEvent('confirm', () => commitEditRef.current());
    const offCancel = onNativeEvent('cancel', cancelEdit);
    return () => {
      offConfirm();
      offCancel();
      restore();
    };
  }, [editing, cancelEdit]);

  const handleJumpConfirm = useCallback(() => {
    const parsed = parseInt(jumpValue, 10);
    if (isNaN(parsed) || parsed < 1 || parsed > total) {
      useToastStore.getState().showToast('无效页码，请重新输入');
      setJumpValue('');
      jumpInputRef.current?.focus();
      return;
    }
    onGoTo(parsed - 1);
    setJumpOpen(false);
  }, [jumpValue, total, onGoTo]);

  const handleJumpCancel = useCallback(() => {
    setJumpOpen(false);
  }, []);

  const handleJumpBackdrop = useCallback(() => {
    setJumpOpen(false);
  }, []);

  // 最新回调经 ref 桥接（每次渲染后同步）：confirm 监听读取 ref 内的最新闭包。
  const handleJumpConfirmRef = useRef(handleJumpConfirm);
  useEffect(() => {
    handleJumpConfirmRef.current = handleJumpConfirm;
  });

  // 统一事件消费：跳页弹窗打开瞬间推入 modal 上下文并聚焦输入框、全选一次；
  // 输入过程中 effect 不重跑（不再 focus/select/重复注册监听）。
  // Enter=确认跳转、Esc=取消关闭。不再在 input 上挂 onKeyDown。
  useEffect(() => {
    if (!jumpOpen) return;
    jumpInputRef.current?.focus();
    jumpInputRef.current?.select();
    const restore = pushContext({ mode: CONTEXT_MODAL, enterConfirm: true });
    const offConfirm = onNativeEvent('confirm', () => handleJumpConfirmRef.current());
    const offCancel = onNativeEvent('cancel', handleJumpCancel);
    return () => {
      offConfirm();
      offCancel();
      restore();
    };
  }, [jumpOpen, handleJumpCancel]);

  // 统一业务事件：请求跳转（J 键）→ 打开跳转对话框；页码内联编辑中不响应（对齐旧焦点路由语义：编辑时 J 落入输入框）
  useEffect(() => {
    const off = onNativeEvent('request_navigate', () => {
      if (total <= 0 || editing) return;
      if (useUIStore.getState().overlay === null) {
        setJumpValue(String(currentStart + 1));
        setJumpOpen(true);
      }
    });
    return off;
  }, [total, currentStart, editing]);

  return (
    <>
      <div className={`${styles.pagerNav} ${className ?? ''}`} data-testid="pager-nav">
        <button
          className={styles.arrow}
          disabled={!canPrev}
          onClick={onPrev}
          aria-label="上一页"
          data-testid="pager-prev"
        >
          <ChevronLeftIcon className={styles.arrowIcon} />
        </button>
        {editing ? (
          <input
            ref={inputRef}
            className={styles.pageInput}
            type="number"
            min={1}
            max={total}
            value={inputValue}
            onChange={(e) => setInputValue(e.target.value)}
            onBlur={commitEdit}
            onWheel={(e) => (e.target as HTMLElement).blur()}
            data-testid="pager-input"
          />
        ) : (
          <button className={styles.pageLabel} onClick={startEditing} data-testid="pager-label">
            {displayLabel}
          </button>
        )}
        <button
          className={styles.arrow}
          disabled={!canNext}
          onClick={onNext}
          aria-label="下一页"
          data-testid="pager-next"
        >
          <ChevronRightIcon className={styles.arrowIcon} />
        </button>
      </div>

      {/* 跳页弹窗经 portal 渲染到 document.body：全屏遮罩要走模态层（--z-modal），
          必须脱离状态栏（.status）DOM 树——.status 的 z-index（--z-chrome）自建层叠
          上下文，在其内渲染会把遮罩钳在控件层的层叠位置、到不了模态层的全局层级。
          React 合成事件仍沿 React 树冒泡，panel 内 stopPropagation 防止点击面板
          关闭遮罩的逻辑不受 portal 影响。 */}
      {jumpOpen && createPortal(
        <div className={styles.jumpBackdrop} onPointerDown={handleJumpBackdrop} data-testid="jump-backdrop">
          <div className={styles.jumpPanel} onPointerDown={(e) => e.stopPropagation()} data-testid="jump-panel">
            <span className={styles.jumpLabel}>跳到第</span>
            <input
              ref={jumpInputRef}
              className={styles.jumpInput}
              type="number"
              min={1}
              max={total}
              value={jumpValue}
              onChange={(e) => setJumpValue(e.target.value)}
              data-testid="jump-input"
            />
            <span className={styles.jumpLabel}>页（共 {total} 页）</span>
            <div className={styles.jumpButtons}>
              <button className={styles.jumpConfirm} onClick={handleJumpConfirm} data-testid="jump-confirm">确认</button>
              <button className={styles.jumpCancel} onClick={handleJumpCancel} data-testid="jump-cancel">取消</button>
            </div>
          </div>
        </div>,
        document.body,
      )}
    </>
  );
}
