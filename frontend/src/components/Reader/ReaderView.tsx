/**
 * Copyright 2026 Arayuz
 * SPDX-License-Identifier: AGPL-3.0-only
 */

/**
 * 阅读器顶层容器组件。
 *
 * 职责：解析路由参数、绑定阅读器状态，对外提供阅读器服务，并组装显示模式组件与控制栏。
 *
 * 能力：
 * - 打开卷：在画廊选中该卷 → 请求卷信息 → 取该卷阅读进度恢复页（无记录 0、按总页数钳位）→
 *   以 `goToPage`（跳页）建立首屏；换卷 = 打开新卷 + 恢复页跳页。URL 进入（含画廊选中态的
 *   同步）与切卷共用同一动作，首屏显示没有并行的「事后 effect 补屏」路径
 * - 渲染门控：卷信息加载成功后渲染阅读模式组件，保证卷信息返回前零页码请求
 * - 阅读器服务：挂载时登记自身实现（导航操作 + 按域状态读取），卸载时注销自己那份
 * - 附加效果调度：换屏完成后对本屏展示页 × 图层表中打开的图层各写显示声明并同步一次；
 *   图层功能在自身参数变化时经同步触发入口请求一次同步，收到后对本屏获取到的图重跑一轮；
 *   开关只写图层声明（关闭时不中止在跑工作），图层的中止由图片释放触发
 * - 显示模式生命周期：模式实例在其 ref 挂载提交时进入（`initDisplayMode()`）、让位时离开
 *   （`clearDisplayMode()`）——先让位旧模式、再进入新模式，随后才允许以 `goToPage` 跳转
 * - 缩放下发：缩放归阅读器，模式不订阅缩放值——模式实例进入时向其下发一次当前缩放，其后
 *   缩放值变化时向当前模式实例各下发一次 `setZoomMode()`；下发不触发跳转
 * - 换屏步骤：跳页（`goToPage`）原地完整执行——模式不在场直接返回 → 冻结本模式持有的全部
 *   页对象 → 等待模式换页 → 用换页返回值记录页范围与首末屏（`updateProgress()`）→ 重新取
 *   全部页对象逐个解冻 → 模式的 `initPage()`；上一页 / 下一页同
 *   步骤、换页调用模式的 `prevPage()` / `nextPage()`，换页多一步边界判定——边界按会话记录
 *   判定，在边界只产生一次性提示（不冻结、不调用模式）；换页中途抛错或返回失败时重新取
 *   全部页对象解冻、按原因抛出，不更新会话记录（失败消息由入口 catch 产生）。打开卷不重复
 *   换屏步骤，恢复页显示一律经跳页（`goToPage`）
 * - 冻结按对象下发：换页前取 `getAllPages()` 逐个冻结（定格当前帧、在播落暂停），换页后重新取
 *   `getAllPages()` 逐个解冻——新屏新挂载的对象出场即冻结，故解冻覆盖到它们；解冻对象一律现取
 * - 会话记录的交付：展示页范围与首末屏只在换屏成功后随换页返回值写入会话（`updateProgress()`），
 *   跨显示模式复用同一份记录（状态栏、进度都以它为准）
 * - 图片工具栏开关：全局运行态归图片模块（一个值供所有图片视图订阅）；阅读器只读取当前值供
 *   状态栏呈现、切换该值，并在离开阅读器时复位为默认关闭——显示模式不接收该值、不参与下发
 * - 翻页 / 翻卷到边界时经阅读器消息窗口发出一次性提示（同一提示 1.5s 内不重复产生，按提示种类记录）
 * - 挂载自动播放面板（面板展开经 `open_auto_play` 业务事件发起，本组件不调用自动播放模块）；
 *   离开阅读器即结束会话：卸载时清空消息窗口并调 `close()` 清空阅读器会话（卷 id、卷信息、
 *   展示页范围、首末屏与邻居），下次进入从零开始重新完整打开
 *
 * 契约：
 * - 动作只抛错、自身不产生失败消息：翻页 / 跳页 / 翻卷 / 打开卷在真实失败时抛出，边界只是
 *   不动作；动作内部的清理只做解冻与清空加载态，不写消息
 * - 失败消息由各入口的 catch 产生：URL 打开卷入口报「打开卷失败」，其余入口（视口刷新、
 *   翻页 / 翻卷按钮与按键、跳页、切显示模式）报「阅读操作失败」，详情取错误的消息文本
 * - 打开卷的失败原因只随触发它的那次调用交出（URL 触发的打开与切卷共用一个出口）；任何失败
 *   原因都不落字段、不留给后续读取
 * - 页码 / 进度 / 已读完只由会话（经 `updateProgress()`）写；显示模式与自动播放都不写阅读器状态
 * - 图片工具栏开关不是阅读器状态、不是附加效果图层：不进图层表、不参与附加效果同步调度；
 *   全局运行态是开关意图的唯一来源，各图片视图自行订阅并写入自身开关，阅读器不逐图下发
 * - 事实单一来源：本屏展示页与本模式持有的全部页对象问当前显示模式；展示页范围与首末屏取自
 *   会话；卷总页数取阅读器持有的卷信息。本组件不保留第二份页码
 * - 单一在途操作：同一时刻只允许一个换屏操作在跑（每次都基于上一屏已建立的范围计算目标），
 *   冻结与解冻成对出现；换屏协调不依赖任何时长。在跑期间到达的任何新触发一律丢弃——不排队、
 *   不补做、不产生消息、不改变状态，操作结束后也不会被重放，阅读器停在在途操作完成任务时的
 *   状态。守卫只在入口（原生事件、阅读器服务方法、路由触发的打开卷、视口刷新、按钮与切显示
 *   模式）；动作函数（翻页 / 跳页 / 翻卷 / 打开卷 / 切显示模式）一律立即执行、自身不受守卫，
 *   故动作内部调用（打开卷 → 跳页、切卷 → 打开卷、切显示模式 → 跳页）不会被误丢
 * - 在跑标记在操作结束时清除（含抛错与中止），任何异常都不会把阅读器留在忙碌态；被中止的
 *   打开由中止它的一方立即释放标记（此后不再运行），路由再次变化的打开不被残留标记挡住
 * - `clearDisplayMode()` 让旧模式停掉它自己的在途动画与计算
 * - 不持任务：附加效果的参数、在跑工作、进度与结果都归各图层服务，本组件只按事件发起同步
 */

