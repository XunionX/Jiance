/**
 * Copyright 2026 Arayuz
 * SPDX-License-Identifier: AGPL-3.0-only
 */

import type { IconProps } from './types';

/** X 形图标：端点 0.75~9.25 + 圆头 0.75，墨迹充满 10×10 viewBox（图像边缘即墨迹边缘）。 */
export function CloseIcon({ className, color = 'currentColor', ...rest }: IconProps) {
  return (
    <svg className={className} viewBox="0 0 10 10" aria-hidden="true" focusable="false" {...rest}>
      <path d="M0.75 0.75 L9.25 9.25 M9.25 0.75 L0.75 9.25" fill="none" stroke={color} strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" />
    </svg>
  );
}
