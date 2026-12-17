/**
 * Copyright 2026 Arayuz
 * SPDX-License-Identifier: AGPL-3.0-only
 */

import type { VolumeInfo } from '@/api/types';
import type { SmartImageHandle } from '@/components/SmartImage/SmartImage';
import type { ReaderDisplayMode, ReaderFailureReason } from '@/displayModes/reader/types';

/**
 * 阅读器服务：阅读器作为中心节点对外的唯一契约与取用入口。
 *
 * 能力：
 * - 操作契约：翻页 / 翻卷 / 跳页 / 切换显示与缩放模式，各自独立、不返回事实、失败抛错
 * - 同步触发：对本屏获取到的图重跑一轮同步，发起即返回
 * - 状态契约：按域分开读取阅读进度（本屏展示页范围与整卷总页数）、当前卷、本屏展示页对象、
 *   显示模式声明（当前 / 按 id / 全部）、视口
 * - 服务发现：阅读器挂载时登记自身实现，卸载时只注销自己那份；消费方经 `getReaderService` 取用
 *
 * 契约：
 * - 边界不动作也不抛错（首页 / 末页由阅读器按会话记录的首末屏判定，首卷 / 末卷由会话的邻居
 *   记录判定），真实失败抛 `ReaderOperationError`
 * - 导航动作兑现时新一屏已建立：显示模式的过渡动画已播完、本屏对象已可取到（`getPages()` 即取到新屏）
 * - 进度是阅读器自己的视图：页码即展示页范围首端，不存在独立的页码状态；展示页范围与首末屏随
 *   换页返回值写进阅读器会话，`getProgress()` 直读会话，总页数取阅读器持有的卷信息，阅读器只经
 *   get 方法取用、不另存一份事实
 * - `getReaderService` 取不到时抛 `ReaderServiceUnavailableError`：缺失是显式失败，不以 `null` 冒充可用
 * - 一个实现而不是一组函数：状态读取与操作必须来自同一个阅读器实例
 *
 * 注意：登记是显式调用（`provideReaderService`），不靠 import 副作用。
 */

/** 阅读器的阅读进度视图：本屏展示页范围与整卷总页数。 */
export interface ReaderProgress {
  /** 本屏展示页范围（页号 0 起，`[首, 末]`）；末 < 首 表示当前没有展示页 */
  displayPages: [number, number];
  /** 整卷总页数；0 表示卷信息未就绪（空卷 / 显示模式不在场） */
  totalPages: number;
}

/** 阅读器服务契约。 */
export interface ReaderService {
  /** 翻上一页；已在本屏首页时走边界行为，不动作。失败抛错。 */
  prevPage(): Promise<void>;
  /** 翻下一页；已在本屏末页时走边界行为，不动作。失败抛错。 */
  nextPage(): Promise<void>;
  /** 切上一卷；无上一卷时走边界行为，不动作。失败抛错。 */
  prevVolume(): Promise<void>;
  /** 切下一卷；无下一卷时走边界行为，不动作。失败抛错。 */
  nextVolume(): Promise<void>;
  /** 跳到目标页（越界由显示模式按总页数钳位）；失败抛错。 */
  goToPage(page: number): Promise<void>;
  /** 切换显示模式（同步，不冻结画面）；非法模式由显示模式清单的可用性表达。 */
  setDisplayMode(mode: string): void;
  /** 切换缩放模式（同步，不冻结画面）。 */
  setZoomMode(mode: string): void;
  /** 同步触发（对应 `LayerReconcile.Reconcile`）：对本屏获取到的图重跑一轮同步。 */
  reconcile(): void;

  /** 阅读进度视图（本屏展示页范围 + 整卷总页数）。 */
  getProgress(): ReaderProgress;
  /** 当前卷信息；无卷（未打开 / 打开失败）为 null。 */
  getVolume(): VolumeInfo | null;
  /** 本屏展示页对象（显示模式给出的本屏实际渲染页）。 */
  getPages(): SmartImageHandle[];
  /** 当前显示模式的完整声明；当前模式值为空或该标识未登记为 undefined。 */
  getCurrentDisplayMode(): ReaderDisplayMode | undefined;
  /** 按模式标识取完整声明；未登记的模式标识为 undefined。 */
  getDisplayMode(id: string): ReaderDisplayMode | undefined;
  /** 已登记的全部模式声明（登记顺序）。 */
  listDisplayModes(): ReaderDisplayMode[];
  /** 阅读区视口尺寸（像素）。 */
  getViewport(): { width: number; height: number };
}

/** 阅读器服务缺失（阅读器不在场）。 */
export class ReaderServiceUnavailableError extends Error {
  constructor() {
    super('阅读器不可用');
    this.name = 'ReaderServiceUnavailableError';
  }
}

/** 操作失败原因对应的默认文案（未随失败给出详情时使用）。 */
const REASON_TEXT: Record<ReaderFailureReason, string> = {
  'volume-open-failed': '卷打开失败',
  'layout-failed': '布局计算失败',
  superseded: '动作被更新请求取代',
};

/** 阅读器操作失败：失败与真实原因同行返回。 */
export class ReaderOperationError extends Error {
  readonly reason: ReaderFailureReason;

  constructor(reason: ReaderFailureReason, detail?: string) {
    super(detail ?? REASON_TEXT[reason]);
    this.name = 'ReaderOperationError';
    this.reason = reason;
  }
}

/** 当前登记的服务；null = 阅读器不在场。 */
let provided: ReaderService | null = null;

/** 当前登记的归属凭据：只有持凭据的注销能清掉服务。 */
let provider: symbol | null = null;

/**
 * 登记阅读器服务，返回只注销本次登记的注销函数。
 *
 * 后登记的实例覆盖先前的；先前实例的注销函数在此时已失效——卸载时不会清掉新实例的服务。
 */
export function provideReaderService(service: ReaderService): () => void {
  const token = Symbol('reader-service');
  provided = service;
  provider = token;
  return () => {
    if (provider !== token) return;
    provided = null;
    provider = null;
  };
}

/** 取当前阅读器服务；阅读器不在场时抛 `ReaderServiceUnavailableError`。 */
export function getReaderService(): ReaderService {
  if (provided === null) throw new ReaderServiceUnavailableError();
  return provided;
}
