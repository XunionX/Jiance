/**
 * Copyright 2026 Arayuz
 * SPDX-License-Identifier: AGPL-3.0-only
 */

/**
 * 设置值的存储单位与显示单位换算。
 *
 * 能力：
 * - 存储单位值与默认显示单位之间的双向换算
 * - 数值上下限的显示单位换算
 *
 * 契约：
 * - `unit` / `default_unit` 覆盖 B / KB / MB / GB / TB，按 1024 进制换算
 * - 仅 `byte_size` 字段参与换算，`path`、未声明或未知 `unit_type` 的字段原样返回
 */

import type { SettingUnitType } from '@/api/types';

type SettingUnitDef = {
  unit_type?: SettingUnitType | null;
  unit?: string | null;
  default_unit?: string | null;
};

const BYTE_UNIT_FACTORS = {
  B: 1,
  KB: 1024,
  MB: 1024 ** 2,
  GB: 1024 ** 3,
  TB: 1024 ** 4,
} as const;

function byteUnitFactor(unit: string | null | undefined): number | null {
  if (!unit) return null;
  const factor = BYTE_UNIT_FACTORS[unit as keyof typeof BYTE_UNIT_FACTORS];
  return typeof factor === 'number' ? factor : null;
}

function byteDisplayFactor(field: SettingUnitDef): number | null {
  const baseFactor = byteUnitFactor(field.unit);
  const displayFactor = byteUnitFactor(field.default_unit ?? field.unit);
  if (baseFactor === null || displayFactor === null) return null;
  return displayFactor / baseFactor;
}

/** 把存储单位值转换为默认显示单位的字符串。 */
export function toDisplaySettingValue(
  value: string,
  field: SettingUnitDef,
): string {
  if (field.unit_type !== 'byte_size' || value.trim() === '') return value;
  const factor = byteDisplayFactor(field);
  if (factor === null) return value;
  const storedValue = Number(value);
  if (!Number.isFinite(storedValue)) return value;
  return String(storedValue / factor);
}

/** 把默认显示单位的编辑值转换为存储单位字符串。 */
export function toStoredSettingValue(
  value: string,
  field: SettingUnitDef,
): string {
  if (field.unit_type !== 'byte_size' || value.trim() === '') return value;
  const factor = byteDisplayFactor(field);
  if (factor === null) return value;
  const displayValue = Number(value);
  if (!Number.isFinite(displayValue)) return value;
  return String(Math.round(displayValue * factor));
}

/** 把数值上下限从存储单位转换为默认显示单位。 */
export function toDisplaySettingLimit(
  limit: number | undefined,
  field: SettingUnitDef,
): number | undefined {
  if (limit === undefined || field.unit_type !== 'byte_size') return limit;
  const factor = byteDisplayFactor(field);
  if (factor === null || !Number.isFinite(limit)) return limit;
  return limit / factor;
}
