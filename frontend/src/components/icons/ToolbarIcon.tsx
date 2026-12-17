/**
 * Copyright 2026 Arayuz
 * SPDX-License-Identifier: AGPL-3.0-only
 */

import type { IconProps } from './types';

/** 工具栏图标：圆角矩形框 + 左侧分隔与框内控件短条（表示浮在图片上的工具栏）。 */
export function ToolbarIcon({ className, color = 'currentColor', ...rest }: IconProps) {
  return (
    <svg className={className} viewBox="0 0 16 16" aria-hidden="true" focusable="false" {...rest}>
      <rect x="1.75" y="3.75" width="12.5" height="8.5" rx="1.5" fill="none" stroke={color} strokeWidth="1.5" />
      <line x1="6.5" y1="3.75" x2="6.5" y2="12.25" stroke={color} strokeWidth="1.5" />
      <line x1="9.5" y1="8" x2="12" y2="8" stroke={color} strokeWidth="1.5" strokeLinecap="round" />
    </svg>
  );
}