import { useEffect, useLayoutEffect, useCallback, useMemo, useRef } from 'react';
import { flushSync } from 'react-dom';
import { useParams, useNavigate } from 'react-router-dom';
import { getVolume, useGallery, type GalleryVolume } from '@/components/Gallery/service';
import {
  setSmartImageToolbarEnabled,
  useSmartImageToolbarEnabled,
} from '@/components/SmartImage/service';
import { useUIStore } from '@/stores/ui';
import type { ZoomMode } from '@/stores/frontendSettings';
import { ReaderChrome } from './ReaderChrome';
import { listLayers, setLayerVisible, useLayerEntries } from './layers';
import { messageService } from './messageService';
import { TRANSLATION_LAYER_ID } from '@/components/Translate/layer';
import {
  getCurrentDisplayMode,
  getDisplayMode,
  listDisplayModes,
  setDisplayMode,
  setZoomMode,
  useReader,
} from './service';
import { LoadingIndicator } from '../LoadingIndicator/LoadingIndicator';
import { AutoPlayPanel } from '@/components/AutoPlay/AutoPlayPanel';
import { VolumeNavigator } from '@/components/VolumeNavigator/VolumeNavigator';
import { onNativeEvent, emitNativeEvent } from '@/lib/native';
import { useHoverVisibility } from '@/lib/hoverVisibility';
import {
  provideReaderService,
  ReaderOperationError,
  type ReaderService,
} from '@/lib/readerService';
import type { ReaderModeHandle } from '@/displayModes/reader/types';
import styles from './ReaderView.module.css';

// 状态栏区域判定外边距（px）：指针位于状态栏矩形外扩该距离内时不触发卷导航浮窗
const STATUS_BAR_TRIGGER_PAD = 8;

/** 卷打开失败提示的消息文案（独立一条，不并入自动播放运行状态消息）。 */
const OPEN_VOLUME_FAILED_TEXT = '打开卷失败';

/** 阅读操作失败提示的消息文案。 */
const NAV_FAILED_TEXT = '阅读操作失败';

/** 边界提示的种类（去抖按种类记录，与消息条目无关）。 */
type BoundaryKind = 'pageStart' | 'pageEnd' | 'volumeStart' | 'volumeEnd';

