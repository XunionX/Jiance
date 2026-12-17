/**
 * Copyright 2026 Arayuz
 * SPDX-License-Identifier: AGPL-3.0-only
 */

/**
 * 通用确认对话框组件。
 *
 * 能力：
 * - 标题与消息展示
 * - 取消与确认动作
 * - 危险操作样式
 * - 打开时确认按钮聚焦
 */

import { useEffect, useRef } from 'react';
import styles from './ConfirmDialog.module.css';

interface ConfirmDialogProps {
  open: boolean;
  title: string;
  message: string;
  confirmLabel?: string;
  cancelLabel?: string;
  danger?: boolean;
  onConfirm: () => void;
  onCancel: () => void;
}

export function ConfirmDialog({
  open,
  title,
  message,
  confirmLabel = '确认',
  cancelLabel = '取消',
  danger = false,
  onConfirm,
  onCancel,
}: ConfirmDialogProps) {
  const confirmRef = useRef<HTMLButtonElement>(null);

  useEffect(() => {
    if (open) {
      confirmRef.current?.focus();
    }
  }, [open]);

  if (!open) return null;

  return (
    <div className={styles.backdrop} onPointerDown={onCancel}>
      <div className={styles.dialog} onPointerDown={(e) => e.stopPropagation()}>
        <div className={styles.title}>{title}</div>
        <p className={styles.body}>{message}</p>
        <div className={styles.actions}>
          <button className={styles.cancelBtn} onClick={onCancel}>
            {cancelLabel}
          </button>
          <button
            ref={confirmRef}
            className={`${styles.confirmBtn} ${danger ? styles.danger : ''}`}
            onClick={onConfirm}
          >
            {confirmLabel}
          </button>
        </div>
      </div>
    </div>
  );
}
