/**
 * Copyright 2026 Arayuz
 * SPDX-License-Identifier: AGPL-3.0-only
 */

import { clsx } from 'clsx';
import styles from './LoadingIndicator.module.css';

interface LoadingIndicatorProps {
  text?: string;
  className?: string;
  inline?: boolean;
}

export function LoadingIndicator({ text = '加载中...', className, inline = false }: LoadingIndicatorProps) {
  if (inline) {
    return <span className={clsx(styles.inline, className)}>{text}</span>;
  }
  return (
    <div className={clsx(styles.container, className)}>
      <span className={styles.text}>{text}</span>
    </div>
  );
}
