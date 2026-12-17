/**
 * Copyright 2026 Arayuz
 * SPDX-License-Identifier: AGPL-3.0-only
 */

import type { IconProps } from './types';

export function ArrowLeftIcon({ className, color = 'currentColor', ...rest }: IconProps) {
  return (
    <svg className={className} viewBox="0 0 16 16" aria-hidden="true" focusable="false" {...rest}>
      <path d="M12.5 8H3.5" fill="none" stroke={color} strokeWidth="1.5" strokeLinecap="round" />
      <path d="M7.4 4.6 3.5 8l3.9 3.4" fill="none" stroke={color} strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" />
    </svg>
  );
}
