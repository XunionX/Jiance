/**
 * Copyright 2026 Arayuz
 * SPDX-License-Identifier: AGPL-3.0-only
 */

/**
 * 监控项注册机制。
 *
 * 能力：
 * - MonitorItemDef 类型定义
 * - 以 id 为键的全局注册表
 * - 注册与查询
 */
import type { ReactNode } from 'react';

/** 单个监控项的定义契约。 */
export type MonitorItemDef = {
  /** 唯一标识，兼作记录值的键 */
  id: string;
  /** 显示名称 */
  label: string;
  /** 值格式化渲染函数 */
  format: (value: unknown) => ReactNode;
  /** 可选 Token：提供时该项仅在对应 Token 激活时显示（Token 驱动模式） */
  token?: string;
  /** 可选轮询函数：提供时由 MonitorBar 定时拉取（API 轮询模式） */
  poll?: (signal: AbortSignal) => Promise<unknown>;
};

const registry = new Map<string, MonitorItemDef>();

/** 注册一个监控项；同 id 后注册覆盖先注册 */
export function registerMonitorItem(def: MonitorItemDef): void {
  registry.set(def.id, def);
}

/** 获取全部监控项（按注册序） */
export function getMonitorItems(): MonitorItemDef[] {
  return [...registry.values()];
}
