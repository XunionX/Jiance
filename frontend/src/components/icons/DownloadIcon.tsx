/**
 * Copyright 2026 Arayuz
 * SPDX-License-Identifier: AGPL-3.0-only
 */

import type { IconProps } from './types';

/** 下载图标：向下的箭头 + 底部横线（端点 0.75~9.25 + 圆头 0.75，墨迹充满 10×10 viewBox）。 */
export function DownloadIcon({ className, color = 'currentColor', ...rest }: IconProps) {
  return (
    <svg className={className} viewBox="0 0 10 10" aria-hidden="true" focusable="false" {...rest}>
      <path d="M5 0.75 L5 6.25 M2.5 3.75 L5 6.25 L7.5 3.75 M0.75 9.25 L9.25 9.25" fill="none" stroke={color} strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" />
    </svg>
  );
}
