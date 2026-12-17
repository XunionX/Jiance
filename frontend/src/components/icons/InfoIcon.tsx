/**
 * Copyright 2026 Arayuz
 * SPDX-License-Identifier: AGPL-3.0-only
 */

import type { IconProps } from './types';

export function InfoIcon({ className, color = 'currentColor', ...rest }: IconProps) {
  return (
    <svg className={className} viewBox="0 0 16 16" aria-hidden="true" focusable="false" {...rest}>
      <circle cx="8" cy="8" r="6.75" fill="none" stroke={color} strokeWidth="1.5" />
      <circle cx="8" cy="4.8" r="0.95" fill={color} />
      <path d="M8 7.2v4.3" fill="none" stroke={color} strokeWidth="1.5" strokeLinecap="round" />
    </svg>
  );
}
