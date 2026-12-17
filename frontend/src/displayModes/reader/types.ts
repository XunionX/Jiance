/**
 * Copyright 2026 Arayuz
 * SPDX-License-Identifier: AGPL-3.0-only
 */

import type React from 'react';
import type { ZoomMode } from '@/stores/frontendSettings';
import type { SmartImageHandle } from '@/components/SmartImage/SmartImage';

/**
 * 显示模式接口（注册表项与模式组件的对外契约）。
 *
 * 能力：
 * - 注册声明：标识、标签、组件、缩放约束与静态能力声明（模式设置由各自的设置模块声明，不在本契约中）
 * - 页事实查询：本屏展示页（图片对象）、本模式持有的全部页对象
 * - 换屏：三个翻页方法（上一屏 / 下一屏 / 跳页），返回值携带本屏事实
 * - 生命周期通知：进入 / 离开本模式、页面准备完毕
 *
 * 契约：
 * - 缩放由阅读器持有：当前值、合法性校验与持久化都在阅读器侧，模式不订阅缩放值；
 *   `setZoomMode()` 由阅读器在模式进入时与缩放值变化时各调用一次，模式以本次入参为准
 *   更新自身缩放副本并重算呈现，不触发跳转
 * - 两个页概念：**展示页** = 本屏实际渲染的页，**全部页** = 本模式当前持有的全部页对象
 *   （展示页 + 模式为自己的渲染额外挂载的页，如横向连页的侧槽与预取）；页号一律 0 起。
 *   展示页按模式的页面组织方式定义（横向连页只有中心页、双页是本跨页各页、行填充是本布局
 *   各页、单页是当前页）
 * - 页号由模式给出：本屏页范围随换页返回值交出；展示页查询只交图片对象（图片对象自身不带
 *   页号——它只是播放控件），全部页只按对象下发
 * - 冻结 / 解冻一律按对象下发：换页前取 `getAllPages()` 逐个冻结，换页后重新取 `getAllPages()`
 *   逐个解冻
 * - 整卷页范围不属于本契约：卷总页数由调用方持有（卷信息），模式只用下发的总页数做目标页钳位
 * - 不设边界询问：边界由调用方按会话记录判定，不向模式询问，模式也不表达边界
 * - 翻页方法只回成败与本屏事实（页范围、首末屏），**不携带页对象**；返回时本模式自己的过渡动画已播完、
 *   新一屏渲染已提交，故随后 `getDisplayPages()` 取到的就是新屏对象。失败形态不携带本屏事实，只带真实
 *   原因。换页方法一律推进，目标页按总页数钳位；边界由阅读器判定，不在换页方法里表达
 * - 跳页不判断目标页是否已在本屏内，一律跳转（目标页按总页数钳位）
 * - 模式不写阅读器状态、不申请渲染、不回调：调用方经 get 方法取事实、经方法下通知
 * - `initDisplayMode()` / `clearDisplayMode()` 是进入 / 离开本模式的生命周期通知：进入后模式
 *   对齐自身内部状态（首屏由调用方随后以 `goToPage` 建立），离开后收尾自身在途动作（在途动画
 *   与计算）；阅读器不据此判废已发起的换屏；两者都不返回事实
 * - `initPage()` 在新屏建立、`getDisplayPages()` 已可取到新屏对象之后调用：它是「页面准备
 *   完毕」通知，模式在此完成本模式的后续初始化（播放规则），不返回事实
 */

/** 真实失败原因：换卷后打开失败、行填充布局失败、动作被更新请求取代。 */
export type ReaderFailureReason = 'volume-open-failed' | 'layout-failed' | 'superseded';

/** 本屏页范围（页号 0 起，双端含）。 */
export interface PageRange {
  /** 起始页号 */
  start: number;
  /** 结束页号 */
  end: number;
}

/**
 * 一次换屏动作的结果：成功形态携带本屏事实（页范围、首末屏），失败形态只带真实原因
 * （不携带本屏事实）。换页方法一律推进，目标页按总页数钳位；边界由阅读器判定，
 * 不在换页方法里表达。
 */
export type ScreenIntent =
  | { ok: true; pageRange: PageRange; isFirst: boolean; isEnd: boolean }
  | { ok: false; reason: ReaderFailureReason; detail?: string };

export interface ReaderModeProps {
  /** 当前卷 id：本屏图片的取数身份 */
  volumeId: number;
  /** 进入本模式时阅读器的当前页（0 起）：本模式建立首屏的起点 */
  initialPage: number;
  /** 当前卷总页数 */
  totalPages: number;
}

export interface ReaderModeHandle {
  /** 本屏展示页（本屏实际渲染的页，只含图片对象，不带页号）。 */
  getDisplayPages: () => SmartImageHandle[];
  /** 本模式当前持有的全部页对象（含本屏没有显示出来的页，如横向连页窗口的侧槽与预取）；
   *  展示页必含于其中。模式没有额外持有页时与 `getDisplayPages()` 同批。 */
  getAllPages: () => SmartImageHandle[];
  /** 进入本模式：本模式在此对齐自身内部状态（首屏由调用方随后以 `goToPage` 建立）。 */
  initDisplayMode: () => void;
  /** 离开本模式：本模式在此收尾自身内部工作（进行中的动画与计算）。 */
  clearDisplayMode: () => void;
  /** 上一屏：推进本屏渲染范围，等本模式过渡动画播完与新屏渲染提交后返回本屏事实（页范围、
   *  首末屏）。 */
  prevPage: () => Promise<ScreenIntent>;
  /** 下一屏：推进本屏渲染范围，等本模式过渡动画播完与新屏渲染提交后返回本屏事实（页范围、
   *  首末屏）。 */
  nextPage: () => Promise<ScreenIntent>;
  /** 以目标页重建本屏：目标页越界由本方法按总页数钳位，目标页已在本屏内同样重建。 */
  goToPage: (target: number) => Promise<ScreenIntent>;
  /** 「页面准备完毕」通知：本模式在此完成自己的新屏初始化（播放规则），不返回事实。 */
  initPage: () => void;
  /** 下发当前缩放方式：由阅读器在模式进入时与缩放值变化时各调用一次；模式不订阅该值，
   *  收到后以本次入参为准更新自身缩放副本并重算呈现，不触发跳转。 */
  setZoomMode: (mode: ZoomMode) => void;
}

export interface ReaderDisplayMode {
  id: string;
  label: string;
  component?: React.ForwardRefExoticComponent<ReaderModeProps & React.RefAttributes<ReaderModeHandle>>;
  supportedZoomModes?: string[];
  defaultZoomMode?: string;
  disabled?: boolean | string;
}
