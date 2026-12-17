/**
 * Copyright 2026 Arayuz
 * SPDX-License-Identifier: AGPL-3.0-only
 */

/**
 * 横向连页显示模式（模式声明在本文件末尾）。
 *
 * 职责：以当前页为中心的横向连页滑条显示模式。
 *
 * 能力：
 * - 设置：本模式的可见窗口字段在本文件声明（设置页可见），运行态随设置值同步，对外提供订阅式读取
 * - 槽位计算（中心页居中）：槽位尺寸是布局轨道（条带宽度与换屏过渡按它计算），不是图片显示尺寸
 * - 图片尺寸缓存（大小经 SmartImage 的 onLoad 加载完成事件携带，size 属性受控回传）
 * - 图片精确盒：图片按缓存尺寸适配进所在槽位（保持自身宽高比），SmartImage 经 inline style 布置为
 *   「自然尺寸 × scale」的精确盒（浮点 px 不取整），盒 = 图、居中由槽位 flex 对齐承担，适配留白
 *   留在槽位空隙；中心槽的轨道即按视口适配的精确盒（中心图片盒 = 适配进视口，侧槽图片盒 =
 *   适配进槽位）；尺寸未知（未出图）时盒为 0（不显示画面）
 * - 视口测量
 * - 条带过渡动画（本模式自己的动画时长，换屏方法等它播完才返回）
 * - 动图仅中心槽播放
 * - 不显示播放图标、不响应手动播放点击（未开启 SmartImage 允许手动播放开关）
 *
 * 契约：
 * - 可见窗口只有一份：运行态持有当前值，组件一律经 `useScrollWindow()` 订阅读取
 * - 可见窗口变化按新窗口生效：窗口值更新即触发重渲染，槽位与挂载页按新窗口重算（重取页由
 *   重渲染挂载完成），中心页不变、不触发跳转
 * - 可见窗口进设置页：设置值变化时本模块的更新回调被调用一次，回调只携带本次真正变化的字段，
 *   本模块据 `window` 是否出现更新运行态，未出现即保持原值
 * - 初始运行态由声明后用句柄 `list()` 读一次填入（持久化恢复值或补齐的默认值）
 * - totalPages <= 0 返回 null
 * - 视口尚未测量（宽度为 0）时不渲染条带
 * - 页面事实：展示页 = 中心页（1 条图片对象；侧槽与预取图不入展示页）；
 *   全部页 = 窗口内全部已挂载的页对象（含侧槽与预取）；首屏 / 末屏 = 中心页是否为首页 / 末页
 * - 翻页计算：本模式恒一页（当前页即中心页 `p`）；**nextPage / prevPage 由 goToPage 派生**——
 *   `nextPage()` = `goToPage(p + 1)`；`prevPage()` = `goToPage(p - 1)`；
 *   `goToPage(target)` 推进到本屏渲染范围 `[目标页, 目标页]`（目标页按总页数钳位，不做
 *   「目标页就是当前页就不动作」的短路），等条带过渡动画播完且新一屏渲染提交后
 *   返回本屏事实（页范围 = [中心页, 中心页]，首末屏 = 中心页是否首页 / 末页）
 * - 过渡动画的完成判定只取 framer-motion 自己的完成事件（条带位移动画的 `onAnimationComplete`、
 *   槽位布局动画的 `onLayoutAnimationComplete`）：**不设超时、不做位移收敛判定、不设任何兜底**。
 *   换屏不改变条带宽度、也不改变窗口内任何已有槽位的尺寸时，本次换屏没有动画可等，直接返回
 * - 新屏初始化：`initPage()`（「页面准备完毕」通知）对中心页发 play() 播放指令
 * - 本屏中心页：一个页号（初值取自阅读器下发的起始页，只由翻页方法改）。窗口由本模式设置的
 *   `scroll.window` 决定、窗口内的图才是本模式持有的全部页；一次改动经 `flushSync` 同步提交，
 *   过渡动画仍只等 framer-motion 的完成事件，故翻页方法返回时新屏已挂载、动画已播完
 * - 进入：按容器尺寸对齐视口；离开：把在途过渡动画的等待者当场落地（让等待中的换屏立即有结果）
 * - 播放编排：换屏开始时对窗口内全部句柄发 pause()（画面停在暂停时的当前帧），过渡期因此
 *   没有动图在播；过渡结束后的起播由新屏初始化对中心页发 play() 完成（从暂停处继续，
 *   未就绪时仅置播放状态、加载完成后自动兑现；首次播放 = 从首帧开始）
 */