export function ReaderView() {
  const { volumeId: volumeIdStr } = useParams<{ volumeId: string }>();
  const navigate = useNavigate();
  const volumeId = volumeIdStr ? Number(volumeIdStr) : null;

  const volumePageCount = useReader((s) => s.volumeInfo?.page_count ?? 0);
  const volumeInfo = useReader((s) => s.volumeInfo);
  const storeVolumeId = useReader((s) => s.volumeId);
  const displayRange = useReader((s) => s.displayRange);
  const loading = useReader((s) => s.loading);
  const close = useReader((s) => s.close);

  const zoomMode = useReader((s) => s.zoomMode);
  const displayMode = useReader((s) => s.displayMode);

  // 自动翻译开关：取图层表里译文图层的开关状态（状态栏与 T 键共用同一入口）
  const layerEntries = useLayerEntries();
  const translationEnabled =
    layerEntries.find((entry) => entry.layer === TRANSLATION_LAYER_ID)?.visible ?? false;

  // 图片工具栏开关：取图片模块的全局运行态（状态栏按钮高亮按它，切换也写它）
  const toolbarEnabled = useSmartImageToolbarEnabled();

  const containerRef = useRef<HTMLDivElement>(null);
  /** 状态栏控件行元素引用（由 ReaderChrome 挂载，供判定指针是否位于状态栏区域） */
  const statusBarRef = useRef<HTMLDivElement>(null);
  /** 当前在场的模式实例（由 ref 挂载提交写入：写入即进入该实例） */
  const modeRef = useRef<ReaderModeHandle | null>(null);
  /** 各条边界提示上次产生时刻：同一提示 1.5s 内不重复产生（不同种类的提示互不抑制） */
  const lastBoundaryMessageAt = useRef(new Map<BoundaryKind, number>());
  /** 在跑换屏操作的凭据（null = 空闲）：同一时刻只允许一个操作在跑，忙时到达的触发一律丢弃 */
  const runningOperationRef = useRef<symbol | null>(null);
  /** 切卷动作正在打开的卷 id（null = 无切卷动作在打开）：URL 触发的打开据此不重复请求同一卷 */
  const switchingVolumeRef = useRef<number | null>(null);
  /** 阅读区视口尺寸 */
  const viewportRef = useRef({ width: 0, height: 0 });
  /** 最近一次已下发给模式实例的缩放值：使缩放下发保持「进入一次、其后每次变化一次」 */
  const lastZoomModeDispatchedRef = useRef<ZoomMode>(useReader.getState().zoomMode);

  // 导航浮窗
  const {
    visible: navigatorVisible,
    show: showNavigator,
    hide: hideNavigator,
    panelProps: navigatorPanelProps,
  } = useHoverVisibility({ openDelayMs: 0, closeDelayMs: 300 });
  const navigatorOpenRef = useRef(false);
  const navigatorSide = useReader((s) => s.navigatorSide);
  const navigatorTriggerMargin = useReader((s) => s.navigatorTriggerMargin);
  // 跟踪是否通过键盘（Enter/Escape）明确关闭，防止关闭后 mousemove 立即重新打开
  const navigatorExplicitlyClosedRef = useRef(false);

  useLayoutEffect(() => {
    navigatorOpenRef.current = navigatorVisible;
  }, [navigatorVisible]);

  // ---- 显示模式实例的进入 / 离开（由模式实例的 ref 挂载回调驱动，提交期同步完成）----

  /**
   * 模式实例的 ref 挂载回调：实例身份变化时先让旧实例让位（`clearDisplayMode()`——旧模式
   * 收尾自身在途动作），再让新实例进入（`initDisplayMode()`），随后向新实例下发一次当前缩放
   * （模式不订阅缩放值）。都在实例挂载 / 卸载的那一刻同步完成，因此任何 `goToPage` 都排在
   * 进入与缩放下发之后，不存在「未进入就跳转」。
   */
  const attachModeInstance = useCallback((instance: ReaderModeHandle | null) => {
    const previous = modeRef.current;
    if (previous === instance) return;
    modeRef.current = instance;
    previous?.clearDisplayMode();
    instance?.initDisplayMode();
    // 缩放由阅读器下发（不进入换屏路径）：进入时向模式实例下发一次当前缩放，
    // 其后缩放值变化时由下方 effect 对当前实例各下发一次；本次即最近下发值，effect 不再重放
    lastZoomModeDispatchedRef.current = useReader.getState().zoomMode;
    instance?.setZoomMode(useReader.getState().zoomMode);
  }, []);

  // 缩放值变化：向当前模式实例下发一次（模式不订阅该值，收到后以本次入参更新自身缩放副本
  // 并重算呈现）；下发不触发跳转——本路径不经换屏、不调用 `goToPage`。挂载首轮与刚进入的
  // 缩放已由实例进入时下发过（记账一致），此处不再重复下发
  useEffect(() => {
    if (lastZoomModeDispatchedRef.current === zoomMode) return;
    lastZoomModeDispatchedRef.current = zoomMode;
    modeRef.current?.setZoomMode(zoomMode);
  }, [zoomMode]);

  // mousemove 边缘触发浮窗
  useEffect(() => {
    const margin = navigatorTriggerMargin;
    const side = navigatorSide;

    // 状态栏区域判定：读取 ReaderChrome 通过 ref 传入的状态栏元素引用（结构化容器引用，
    // 不依赖测试钩子）。用矩形判断而非 e.target 命中——状态栏空白区域 pointer-events: none，
    // 命中测试会穿透到下层元素，target 判断覆盖不到该区域。
    const isOverStatusBar = (x: number, y: number): boolean => {
      const statusBarEl = statusBarRef.current;
      if (!statusBarEl) return false;
      const rect = statusBarEl.getBoundingClientRect();
      return (
        x >= rect.left - STATUS_BAR_TRIGGER_PAD &&
        x <= rect.right + STATUS_BAR_TRIGGER_PAD &&
        y >= rect.top - STATUS_BAR_TRIGGER_PAD &&
        y <= rect.bottom + STATUS_BAR_TRIGGER_PAD
      );
    };

    const handler = (e: MouseEvent) => {
      if (navigatorOpenRef.current) return;

      // 如果通过键盘明确关闭：鼠标必须离开边缘区域才能重新触发
      if (navigatorExplicitlyClosedRef.current) {
        const { clientX, clientY } = e;
        const { innerWidth, innerHeight } = window;
        const leaveMargin = margin + 10; // 留 10px 缓冲，防止边界抖动
        let atEdge = false;
        switch (side) {
          case 'left':   atEdge = clientX <= leaveMargin; break;
          case 'right':  atEdge = innerWidth - clientX <= leaveMargin; break;
          case 'top':    atEdge = clientY <= leaveMargin; break;
          case 'bottom': atEdge = innerHeight - clientY <= leaveMargin; break;
        }
        if (atEdge) return; // 鼠标还在边缘区域，不重新打开
        navigatorExplicitlyClosedRef.current = false; // 已离开边缘，重置
      }

      // 状态栏区域不触发：状态栏浮于卷导航之上，在状态栏内打开浮窗会立即被状态栏
      // 遮挡并打断其控件操作。仅拦截「打开」，上方明确关闭后的离开重置逻辑不受影响
      if (isOverStatusBar(e.clientX, e.clientY)) return;

      const { clientX, clientY } = e;
      const { innerWidth, innerHeight } = window;

      let shouldOpen = false;
      switch (side) {
        case 'left':   shouldOpen = clientX <= margin; break;
        case 'right':  shouldOpen = innerWidth - clientX <= margin; break;
        case 'top':    shouldOpen = clientY <= margin; break;
        case 'bottom': shouldOpen = innerHeight - clientY <= margin; break;
      }
      if (shouldOpen) {
        navigatorOpenRef.current = true;
        showNavigator();
      }
    };

    window.addEventListener('mousemove', handler);
    return () => window.removeEventListener('mousemove', handler);
  }, [navigatorSide, navigatorTriggerMargin, showNavigator]);

  // 离开阅读器：清空消息窗口与阅读器会话、复位图片工具栏的全局运行态（会话边界；切卷不清理）
  useEffect(() => {
    return () => {
      // 离开阅读器即结束会话，下次进入从零开始：卸载时清空消息窗口并复位阅读器会话
      // （`close()` 清空卷 id、卷信息、展示页范围、首末屏与邻居；页码变化已在换屏时写入，
      // 关闭不写进度）
      messageService.clear();
      useReader.getState().close();
      // 图片工具栏开关复位为默认关闭（全局运行态，不落盘）
      setSmartImageToolbarEnabled(false);
    };
  }, []);

  // ---- 失败与边界提示 ----

  // 翻页 / 翻卷到边界时的提示（经消息服务的提示入口直接产生一条无状态提示，无进度状态），
  // 同一提示 1.5s 内不重复产生（不同种类的边界提示互不抑制）。
  // 去抖按提示种类记录：同一种提示重复触发时各自成条，去抖只负责抑制 1.5s 内的连发
  const notifyBoundary = useCallback((kind: BoundaryKind, text: string) => {
    const now = Date.now();
    if (now - (lastBoundaryMessageAt.current.get(kind) ?? 0) <= 1500) return;
    lastBoundaryMessageAt.current.set(kind, now);
    messageService.notify(text);
  }, []);

  // ---- 换屏操作：单一在途 + 忙时丢弃 ----

  /**
   * 独占执行一次换屏操作：已在跑时立即丢弃本次触发——返回已解决的 promise，不排队、不补做、
   * 不产生消息、不改变任何状态；否则占用在跑标记并执行本次操作，结束（成功、抛错或中止）时
   * 清除自己那份标记，任何异常都不会把阅读器留在忙碌态。
   *
   * 显示模式按「自己的本屏渲染范围」计算目标，而该范围要等上一屏建立后才推进：忙时丢弃使在跑
   * 的换屏不被同一份旧范围算出的第二个目标打断，「冻结 → 解冻」也始终成对（不靠时间错开）。
   * 被丢弃的触发不会在操作结束后重放。守卫只在入口；动作函数由本次操作内部直接调用，不再经
   * 本函数，故不会被误丢。
   *
   * 凭据只清除自己那份：被中止的操作由中止它的一方释放标记（见 `releaseOperation`），它此后
   * 不再运行，也不能清掉别人的标记。
   */
  const runExclusive = useCallback(
    (
      task: () => Promise<void> | void,
      owner: symbol = Symbol('reader-operation'),
    ): Promise<void> => {
      if (runningOperationRef.current !== null) return Promise.resolve();
      runningOperationRef.current = owner;
      return (async () => {
        try {
          await task();
        } finally {
          if (runningOperationRef.current === owner) runningOperationRef.current = null;
        }
      })();
    },
    [],
  );

  /** 释放指定操作占用的在跑标记（仅当它仍是当前占用者）：用于已被中止、不会再运行的操作。 */
  const releaseOperation = useCallback((owner: symbol) => {
    if (runningOperationRef.current === owner) runningOperationRef.current = null;
  }, []);

  /** 在独占操作里跑一次导航动作：被丢弃的触发不产生消息，真实失败产生「阅读操作失败」消息。 */
  const runNavigation = useCallback((task: () => Promise<void>) => {
    runExclusive(task).catch((e) => {
      if (e instanceof DOMException && e.name === 'AbortError') return;
      messageService.failed(
        NAV_FAILED_TEXT,
        e instanceof Error && e.message !== '' ? e.message : null,
      );
    });
  }, [runExclusive]);

  // ---- 附加效果调度 ----

  /**
   * 请求一次同步：让本屏对齐目标状态——本屏获取到的每张图 × 每个已登记图层，
   * 把该层的开关声明写成图层表里的目标状态；开着的图层再同步一次。发起后即退出。
   */
  const reconcile = useCallback(() => {
    const mode = modeRef.current;
    if (mode === null) return;
    const images = mode.getDisplayPages();
    for (const entry of listLayers()) {
      for (const image of images) {
        image.getLayer(entry.layer)?.setVisible(entry.visible);
        if (entry.visible) entry.service.sync(image);
      }
    }
  }, []);

  /** 自动翻译开关（状态栏与 T 键共用）：写入目标状态，再让本屏对齐。 */
  const toggleTranslation = useCallback(() => {
    setLayerVisible(TRANSLATION_LAYER_ID, !translationEnabled);
    reconcile();
  }, [reconcile, translationEnabled]);

  // ---- 工具栏开关 ----

  /**
   * 图片工具栏开关（状态栏入口）：只翻转图片模块的全局运行态——各图片视图自行订阅并写入
   * 自身开关，本组件不分发、不遍历图片。
   */
  const toggleToolbar = useCallback(() => {
    setSmartImageToolbarEnabled(!toolbarEnabled);
  }, [toolbarEnabled]);

  // ---- 换屏动作 ----
  // 下一页 / 上一页 / 跳页 / 切显示模式是动作函数：一律立即执行、自身不受入口守卫（守卫只发生
  // 在各入口）。各自原地完整执行换屏步骤（模式不在场 → 边界判定 → 冻结 → 模式换页 → 记录 →
  // 解冻 → 模式初始化），不复用彼此、不另抽公共函数；打开卷经跳页显示恢复页，不重复换屏步骤。
  // 失败出口一致：换页失败在 `finally` 里重新解冻后抛出——模式抛错原样抛出，返回值失败抛
  // `ReaderOperationError`；动作不产生失败消息，由入口 catch 呈现。

  /**
   * 下一页：模式不在场直接返回；末页边界按会话记录判定，在边界只产生一次性提示（1.5s 去抖）、
   * 不冻结、不调用模式；非边界时执行一次完整换屏（换页中等模式把过渡动画播完、新屏渲染提交，
   * 随后用返回值记录页范围与首末屏——会话在此写进度——再解冻并通知模式页面准备完毕）。
   * 换页失败（模式抛错或返回失败）时经 `finally` 解冻并抛出，不写会话记录。
   */
  const nextPage = useCallback(async (): Promise<void> => {
    // 模式不在场：无换屏可执行（先于边界判定）
    const mode = modeRef.current;
    if (mode === null) return;
    // 边界按会话记录判定：在边界只产生一次性提示，不冻结、不调用模式
    if (useReader.getState().isEnd) {
      notifyBoundary('pageEnd', '已到末页');
      return;
    }
    // 冻结：取本模式全部页对象逐个冻结（定格当前帧、在播落暂停）
    for (const image of mode.getAllPages()) image.freeze();
    try {
      // 换页：等模式过渡动画播完、新屏渲染提交后返回本屏事实（页范围、首末屏）
      const intent = await mode.nextPage();
      // 返回值失败：以携带原因的 ReaderOperationError 抛出，不写会话记录
      if (!intent.ok) throw new ReaderOperationError(intent.reason, intent.detail);
      // 记录：本屏页范围与首末屏写入会话（落进度）
      useReader.getState().updateProgress(intent.pageRange, intent.isFirst, intent.isEnd);
    } finally {
      // 解冻：重新取全部页对象逐个解冻（换页期间新挂载的对象出场即冻结，须在此解）
      for (const image of mode.getAllPages()) image.unfreeze();
    }
    // 模式的页面准备完毕通知
    mode.initPage();
    // 附加效果：对本屏展示页 × 打开的图层各同步一次
    reconcile();
  }, [notifyBoundary, reconcile]);

  /**
   * 上一页：模式不在场直接返回；首页边界按会话记录判定，在边界只产生一次性提示（1.5s 去抖）、
   * 不冻结、不调用模式；非边界时执行一次完整换屏（换页中等模式把过渡动画播完、新屏渲染提交，
   * 随后用返回值记录页范围与首末屏——会话在此写进度——再解冻并通知模式页面准备完毕）。
   * 换页失败（模式抛错或返回失败）时经 `finally` 解冻并抛出，不写会话记录。
   */
  const prevPage = useCallback(async (): Promise<void> => {
    // 模式不在场：无换屏可执行（先于边界判定）
    const mode = modeRef.current;
    if (mode === null) return;
    // 边界按会话记录判定：在边界只产生一次性提示，不冻结、不调用模式
    if (useReader.getState().isFirst) {
      notifyBoundary('pageStart', '已到首页');
      return;
    }
    // 冻结：取本模式全部页对象逐个冻结（定格当前帧、在播落暂停）
    for (const image of mode.getAllPages()) image.freeze();
    try {
      // 换页：等模式过渡动画播完、新屏渲染提交后返回本屏事实（页范围、首末屏）
      const intent = await mode.prevPage();
      // 返回值失败：以携带原因的 ReaderOperationError 抛出，不写会话记录
      if (!intent.ok) throw new ReaderOperationError(intent.reason, intent.detail);
      // 记录：本屏页范围与首末屏写入会话（落进度）
      useReader.getState().updateProgress(intent.pageRange, intent.isFirst, intent.isEnd);
    } finally {
      // 解冻：重新取全部页对象逐个解冻（换页期间新挂载的对象出场即冻结，须在此解）
      for (const image of mode.getAllPages()) image.unfreeze();
    }
    // 模式的页面准备完毕通知
    mode.initPage();
    // 附加效果：对本屏展示页 × 打开的图层各同步一次
    reconcile();
  }, [notifyBoundary, reconcile]);

  /**
   * 跳到指定页（越界由显示模式按总页数钳位）：模式不在场直接返回；无边界判定（跳页没有边界）。
   * 其后执行一次完整换屏：冻结 → 等模式换页把过渡动画播完、新屏渲染提交 → 用返回值记录页范围
   * 与首末屏（会话在此写进度）→ 解冻 → 通知模式页面准备完毕。
   * 换页失败（模式抛错或返回失败）时经 `finally` 解冻并抛出，不写会话记录。
   */
  const goToPage = useCallback(async (page: number): Promise<void> => {
    // 模式不在场：无换屏可执行
    const mode = modeRef.current;
    if (mode === null) return;
    // 冻结：取本模式全部页对象逐个冻结（定格当前帧、在播落暂停）
    for (const image of mode.getAllPages()) image.freeze();
    try {
      // 换页：等模式过渡动画播完、新屏渲染提交后返回本屏事实（页范围、首末屏）；目标页由模式
      // 按总页数钳位
      const intent = await mode.goToPage(page);
      // 返回值失败：以携带原因的 ReaderOperationError 抛出，不写会话记录
      if (!intent.ok) throw new ReaderOperationError(intent.reason, intent.detail);
      // 记录：本屏页范围与首末屏写入会话（落进度）
      useReader.getState().updateProgress(intent.pageRange, intent.isFirst, intent.isEnd);
    } finally {
      // 解冻：重新取全部页对象逐个解冻（换页期间新挂载的对象出场即冻结，须在此解）
      for (const image of mode.getAllPages()) image.unfreeze();
    }
    // 模式的页面准备完毕通知
    mode.initPage();
    // 附加效果：对本屏展示页 × 打开的图层各同步一次
    reconcile();
  }, [reconcile]);

  /**
   * 切换显示模式（与随后的一次跳转是同一次操作）：写入模式值并持久化 → `flushSync` 让旧模式
   * 让位与新模式进入在该次提交内完成 → 以本屏展示页范围的首端调 `goToPage` 跳转一次（展示页
   * 范围由新模式换页返回值写入，切换失败保持原状）。模式不在场时跳页直接返回。
   * 跳转只随模式真正切换发生：模式值未变时不重跳（同一「卷 + 模式」只跳一次）。
   */
  const applyDisplayMode = useCallback(async (modeId: string): Promise<void> => {
    if (useReader.getState().displayMode === modeId) return;
    setDisplayMode(modeId);
    flushSync(() => {});
    await goToPage(useReader.getState().displayRange.start);
  }, [goToPage]);

  /**
   * 打开卷：在画廊选中该卷 → 请求卷信息 → 取该卷阅读进度恢复页（无记录 0、按总页数钳位）→
   * 经 `goToPage` 建立首屏。URL 进入（含画廊选中态的同步）与切卷共用本动作；进入阅读器必然
   * 重新走一遍完整打开（离开即结束会话，store 中不再持有上一次的卷），换屏细节全部经跳页
   * 执行，不在此重复。
   * 卷信息请求失败只清空加载态与卷信息后原样抛出，不写消息、不包装错误；被下一次打开取代的
   * 请求（AbortError）不改状态、原样抛出。首屏跳页失败同样原样上抛给入口。
   */
  const openVolume = useCallback(async (id: number, signal?: AbortSignal): Promise<void> => {
    // 同步画廊的选中卷：URL 直开的打开已不经画廊入口，选中态由本动作补上，保证「直接打开 / 刷新」
    // 后画廊回到阅读器前的选中卷与本次一致
    useGallery.getState().selectVolume(id);
    // 会话开始：加载态置真、卷 id 写入；卷信息、展示页范围（空展示页范围：末端小于首端）、
    // 首末屏与邻居清空，防止旧值在新卷信息到达前参与渲染
    useReader.setState({
      loading: true, volumeId: id, volumeInfo: null,
      displayRange: { start: 0, end: -1 }, isFirst: true, isEnd: true,
      prevVolumeId: null, nextVolumeId: null,
    });
    // 请求卷信息（画廊服务）。被下一次打开取代的请求（AbortError）不改状态、原样抛出；
    // 真实失败只清空加载态与卷信息后原样抛出（失败消息由入口 catch 产生）
    let volume: GalleryVolume;
    try {
      volume = await getVolume(id, signal);
    } catch (e) {
      if (e instanceof DOMException && e.name === 'AbortError') throw e;
      useReader.setState({ loading: false, volumeInfo: null });
      throw e;
    }
    // 成功：写卷信息与加载态；flushSync 让新卷的显示模式实例在该次提交里完成挂载进入，再显示——
    // 不等待任何「模式已挂载」信号，也不按时长协调
    useReader.setState({ volumeInfo: volume, loading: false });
    flushSync(() => {});
    // 页码：该卷阅读进度恢复页（无记录 0，从头开始），按总页数钳位
    const totalPages = volume.page_count;
    const page =
      totalPages > 0 ? Math.max(0, Math.min(volume.progress?.lastPage ?? 0, totalPages - 1)) : 0;
    // 以恢复页跳页建立首屏（完整换屏经 goToPage）；跳页失败原样上抛给入口
    await goToPage(page);
  }, [goToPage]);

  // URL 卷变化触发打开卷的统一动作（独占执行：有换屏在跑时本次触发被丢弃，挂载时在跑标记必为空、
  // 照常执行）；离开阅读器即结束会话（卸载时 `close()` 清空），卸载后再次进入同一卷也完整重走
  // 打开。该卷正由切卷动作打开时不在此重复打开（结果由那次调用交出）。打开失败在此产生
  // 「打开卷失败」消息。
  useEffect(() => {
    if (volumeId === null) return;
    if (switchingVolumeRef.current === volumeId) return;
    const ac = new AbortController();
    // 本次打开的操作凭据：路由再次变化时它随中止立即释放，新的打开不被上一次的残留标记挡住
    const owner = Symbol('route-open');
    runExclusive(() => openVolume(volumeId, ac.signal), owner).catch((e) => {
      if (e instanceof DOMException && e.name === 'AbortError') return; // 已被下一次打开取代
      messageService.failed(
        OPEN_VOLUME_FAILED_TEXT,
        e instanceof Error && e.message !== '' ? e.message : null,
      );
    });
    return () => {
      // 路由再次变化 / 离开阅读器：中止本次打开，并立即释放它在跑标记（它不会跑完）
      ac.abort();
      releaseOperation(owner);
    };
  }, [openVolume, releaseOperation, runExclusive, volumeId]);

  // 刷新当前屏（视口尺寸变化）：以本屏展示页范围首端调 `goToPage` 跳转一次；防抖吸收连续变化，
  // 忙时（有换屏在跑）本次刷新被丢弃、不补做；失败在此产生「阅读操作失败」消息。
  const refreshTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const scheduleRefresh = useCallback(() => {
    if (refreshTimerRef.current !== null) clearTimeout(refreshTimerRef.current);
    refreshTimerRef.current = setTimeout(() => {
      refreshTimerRef.current = null;
      runNavigation(() => goToPage(useReader.getState().displayRange.start));
    }, 150);
  }, [goToPage, runNavigation]);

  // ---- 换卷 ----

  /**
   * 切到指定卷：导航到新卷 → 经 openVolume 打开新卷（画廊选中态由其同步）、以其既有进度恢复页
   * 建立首屏（openVolume 立即执行，本动作在独占操作内被调用时直接调用——再经入口会把自己当忙
   * 而丢弃；打开失败原样上抛给入口）。切卷时模式组件随加载态卸载，旧模式让位由卸载回调
   * （`attachModeInstance`）完成，本动作不重复负责。
   */
  const switchVolume = useCallback(async (targetId: number): Promise<void> => {
    switchingVolumeRef.current = targetId;
    navigate(`/read/${targetId}`);
    try {
      await openVolume(targetId);
    } finally {
      switchingVolumeRef.current = null;
    }
  }, [navigate, openVolume]);

  const nextVolume = useCallback(async (): Promise<void> => {
    let target = useReader.getState().nextVolumeId;
    if (target === null) {
      // 邻居查询失败原样抛出，由入口 catch 产生失败消息
      await useReader.getState().ensureNextVolume();
      target = useReader.getState().nextVolumeId;
    }
    if (target === null) {
      notifyBoundary('volumeEnd', '已到最后一卷');
      return;
    }
    await switchVolume(target);
  }, [notifyBoundary, switchVolume]);

  const prevVolume = useCallback(async (): Promise<void> => {
    let target = useReader.getState().prevVolumeId;
    if (target === null) {
      // 邻居查询失败原样抛出，由入口 catch 产生失败消息
      await useReader.getState().ensurePrevVolume();
      target = useReader.getState().prevVolumeId;
    }
    if (target === null) {
      notifyBoundary('volumeStart', '已到第一卷');
      return;
    }
    await switchVolume(target);
  }, [notifyBoundary, switchVolume]);

  useEffect(() => () => {
    if (refreshTimerRef.current !== null) clearTimeout(refreshTimerRef.current);
  }, []);

  // ---- 阅读器服务实现与登记 ----

  const service = useMemo<ReaderService>(() => ({
    // 服务是阅读器对外的方法（消费入口）：每次调用独占执行；忙时本次调用被丢弃——返回已解决的
    // promise，不抛错、不产生消息、不改变状态
    prevPage: () => runExclusive(() => prevPage()),
    nextPage: () => runExclusive(() => nextPage()),
    prevVolume: () => runExclusive(() => prevVolume()),
    nextVolume: () => runExclusive(() => nextVolume()),
    goToPage: (page) => runExclusive(() => goToPage(page)),
    setDisplayMode: (modeId) => runExclusive(() => applyDisplayMode(modeId)),
    setZoomMode,
    // 同步触发：对本屏获取到的图重跑一轮同步（发起即返回）
    reconcile,
    // 进度是阅读器会话的视图：展示页范围与首末屏取自会话记录，总页数取阅读器持有的卷信息；
    // 模式不在场（渲染门未过）时对外报告空范围与总页数 0
    getProgress: () => {
      if (modeRef.current === null) return { displayPages: [0, -1], totalPages: 0 };
      const { displayRange, volumeInfo } = useReader.getState();
      return {
        displayPages: [displayRange.start, displayRange.end],
        totalPages: volumeInfo?.page_count ?? 0,
      };
    },
    getVolume: () => useReader.getState().volumeInfo,
    getPages: () => modeRef.current?.getDisplayPages() ?? [],
    getCurrentDisplayMode: () => getCurrentDisplayMode(),
    getDisplayMode: (id) => getDisplayMode(id),
    listDisplayModes,
    getViewport: () => ({ ...viewportRef.current }),
  }), [runExclusive, prevPage, nextPage, prevVolume, nextVolume, goToPage, applyDisplayMode, reconcile]);

  // 挂载即登记、卸载只注销自己那份（旧实例的注销不会清掉新实例的服务）
  useEffect(() => provideReaderService(service), [service]);

  // 统一业务事件：翻页下/上（滚轮向下/向右=下一页，向上/向左=上一页）。
  // 导航浮窗/弹层打开时拒绝；忙时（有换屏在跑）本次触发丢弃，不排队、不补做。
  // 滚轮监听挂在阅读区容器上：容器随加载态重建，故 deps 含 loading 以在容器换节点后重挂。
  useEffect(() => {
    const off = onNativeEvent(
      'turn_page_down',
      () => {
        if (navigatorOpenRef.current) return;
        if (useUIStore.getState().overlay !== null) return;
        runNavigation(() => nextPage());
      },
      { element: containerRef.current, preventDefault: true },
    );
    return off;
  }, [nextPage, loading, runNavigation]);

  useEffect(() => {
    const off = onNativeEvent(
      'turn_page_up',
      () => {
        if (navigatorOpenRef.current) return;
        if (useUIStore.getState().overlay !== null) return;
        runNavigation(() => prevPage());
      },
      { element: containerRef.current, preventDefault: true },
    );
    return off;
  }, [prevPage, loading, runNavigation]);

  // 统一业务事件：翻卷下/上（滚轮/方向键）。弹层打开时放行（弹层在 volume 上下文消费）。
  useEffect(() => {
    const off = onNativeEvent('turn_volume_down', () => {
      if (navigatorOpenRef.current) return;
      if (useUIStore.getState().overlay !== null) return;
      runNavigation(() => nextVolume());
    });
    return off;
  }, [nextVolume, runNavigation]);

  useEffect(() => {
    const off = onNativeEvent('turn_volume_up', () => {
      if (navigatorOpenRef.current) return;
      if (useUIStore.getState().overlay !== null) return;
      runNavigation(() => prevVolume());
    });
    return off;
  }, [prevVolume, runNavigation]);

  // 统一业务事件：返回（Esc）→ 关闭阅读器回画廊
  useEffect(() => {
    const off = onNativeEvent('back', () => {
      if (useUIStore.getState().overlay !== null) return; // 弹层打开时 Esc 交给弹层自身处理
      close();
      navigate('/');
    });
    return off;
  }, [close, navigate]);

  // 统一业务事件：T 键 → 切换自动翻译开关（与状态栏开关同一入口）
  useEffect(() => {
    const off = onNativeEvent('toggle_translation', () => {
      if (useUIStore.getState().overlay !== null) return;
      toggleTranslation();
    });
    return off;
  }, [toggleTranslation]);

  // 视口尺寸变化：与监控字段变化共用同一条刷新路径（以本屏展示页范围首端停止后的值调
  // goToPage 跳转一次）。getBoundingClientRect 预读当前尺寸，避免初始回调与刚打开的屏
  // 重复跳转
  useEffect(() => {
    if (volumeId === null || loading) return;
    const el = containerRef.current;
    if (!el) return;

    const rect = el.getBoundingClientRect();
    let lastW = rect.width;
    let lastH = rect.height;
    if (rect.width > 0 && rect.height > 0) viewportRef.current = { width: rect.width, height: rect.height };

    const ro = new ResizeObserver((entries) => {
      for (const entry of entries) {
        const { width, height } = entry.contentRect;
        if (width <= 0 || height <= 0) continue;
        if (width === lastW && height === lastH) continue;
        lastW = width;
        lastH = height;
        viewportRef.current = { width, height };
        scheduleRefresh();
      }
    });
    ro.observe(el);
    return () => {
      ro.disconnect();
    };
  }, [volumeId, loading, scheduleRefresh]);

  // 卷信息未加载完成（loading）时只显示加载态，不渲染阅读模式组件
  if (volumeId === null || loading) {
    return (
      <div className={styles.reader}>
        <LoadingIndicator className={styles.empty} />
      </div>
    );
  }

  const modeDef = getDisplayMode(displayMode);
  const ModeComponent = modeDef?.component;
  // 模式实例建立首屏的起点：展示页范围为空时取该卷阅读进度恢复页（按总页数钳位、无记录 0），
  // 已建立取展示页范围首端——与会话记录一致，本组件不保留单独的页码
  const modeInitialPage =
    displayRange.end >= displayRange.start
      ? displayRange.start
      : volumePageCount > 0
        ? Math.max(0, Math.min(volumeInfo?.progress?.lastPage ?? 0, volumePageCount - 1))
        : 0;

  return (
    <div className={styles.reader} data-testid="reader-view">
      <div className={styles.pageContainer} ref={containerRef}>
        {/* 卷信息加载成功且 store 卷与 URL 卷一致才渲染阅读模式，确保卷信息未返回前零页码请求 */}
        {ModeComponent && !loading && volumePageCount > 0 && storeVolumeId === volumeId && (
          <ModeComponent
            key={volumeId}
            ref={attachModeInstance}
            volumeId={volumeId}
            initialPage={modeInitialPage}
            totalPages={volumePageCount}
          />
        )}
      </div>
      <AutoPlayPanel />
      <ReaderChrome
        statusBarRef={statusBarRef}
        volumeInfo={volumeInfo}
        zoomMode={zoomMode}
        displayMode={displayMode}
        pageRange={[displayRange.start, displayRange.end]}
        totalPages={volumePageCount}
        onClose={() => { close(); navigate('/'); }}
        onZoomModeChange={setZoomMode}
        onDisplayModeChange={(modeId) => {
          runNavigation(() => applyDisplayMode(modeId));
        }}
        onPrevPage={() => {
          runNavigation(() => prevPage());
        }}
        onNextPage={() => {
          runNavigation(() => nextPage());
        }}
        onGoToPage={(page) => {
          runNavigation(() => goToPage(page));
        }}
        onAutoPlayToggle={() => emitNativeEvent('open_auto_play')}
        translationEnabled={translationEnabled}
        onTranslateToggle={toggleTranslation}
        toolbarEnabled={toolbarEnabled}
        onToolbarToggle={toggleToolbar}
      />
      {navigatorVisible && (
        <VolumeNavigator
          volumeId={volumeId}
          side={navigatorSide}
          panelProps={navigatorPanelProps}
          onClose={(explicitlyClosed) => {
            navigatorOpenRef.current = false;
            if (explicitlyClosed) navigatorExplicitlyClosedRef.current = true;
            hideNavigator();
          }}
          onNavigate={(targetId) => {
            // 有换屏操作在跑：本次确认（点击卡片与 Enter 共用本入口）不生效——不导航、不关浮窗、
            // 不写选中态，浮窗保持原状可再点。先判忙再动作，避免「已经导航、而路由触发的打开卷被
            // 丢弃」：那会让地址变化而画面停在旧卷
            if (runningOperationRef.current !== null) return;
            // 确认后浮窗保持显示（关闭只来自 Esc 或指针离开）：切换后的新当前卷经 volumeId 变化
            // 重新取数并定位选中项；确认当前卷无动作
            if (targetId !== volumeId) {
              useGallery.getState().selectVolume(targetId);
              navigate(`/read/${targetId}`);
            }
          }}
        />
      )}
    </div>
  );
}
