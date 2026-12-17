/**
 * Copyright 2026 Arayuz
 * SPDX-License-Identifier: AGPL-3.0-only
 */

import type { IconProps } from './types';

/** 实心播放三角：三点按面积质心对齐 24×24 viewBox 中心（x 向质心＝（2×左点横坐标＋顶点横坐标）÷3＝12）。 */
export function PlayFilledIcon({ className, color = '#ffffff', ...rest }: IconProps) {
  return (
    <svg className={className} viewBox="0 0 24 24" aria-hidden="true" focusable="false" {...rest}>
      <polygon points="8.333,4.5 19.333,12 8.333,19.5" fill={color} />
    </svg>
  );
}
