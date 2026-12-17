/**
 * Copyright 2026 Arayuz
 * SPDX-License-Identifier: AGPL-3.0-only
 */

/**
 * 全局 toast 展示组件。
 *
 * 能力：
 * - 订阅全局 toast 状态并呈现消息，无消息时不渲染
 */

import { useToastStore } from '@/stores/toast';
import styles from './Toast.module.css';

export function Toast() {
  const message = useToastStore((s) => s.message);

  if (!message) return null;

  return (
    <div className={styles.toast} data-testid="toast">
      {message}
    </div>
  );
}