import { forwardRef, useMemo, useState, useRef, useCallback, useLayoutEffect } from 'react';
import type { CSSProperties } from 'react';
import { flushSync } from 'react-dom';
import { motion, AnimatePresence, type Easing } from 'framer-motion';
import { create } from 'zustand';
import { api } from '@/api/client';
import { declareSettingsModule } from '@/stores/settings';
import { ZoomMode } from '@/stores/frontendSettings';
import { SmartImageView } from '../../components/SmartImage/SmartImageView';
import type { SmartImageHandle } from '../../components/SmartImage/SmartImage';
import { pageLabels } from '@/lib/pageLabels';
import { useStableHandle } from './stableHandle';
import type { ReaderDisplayMode, ReaderModeProps, ReaderModeHandle, ScreenIntent } from './types';
import styles from './ScrollMode.module.css';

/** 横向连页设置运行态。 */
interface ScrollSettingsState {
  /** 可见窗口（页数，恒为奇数：5 / 7 / 9） */
  window: string;
}

const useScrollSettingsStore = create<ScrollSettingsState>(() => ({
  window: '9',
}));

/** 横向连页设置句柄：可见窗口存放在本模块的字段声明里。 */
const scrollSettings = declareSettingsModule({
  module: 'scroll',
  title: '横向连页',
  order: 22,
  fields: [
    {
      key: 'window',
      label: '可见窗口',
      type: 'select',
      default: '9',
      storage: 'local',
      visible: true,
      options: [
        { value: '5', label: '5 页' },
        { value: '7', label: '7 页' },
        { value: '9', label: '9 页' },
      ],
    },
  ],
  update(changes) {
    if (changes.window === undefined) return;
    useScrollSettingsStore.setState({ window: changes.window });
  },
});

// 运行态初值：初始化时读一次本模块设置值（持久化恢复值或补齐的默认值）
const initialValues = scrollSettings.list();
useScrollSettingsStore.setState({ window: initialValues.window });

/** 可见窗口（订阅式读取，值变化时触发重渲染）。 */
function useScrollWindow(): string {
  return useScrollSettingsStore((state) => state.window);
}

const SPACING = 14;
const MARGIN_H = 20;
const OUT_CUBIC: Easing = [0.33, 1, 0.68, 1];

// 条带过渡动画时长（毫秒）：本模式自己的内部事实，只用于驱动并等待本模式自己的动画。
const TRANSITION_MS = 200;
const TRANSITION_SEC = TRANSITION_MS / 1000;

type Dimensions = { width: number; height: number };

/** 非中心槽（tier >= 1）的槽位尺寸（布局轨道，不是图片显示尺寸）：按距中心距离分级缩小
 *  （tier 越大越小），并设最小宽度/高度兜底，防止槽位完全不可见。中心槽尺寸由调用方按
 *  fitWindowSize 计算，不经过本函数。 */
function getCellSize(vw: number, vh: number, tier: number): { w: number; h: number } {
  const VH = Math.max(120, vh);
  const VW = Math.max(160, vw);
  if (tier === 0) {
    const h = VH;
    const w = Math.max(200, Math.min(VW * 0.58, h * 0.82));
    return { w: Math.round(w), h: Math.round(h) };
  }
  const factors = [0.44, 0.30, 0.22, 0.16];
  const f = factors[Math.min(tier - 1, factors.length - 1)]!;
  const cw0 = Math.max(200, Math.min(VW * 0.58, VH * 0.82));
  return {
    w: Math.max(48, Math.round(cw0 * f)),
    h: Math.max(72, Math.round(VH * f)),
  };
}

/** 中心槽的槽位尺寸：按图片真实宽高比将图片 fit 进视口（scale = min(vw / imgW, vh / imgH)）。
 *  该轨道即中心图片的精确盒——图片盒适配进本轨道等于适配进视口；盒 = 图契约：返回浮点尺寸
 *  （不取整），盒 aspect 与图片 aspect 精确一致，contain 兜底不引入亚像素留白；
 *  imgW / imgH 非正时返回 0 尺寸。 */
function fitWindowSize(
  vw: number,
  vh: number,
  imgW: number,
  imgH: number,
): { w: number; h: number } {
  if (imgW <= 0 || imgH <= 0) return { w: 0, h: 0 };
  const scale = Math.min(vw / imgW, vh / imgH);
  return {
    w: Math.max(1, imgW * scale),
    h: Math.max(1, imgH * scale),
  };
}

