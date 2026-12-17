/**
 * Copyright 2026 Arayuz
 * SPDX-License-Identifier: AGPL-3.0-only
 */

import type { IconProps } from './types';

export function ChevronRightIcon({ className, color = 'currentColor', ...rest }: IconProps) {
  return (
    <svg className={className} viewBox="0 0 16 16" aria-hidden="true" focusable="false" {...rest}>
      <path
        d="M5.5 3.5 10.5 8l-5 4.5"
        fill="none"
        stroke={color}
        strokeWidth="1.5"
        strokeLinecap="round"
        strokeLinejoin="round"
      />
    </svg>
  );
}
