/**
 * Copyright 2026 Arayuz
 * SPDX-License-Identifier: AGPL-3.0-only
 */

import type { IconProps } from './types';

export function TranslateIcon({ className, color = 'currentColor', ...rest }: IconProps) {
  return (
    <svg className={className} viewBox="0 0 16 16" aria-hidden="true" focusable="false" {...rest}>
      <circle cx="8" cy="8" r="6" fill="none" stroke={color} strokeWidth="1.5" />
      <ellipse cx="8" cy="8" rx="2.6" ry="6" fill="none" stroke={color} strokeWidth="1.5" />
      <line x1="2" y1="8" x2="14" y2="8" stroke={color} strokeWidth="1.5" />
    </svg>
  );
}
