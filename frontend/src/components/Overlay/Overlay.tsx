/**
 * Copyright 2026 Arayuz
 * SPDX-License-Identifier: AGPL-3.0-only
 */

/**
 * 通用模态浮层组件。
 *
 * 能力：
 * - 模态上下文与取消事件关闭
 * - 背景点击关闭
 * - 标题、内容、页脚与宽窄形态
 */

import { useEffect, type ReactNode } from 'react';
import { CONTEXT_MODAL, onNativeEvent, pushContext } from '@/lib/native';
import styles from './Overlay.module.css';

interface OverlayProps {
  open: boolean;
  onClose: () => void;
  title: string;
  children: ReactNode;
  footer?: ReactNode;
  wide?: boolean;
  narrow?: boolean;
}

export function Overlay({ open, onClose, title, children, footer, wide, narrow }: OverlayProps) {
  // 统一事件消费：打开期间推入 modal 上下文（Esc → 取消），订阅取消事件关闭弹窗。
  // 不再自行监听原始键盘事件。
  useEffect(() => {
    if (!open) return;
    const restore = pushContext({ mode: CONTEXT_MODAL });
    const off = onNativeEvent('cancel', onClose);
    return () => {
      off();
      restore();
    };
  }, [open, onClose]);

  if (!open) return null;

  return (
    <div className={styles.backdrop} onPointerDown={onClose}>
      <div className={`${styles.panel}${wide ? ` ${styles.wide}` : narrow ? ` ${styles.narrow}` : ''}`} onPointerDown={(e) => e.stopPropagation()}>
        <div className={styles.header}>
          <h2 className={styles.title}>{title}</h2>
          <button className={styles.closeBtn} onClick={onClose}>✕</button>
        </div>
        <div className={styles.body}>
          {children}
        </div>
        {footer && (
          <div className={styles.footer}>
            {footer}
          </div>
        )}
      </div>
    </div>
  );
}