/** 槽内图片精确盒：scale = min(槽宽 / 自然宽, 槽高 / 自然高)，SmartImage 经 inline style 布置为
 *  「自然尺寸 × scale」的精确盒（浮点 px 不取整），盒 = 图、居中由槽位 flex 对齐承担，适配留白
 *  留在槽位空隙；中心槽的轨道即按视口适配的精确盒，故中心图片盒 = 适配进视口、侧槽图片盒 =
 *  适配进槽位。自然尺寸未知（未出图）时盒为 0（不显示画面）。 */
function imageBoxStyle(
  slot: { w: number; h: number },
  natural: Dimensions | null,
): CSSProperties {
  if (!natural || natural.width <= 0 || natural.height <= 0 || slot.w <= 0 || slot.h <= 0) {
    return { width: 0, height: 0 };
  }
  const scale = Math.min(slot.w / natural.width, slot.h / natural.height);
  return { width: natural.width * scale, height: natural.height * scale };
}

/** 生成以 current 为中心的 windowSize 个槽位（恒为奇数，保证中心页居中）。
 *  槽位页索引 = current ± offset；越界（< 0 或 >= total）的槽位标记 isBlank，不渲染图片。
 *  windowSize 须为奇数（5 / 7 / 9）。 */
function computeSlots(
  current: number,
  total: number,
  windowSize: number,
): Array<{ pageIndex: number; isBlank: boolean }> {
  const half = (windowSize - 1) >> 1;
  const slots: Array<{ pageIndex: number; isBlank: boolean }> = [];
  for (let offset = -half; offset <= half; offset++) {
    const pi = current + offset;
    slots.push({ pageIndex: pi, isBlank: pi < 0 || pi >= total });
  }
  return slots;
}

interface Cell {
  pageIndex: number;
  isBlank: boolean;
  offset: number;
  tier: number;
  size: { w: number; h: number };
}

/** 按中心页算出整条条带的槽位（渲染与换屏共用同一份计算：换屏据此得到条带的目标位移）。 */
function buildCells(
  current: number,
  total: number,
  windowSize: number,
  vw: number,
  vh: number,
  dimensions: Record<number, Dimensions>,
): Cell[] {
  if (total <= 0) return [];
  const half = (windowSize - 1) >> 1;
  return computeSlots(current, total, windowSize).map((slot, idx) => {
    const offset = idx - half;
    const tier = Math.abs(offset);
    const cached = dimensions[slot.pageIndex];
    const size =
      tier === 0 && cached
        ? fitWindowSize(vw, vh, cached.width, cached.height)
        : getCellSize(vw, vh, tier);
    return { ...slot, offset, tier, size };
  });
}

/** 条带总宽（槽位宽之和 + 槽间距 + 两侧外边距）。 */
function stripWidthOf(cells: Cell[]): number {
  if (cells.length === 0) return 0;
  return (
    2 * MARGIN_H +
    cells.reduce((sum, c) => sum + c.size.w, 0) +
    Math.max(0, cells.length - 1) * SPACING
  );
}

/** 本次换屏是否产生过渡动画：条带宽度变化（条带要位移）或窗口内同一页换了槽位尺寸（该槽位要
 *  布局动画）。两者皆无时本次换屏没有动画可等。 */
function hasScreenTransition(prev: Cell[], next: Cell[], prevX: number, nextX: number): boolean {
  if (prevX !== nextX) return true;
  const boxes = new Map(prev.map((c) => [c.pageIndex, `${c.isBlank}:${c.size.w}x${c.size.h}`]));
  for (const cell of next) {
    const before = boxes.get(cell.pageIndex);
    // 新进入窗口的槽位没有上一次的尺寸：挂载即到位，不产生布局动画
    if (before === undefined) continue;
    if (before !== `${cell.isBlank}:${cell.size.w}x${cell.size.h}`) return true;
  }
  return false;
}

