/**
 * Copyright 2026 Arayuz
 * SPDX-License-Identifier: AGPL-3.0-only
 */

/**
 * 字节数格式化工具。
 *
 * 能力：
 * - 按 1024 进制把字节数格式化为带单位的可读文本
 *
 * 契约：
 * - 单位覆盖 B / KB / MB / GB / TB，按 1024 进制逐级换算
 * - 数值小于 10 保留 1 位小数、否则取整；B 级一律取整
 * - 非正数与非有限数返回 `0 B`
 */

const BYTE_UNITS = ['B', 'KB', 'MB', 'GB', 'TB'] as const;

/** 把字节数格式化为 `B / KB / MB / GB / TB` 可读文本（1024 进制）。 */
export function formatBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return '0 B';

  let value = bytes;
  let unit = 0;
  while (value >= 1024 && unit < BYTE_UNITS.length - 1) {
    value /= 1024;
    unit += 1;
  }

  if (unit === 0) return `${Math.round(value)} B`;
  return `${value.toFixed(value < 10 ? 1 : 0)} ${BYTE_UNITS[unit]}`;
}
