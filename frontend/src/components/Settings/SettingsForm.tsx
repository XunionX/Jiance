/**
 * Copyright 2026 Arayuz
 * SPDX-License-Identifier: AGPL-3.0-only
 */

/**
 * 设置字段行表单渲染。
 *
 * 能力：
 * - 各字段类型控件渲染（select、文本、数字、复选框与路径字段）
 * - 路径字段目录选择
 * - 数值单位在显示值与存储值之间的转换
 */

import { useState } from 'react';
import type { SelectOption } from '@/api/types';
import { normalizeDisplayPath } from '@/api/types';
import { DirectoryBrowser } from '@/components/DirectoryBrowser';
import {
  toDisplaySettingLimit,
  toDisplaySettingValue,
  toStoredSettingValue,
} from '@/lib/settingsUnits';
import type { SettingsFieldDef } from '@/stores/settings';
import styles from './SettingsForm.module.css';

interface SettingsFormProps {
  fields: readonly SettingsFieldDef[];
  getValue: (key: string) => string;
  onChange: (key: string, value: string) => void;
}

/* 行式字段渲染：仅输出字段行；分区标题行与分隔线由 SettingsPage 的分区结构负责。
   所有控件保留 aria-label（e2e 依赖 getByLabel 定位）。 */
export function SettingsForm({ fields, getValue, onChange }: SettingsFormProps) {
  const visibleFields = fields.filter((f) => f.visible);

  return (
    <div className={styles.rows}>
      {visibleFields.map((field) => (
        <FieldRenderer
          key={field.key}
          field={field}
          getValue={getValue}
          onChange={onChange}
        />
      ))}
    </div>
  );
}

interface FieldRendererProps {
  field: SettingsFieldDef;
  getValue: (key: string) => string;
  onChange: (key: string, value: string) => void;
}

/* 单个设置项一行：label 列（固定宽、内部右对齐）+ 控件列（占满剩余宽度、控件填满） */
function FieldRenderer({ field, getValue, onChange }: FieldRendererProps) {
  const value = getValue(field.key);
  const [browserOpen, setBrowserOpen] = useState(false);
  const isPathField = field.type === 'text' && field.unit_type === 'path';
  const unitSuffix = field.default_unit ?? field.unit;
  const displayValue =
    field.type === 'number'
      ? toDisplaySettingValue(value, field)
      : value;
  const displayMin = toDisplaySettingLimit(field.min, field);
  const displayMax = toDisplaySettingLimit(field.max, field);

  const handleChange = (newValue: string) => {
    onChange(field.key, newValue);
  };

  const handleNumberChange = (newValue: string) => {
    handleChange(toStoredSettingValue(newValue, field));
  };

  return (
    <div className={styles.row}>
      <span className={styles.rowLabel}>{field.label}</span>
      <div className={styles.rowCtl}>
        {field.type === 'select' && field.options && (
          <select
            className={styles.selectFill}
            aria-label={field.label}
            value={value}
            onChange={(e) => handleChange(e.target.value)}
          >
            {field.options.map((opt: SelectOption) => (
              <option key={opt.value} value={opt.value}>
                {opt.label}
              </option>
            ))}
          </select>
        )}
        {isPathField && (
          <div className={styles.pathCtl}>
            <span className={styles.pathText} title={value}>
              {value ? normalizeDisplayPath(value) : '未选择'}
            </span>
            <span className={styles.pathActions}>
              <button
                type="button"
                className={styles.pathBtn}
                aria-label={field.label}
                onClick={() => setBrowserOpen(true)}
              >
                选择目录
              </button>
              <button
                type="button"
                className={styles.pathBtn}
                aria-label="清除目录"
                disabled={!value}
                onClick={() => handleChange('')}
              >
                清除
              </button>
            </span>
            {browserOpen && (
              <DirectoryBrowser
                open
                initialPath={value || '/'}
                onSelect={(path) => {
                  handleChange(path);
                  setBrowserOpen(false);
                }}
                onClose={() => setBrowserOpen(false)}
              />
            )}
          </div>
        )}
        {field.type === 'text' && !isPathField && (
          <input
            className={styles.textInput}
            type="text"
            aria-label={field.label}
            value={value}
            onChange={(e) => handleChange(e.target.value)}
          />
        )}
        {field.type === 'number' && (
          <span
            className={
              unitSuffix
                ? `${styles.numSuffix} ${styles.hasUnit}`
                : styles.numSuffix
            }
          >
            <input
              className={styles.numberInput}
              type="number"
              aria-label={field.label}
              value={displayValue}
              min={displayMin}
              max={displayMax}
              step={field.step ?? undefined}
              onChange={(e) => handleNumberChange(e.target.value)}
            />
            {unitSuffix && <span className={styles.unitIn}>{unitSuffix}</span>}
          </span>
        )}
        {field.type === 'checkbox' && (
          <input
            className={styles.checkbox}
            type="checkbox"
            aria-label={field.label}
            checked={value === 'true'}
            onChange={(e) => handleChange(e.target.checked ? 'true' : 'false')}
          />
        )}
      </div>
    </div>
  );
}