export const ScrollMode = forwardRef<ReaderModeHandle, ReaderModeProps>(
  ({ volumeId, initialPage, totalPages }, ref) => {
    const containerRef = useRef<HTMLDivElement>(null);
    const [viewportSize, setViewportSize] = useState({ width: 0, height: 0 });
    const [dimensions, setDimensions] = useState<Record<number, Dimensions>>({});
    const windowSize = Number(useScrollWindow());
    // 本模式的屏 = **中心页 + 可见窗口**：中心页是状态（翻页只换它），窗口内的图才是本模式持有的
    // 全部页对象（由 imageHandlesRef 按页登记）；窗口大小来自设置，不是屏范围的一部分
    const [centerPage, setCenterPage] = useState(initialPage);

    /** 按容器当前尺寸测量视口（宽度为 0 时不采用）。条带渲染与条带宽度都以它为前提。 */
    const measureViewport = useCallback(() => {
      const el = containerRef.current;
      if (!el) return;
      const { clientWidth, clientHeight } = el;
      if (clientWidth > 0 && clientHeight > 0) {
        setViewportSize({ width: clientWidth, height: clientHeight });
      }
    }, []);

    // 挂载即同步首测：首帧就按真实视口渲染，避免先按 0 尺寸渲染再跳变
    useLayoutEffect(() => {
      measureViewport();
    }, [measureViewport]);

    /** onLoad：把随加载完成事件携带的该页图片大小写入 dimensions 缓存（等值不入库） */
    const handleSizeChange = useCallback((pageIndex: number, s: { width: number; height: number }) => {
      setDimensions((prev) => {
        const existing = prev[pageIndex];
        if (
          existing &&
          existing.width === s.width &&
          existing.height === s.height
        ) {
          return prev;
        }
        return { ...prev, [pageIndex]: { width: s.width, height: s.height } };
      });
    }, []);

    // ---- 动图播放控制 ----
    // 播放编排只有两处：换屏开始时对窗口内全部句柄发 pause()（画面停在暂停时的当前帧），
    // 新屏初始化时对中心页发 play()（从暂停处继续；未就绪时仅置播放状态、加载完成后由
    // SmartImage 自动兑现）。不靠定时器决定谁该播——过渡期间窗口内没有动图在播。
    const imageHandlesRef = useRef(new Map<number, SmartImageHandle | null>());

    // 本屏渲染范围只由翻页方法推进（见下方 goToPage）；当前中心页即范围首端

    const vw = viewportSize.width || 800;
    const vh = viewportSize.height || 600;

    const cells = useMemo(
      () => buildCells(centerPage, totalPages, windowSize, vw, vh, dimensions),
      [centerPage, totalPages, windowSize, vw, vh, dimensions],
    );

    const stripWidth = useMemo(() => stripWidthOf(cells), [cells]);

    const stripTargetX = useMemo(() => vw / 2 - stripWidth / 2, [vw, stripWidth]);

    /** 换屏过渡的完成等待者：由条带位移动画或槽位布局动画的完成事件兑现（换屏严格串行，至多一个） */
    const transitionWaiterRef = useRef<(() => void) | null>(null);
    const resolveTransition = useCallback(() => {
      const resolve = transitionWaiterRef.current;
      if (resolve === null) return;
      transitionWaiterRef.current = null;
      resolve();
    }, []);

    // 跳页：把**中心页**换到目标页（目标页按总页数钳位，不做「目标页就是当前页即不动作」的
    // 短路）：先量视口、暂停窗口内全部动图，再用 `flushSync` 把新中心页同步提交（窗口内的图
    // 随之按新中心页重算、新屏已挂载），最后等本次过渡动画播完才返回。过渡的完成只等
    // framer-motion 的动画完成事件（条带位移 / 槽位布局），不设超时、不做位移收敛判定、不设兜底
    const goToPage = useCallback(async (target: number): Promise<ScreenIntent> => {
      const clamped = Math.max(0, Math.min(target, totalPages - 1));
      // 视口测量先做（ResizeObserver 触发的重建靠它把新尺寸落进渲染）
      measureViewport();
      // 过渡开始：窗口内全部暂停（原中心页停当前帧，新中心页待新屏初始化的 play() 起播）
      for (const handle of imageHandlesRef.current.values()) handle?.pause();
      // 目标屏的槽位与条带位移按与渲染同一份计算得出：据此判定本次换屏是否真的产生过渡
      //（条带宽度变化 = 条带位移动画；窗口内同一页换了槽位尺寸 = 该槽位布局动画）
      const nextCells = buildCells(clamped, totalPages, windowSize, vw, vh, dimensions);
      const nextX = vw / 2 - stripWidthOf(nextCells) / 2;
      const willAnimate = hasScreenTransition(cells, nextCells, stripTargetX, nextX);
      flushSync(() => setCenterPage(clamped));
      // 本屏事实（页范围 = [中心页, 中心页]，首末屏 = 中心页是否首页 / 末页）
      const facts: ScreenIntent = {
        ok: true,
        pageRange: { start: clamped, end: clamped },
        isFirst: clamped <= 0,
        isEnd: clamped >= totalPages - 1,
      };
      if (!willAnimate) return facts;
      // 新一屏已提交、动画已起播：等本次过渡的那一次动画完成事件
      await new Promise<void>((resolve) => {
        transitionWaiterRef.current = resolve;
      });
      return facts;
    }, [totalPages, measureViewport, cells, dimensions, vw, vh, windowSize, stripTargetX]);

    useStableHandle(ref, () => ({
      // 本屏展示页：中心页 1 条图片对象（侧槽与预取图是本模式持有的额外页，不进展示页）
      getDisplayPages: () => {
        const image = imageHandlesRef.current.get(centerPage);
        return image ? [image] : [];
      },
      // 全部页：窗口内全部已挂载的页对象（含侧槽与预取）——窗口内的图才是本模式持有的页
      getAllPages: () =>
        [...imageHandlesRef.current.values()].filter(
          (handle): handle is SmartImageHandle => handle != null,
        ),
      // 进入：按当前容器尺寸对齐视口；离开：把在途过渡动画的等待者当场落地——模式让位后
      // 它的动画不再有完成事件
      initDisplayMode: measureViewport,
      clearDisplayMode: resolveTransition,
      // 上一页 / 下一页：由 goToPage 派生（目标页由 goToPage 按总页数钳位）
      prevPage: () => goToPage(centerPage - 1),
      nextPage: () => goToPage(centerPage + 1),
      goToPage,
      // 「页面准备完毕」通知：等中心页图片就绪后发 play() 播放指令（静态图为 no-op；
      // 加载失败不播）
      initPage: () => {
        const image = imageHandlesRef.current.get(centerPage);
        if (image == null) return;
        void image.waitLoaded().then(() => image.play(), () => {});
      },
      // 缩放下发：本模式只支持 fit_window（中心槽按 fit_window 贴合视口），收到下发不改变呈现
      setZoomMode: () => {},
    }));

    if (totalPages <= 0) return null;

    /** 条带位移与槽位布局共用同一个过渡（同时长、同曲线） */
    const transition = { duration: TRANSITION_SEC, ease: OUT_CUBIC };

    return (
      <div className={styles.container} ref={containerRef}>
        {viewportSize.width > 0 && (
          <motion.div
            className={styles.strip}
            initial={false}
            animate={{ x: stripTargetX }}
            transition={transition}
            onAnimationComplete={resolveTransition}
            style={{ width: stripWidth }}
          >
          <AnimatePresence mode="popLayout" initial={false}>
            {cells.map((cell) => {
              const key = cell.isBlank
                ? `b-${cell.pageIndex}`
                : `p-${cell.pageIndex}`;
              // 该页自然尺寸（dimensions 缓存）：受控回传 SmartImage，也是其精确盒的输入
              const natural = dimensions[cell.pageIndex] ?? null;
              return (
                <motion.div
                  key={key}
                  layoutId={key}
                  layout
                  className={`${styles.cell}${cell.tier > 0 ? ` ${styles.side}` : ` ${styles.center}`}${cell.isBlank ? ` ${styles.blank}` : ''}`}
                  data-testid={cell.tier === 0 ? 'scroll-center-cell' : 'scroll-side-cell'}
                  style={{ width: cell.size.w, height: cell.size.h }}
                  transition={transition}
                  onLayoutAnimationComplete={resolveTransition}
                >
                  {cell.isBlank ? null : (
                    <>
                      {/* 不显示播放图标、不响应手动播放点击（未开启允许手动播放）：侧槽动图暂停时不显示图标 */}
                      <SmartImageView
                        ref={(el) => {
                          // 按页索引登记/注销句柄（中心槽与侧槽统一登记，play/pause 按中心页索引取句柄）
                          if (el) imageHandlesRef.current.set(cell.pageIndex, el);
                          else imageHandlesRef.current.delete(cell.pageIndex);
                        }}
                        labels={pageLabels(volumeId, cell.pageIndex)}
                        src={api.volumes.getPageUrl(volumeId, cell.pageIndex)}
                        style={imageBoxStyle(cell.size, natural)}
                        onLoad={(s) => handleSizeChange(cell.pageIndex, s)}
                        size={natural}
                      />
                      {cell.tier > 0 && <div className={styles.veil} />}
                    </>
                  )}
                </motion.div>
              );
            })}
          </AnimatePresence>
        </motion.div>
        )}
      </div>
    );
  },
);

ScrollMode.displayName = 'ScrollMode';

/** 横向连页模式声明（由 ./index.ts 登记到阅读器服务层）。 */
export const scrollMode: ReaderDisplayMode = {
  id: 'scroll', label: '横向连页',
  component: ScrollMode,
  supportedZoomModes: [ZoomMode.FitWindow],
  defaultZoomMode: ZoomMode.FitWindow,
};
