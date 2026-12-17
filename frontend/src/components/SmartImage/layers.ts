/**
 * Copyright 2026 Arayuz
 * SPDX-License-Identifier: AGPL-3.0-only
 */

/**
 * 图片图层容器的图层对象。
 *
 * 能力：
 * - 图层承载：标识、叠放顺序、开关声明、开关求值、生成器与图层状态同持一份
 * - 图层写入：写入方经图层对象设置本层状态、生成器与开关声明
 * - 图层呈现：以本层状态调写入方的生成器，交回已渲染内容
 *
 * 契约：
 * - 开关分两段：`visible` 是写入方声明的目标开关，`enabled()` 是本次是否绘制的求值结果；
 *   求值函数由图片维护，外部图层读开关声明，内部图层读自身状态条件，两者都在其中并入冻结位
 * - 生成器是写入方私有：只经 `setRender` 设置、由 `getRender` 取用结果；图片把该层状态原样
 *   交给生成器，不解释其内容，状态的具体结构由写入方自己认定
 * - 图层对象的写入只改自身，变化经构造时注入的通知回报给图片
 */
import type { ReactNode } from 'react';

/** 图层：图片按 `z` 排序、按 `enabled()` 过滤后经 `getRender()` 取本层已渲染内容。 */
export class Layer {
  /** 图层标识：同一图片内唯一，也是写入方后续查询 / 删除 / 开关该图层的键 */
  readonly id: string;
  /** 叠放顺序（写入方定义；小的在下） */
  z: number;
  /** 开关声明：外部图层由写入方经 `setVisible` 写入，内部图层由图片自己声明 */
  visible = true;
  /** 实际是否绘制：每次呈现求值，由图片维护 */
  enabled: () => boolean = () => false;
  /** 生成器（写入方私有）：只经 `setRender` 设置，入参为该层 `status`；未设置时本层交回 null */
  private render: ((status: unknown) => ReactNode) | null = null;
  /** 图层状态：写入方经 `setStatus` 维护，图片不解释其内容 */
  status: unknown = null;
  /** 变化通知：图层对象自身被写入时回报给图片 */
  private readonly onChange: () => void;

  constructor(id: string, z: number, onChange: () => void = () => {}) {
    this.id = id;
    this.z = z;
    this.onChange = onChange;
  }

  /** 写入本层状态：原样保存，呈现时交给生成器 */
  setStatus(status: unknown): void {
    this.status = status;
    this.onChange();
  }

  /** 读本层状态；从未写入过时为 null */
  getStatus(): unknown {
    return this.status;
  }

  /** 交回本层已渲染内容：以本层 `status` 调生成器算好并交回；未设置生成器时为 null */
  getRender(): ReactNode {
    return this.render === null ? null : this.render(this.status);
  }

  /** 设置本层生成器（写入方私有）：入参为该层 `status`，其具体结构由调用方自己认定 */
  setRender<TStatus>(render: (status: TStatus) => ReactNode): void {
    this.render = render as (status: unknown) => ReactNode;
    this.onChange();
  }

  /** 写入开关声明（传目标状态而非翻转）：与当前相同不生效 */
  setVisible(visible: boolean): void {
    if (this.visible === visible) return;
    this.visible = visible;
    this.onChange();
  }
}
