/**
 * Copyright 2026 Arayuz
 * SPDX-License-Identifier: AGPL-3.0-only
 */

/**
 * 可选项清单的显示名解析。
 *
 * 能力：
 * - 按取值在可选项清单中查显示名，未登记时原样回显取值
 */
import type { OptionItem } from '@/api/types';

/** 在选项清单中按取值找显示名；未登记时原样返回取值。 */
export function optionLabelOf(options: OptionItem[], value: string): string {
  return options.find((o) => o.value === value)?.label ?? value;
}
