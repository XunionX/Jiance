/**
 * Copyright 2026 Arayuz
 * SPDX-License-Identifier: AGPL-3.0-only
 */

/**
 * 双页跨页显示模式（模式声明在本文件末尾）。
 *
 * 职责：一次跨页显示两页漫画，翻页步进 2 页，模拟实体书跨页阅读；支持左→右与右→左两种
 * 排列方式，适配不同阅读习惯（如日式漫画从右到左）。
 *
 * 能力：
 * - 设置：本模式的排列方式字段在本文件声明（设置页可见），运行态随设置值同步，对外提供订阅式读取
 * - 布局：spreadStart = 本屏渲染范围首端；左右页映射由本模式的排列方式 `double.layout` 决定——
 *   1|2（左 = 当前页、右 = 下一页）/ 2|1（左 = 下一页、右 = 当前页）；跨页只剩一页时另一侧
 *   以空白页占位（leftBlank / rightBlank）。两页贴中线对齐由 dock 的 flex 对齐实现——
 *   左 dock 靠右、右 dock 靠左
 * - dock 精确盒：布局职责在本模式——两侧 dock 各经 ResizeObserver + window resize 量自身
 *   可用盒，按 dock 内 fit_window 语义与图片自然尺寸算 scale，把 SmartImage 经 inline
 *   style 布置为「自然尺寸 × scale」的精确盒（缩放的是整个 SmartImage 盒子，浮点 px 不取整）。
 *   图片大小经 SmartImage 的 onLoad 加载完成事件携带更新（size 属性受控回传，未出图为 null）；
 *   自然尺寸随页配对存放，翻页 / 排列切换经 key 重挂载、新实例出图前旧尺寸失效；自然尺寸
 *   未知（未出图）或 dock 未量到时盒为 0（不显示画面）
 * - 页面事实：展示页 = 本跨页各页（本屏实际渲染的页，空白占位侧不入列）；本模式没有额外持有
 *   页，全部页对象与展示页同批；首屏 = 跨页首端为首页，
 *   末屏 = 跨页末端为末页
 * - 翻页计算：**nextPage / prevPage 由 goToPage 派生**——nextPage = `goToPage(本屏末端 + 1)`
 *   （跨页步进 2）；prevPage = `goToPage(max(0, 本屏首端 - 2))`（跨页步进 2；
 *   首端为奇数时（跳页造成）回退到 [首端-2, 首端-1] 的跨页，不落空）；`goToPage(target)`
 *   一律以目标页重建本屏——把跨页起点换到目标页（右页与末端由总页数推出），不做「目标页已在本
 *   跨页内即不动作」的短路。三者改的是同一个跨页起点，同步提交后按返回值交出本屏
 *   事实（页范围 = 本跨页首末端，首末屏 = 跨页首端是否首页 / 跨页末端是否末页）
 * - 新屏初始化：`initPage()`（「页面准备完毕」通知）对两侧发 `play()` 播放指令
 * - 图片加载保护：按页键追踪的已加载集合（loadedPages），onLoad / onError 均把该侧页码
 *   加入；两页就绪（空白页视为已加载）前容器隐藏，保证双页同时出现
 * - 图片：统一走 SmartImage（动图经其播放器播放），两侧实例按所在页号 key 重挂载
 *   （翻页换实例、按新页重新加载）；静止时不发播放指令（新屏初始化统一发）
 * - 本屏跨页：一个跨页起点（初值取自阅读器下发的起始页，只由翻页方法改；右页与末端由总页数
 *   推出）。一次改动经 `flushSync` 同步提交，故翻页方法返回时新屏已挂载
 * - 进入 / 离开：本模式的屏只有一个跨页起点，没有需要对齐或中断的内部状态
 *
 * 契约：
 * - 排列方式只有一份：运行态持有当前值，组件一律经 `useDoubleLayout()` 订阅读取
 * - 排列方式变化只重排两侧：运行态更新即触发组件重渲染（左 / 右页映射由排列方式派生，两侧
 *   实例按页号 key 重挂载到位），不触发跳转、不重取页
 * - 排列方式进设置页：设置值变化时本模块的更新回调被调用一次，回调只携带本次真正变化的字段，
 *   本模块据 `layout` 是否出现更新运行态，未出现即保持原值
 * - 初始运行态由声明后用句柄 `list()` 读一次填入（持久化恢复值或补齐的默认值）
 *
 * 边界：totalPages <= 0 返回 null；layout 值缺失时默认 1|2。
 */
import { forwardRef, useState, useRef, useLayoutEffect } from 'react';
import type { CSSProperties, RefObject } from 'react';
import { useCallback } from 'react';
import { flushSync } from 'react-dom';
import { create } from 'zustand';
import { api } from '@/api/client';
import { declareSettingsModule } from '@/stores/settings';
import { ZoomMode } from '@/stores/frontendSettings';
import { SmartImageView } from '@/components/SmartImage/SmartImageView';
import type { SmartImageHandle } from '@/components/SmartImage/SmartImage';
import { pageLabels } from '@/lib/pageLabels';
import { useStableHandle } from './stableHandle';
import type { ReaderDisplayMode, ReaderModeProps, ReaderModeHandle, ScreenIntent } from './types';
import styles from './DoubleMode.module.css';

/** 双页设置运行态。 */
interface DoubleSettingsState {
  /** 排列方式：`1|2`（左 = 当前页、右 = 下一页）/ `2|1`（左 = 下一页、右 = 当前页） */
  layout: string;
}

const useDoubleSettingsStore = create<DoubleSettingsState>(() => ({
  layout: '1|2',
}));

/** 双页设置句柄：排列方式存放在本模块的字段声明里。 */
const doubleSettings = declareSettingsModule({
  module: 'double',
  title: '双页',
  order: 21,
  fields: [
    {
      key: 'layout',
      label: '排列方式',
      type: 'select',
      default: '1|2',
      storage: 'local',
      visible: true,
      options: [
        { value: '1|2', label: '1 | 2（从左到右）' },
        { value: '2|1', label: '2 | 1（从右到左）' },
      ],
    },
  ],
  update(changes) {
    if (changes.layout === undefined) return;
    useDoubleSettingsStore.setState({ layout: changes.layout });
  },
});

// 运行态初值：初始化时读一次本模块设置值（持久化恢复值或补齐的默认值）
const initialValues = doubleSettings.list();
useDoubleSettingsStore.setState({ layout: initialValues.layout });

/** 排列方式（订阅式读取，值变化时触发重渲染）。 */
function useDoubleLayout(): string {
  return useDoubleSettingsStore((state) => state.layout);
}

/** 量元素可用盒：ResizeObserver + window resize 双通道（client 尺寸 >0 才采用），
 *  useLayoutEffect 同步首测，避免首帧先按盒 0 渲染再跳变。 */
function useElementSize(ref: RefObject<HTMLElement>): { width: number; height: number } {
  const [size, setSize] = useState({ width: 0, height: 0 });
  useLayoutEffect(() => {
    const el = ref.current;
    if (!el) return;
    const measure = () => {
      const { clientWidth, clientHeight } = el;
      setSize((prev) =>
        clientWidth > 0 && clientHeight > 0 && (prev.width !== clientWidth || prev.height !== clientHeight)
          ? { width: clientWidth, height: clientHeight }
          : prev,
      );
    };
    measure();
    const ro = new ResizeObserver(measure);
    ro.observe(el);
    window.addEventListener('resize', measure);
    return () => {
      ro.disconnect();
      window.removeEventListener('resize', measure);
    };
  }, [ref]);
  return size;
}

/** dock 内 fit_window 精确盒：scale = min(dock宽/自然宽, dock高/自然高)，SmartImage
 *  inline style = 自然尺寸 × scale（浮点 px 不取整）。自然尺寸未知（未出图）或 dock 未量到
 *  时盒为 0（不显示画面）。 */
function exactBoxStyle(box: { width: number; height: number }, natural: { width: number; height: number } | null): CSSProperties {
  if (!natural || natural.width <= 0 || natural.height <= 0 || box.width <= 0 || box.height <= 0) {
    return { width: 0, height: 0 };
  }
  const scale = Math.min(box.width / natural.width, box.height / natural.height);
  return { width: natural.width * scale, height: natural.height * scale };
}

export const DoubleMode = forwardRef<ReaderModeHandle, ReaderModeProps>(
  ({ volumeId, initialPage, totalPages }, ref) => {
    const layout = useDoubleLayout();

    // 本模式的屏 = **一个跨页起点**：右页由总页数推（不是第二个状态），跨页范围（首端 / 末端）
    // 也由它派生——所以换屏就是换这一个数
    const [spreadStart, setSpreadStart] = useState(initialPage);
    const hasRight = spreadStart + 1 < totalPages;
    // 本屏末端 = 跨页实际末端（末页单独成跨页时右页不存在，末端即起点）
    const spreadEnd = hasRight ? spreadStart + 1 : spreadStart;

    // 按页键追踪的已加载集合：onLoad / onError 把该侧页码加入；换页 / 排列切换后新页不在
    // 集合即不就绪（容器继续隐藏），直到两页各自到达
    const [loadedPages, setLoadedPages] = useState<ReadonlySet<number>>(() => new Set());

    // 两侧 dock 可用盒（精确盒的布局输入）：dock 为模式自渲染 div，直接挂 ref 测量
    const leftDockRef = useRef<HTMLDivElement>(null);
    const rightDockRef = useRef<HTMLDivElement>(null);
    const leftDockBox = useElementSize(leftDockRef);
    const rightDockBox = useElementSize(rightDockRef);

    // 两侧自然尺寸：图片大小经 SmartImage 的 onLoad 加载完成事件携带更新（size 属性受控回传；
    // 静态 = naturalWidth/Height，动图 = 首帧绘制完成时的 canvas 位图尺寸），随页配对存放。
    // 配对页 ≠ 当前页即视为未知（换页 / 排列切换重挂载后、新实例出图前不得沿用旧尺寸）
    const [leftNatural, setLeftNatural] = useState<{ page: number; size: { width: number; height: number } } | null>(null);
    const [rightNatural, setRightNatural] = useState<{ page: number; size: { width: number; height: number } } | null>(null);

    // 两页 SmartImage 控制句柄：新屏初始化时发 play 播放指令让动图自动播放
    const leftRef = useRef<SmartImageHandle>(null);
    const rightRef = useRef<SmartImageHandle>(null);

    const leftBlank = layout === '1|2' ? false : !hasRight;
    const rightBlank = layout === '1|2' ? !hasRight : false;

    const leftPage = layout === '1|2' ? spreadStart : (hasRight ? spreadStart + 1 : -1);
    const rightPage = layout === '1|2' ? (hasRight ? spreadStart + 1 : -1) : spreadStart;

    const leftSize = leftNatural && leftNatural.page === leftPage ? leftNatural.size : null;
    const rightSize = rightNatural && rightNatural.page === rightPage ? rightNatural.size : null;
    const leftStyle = exactBoxStyle(leftDockBox, leftSize);
    const rightStyle = exactBoxStyle(rightDockBox, rightSize);

    const ready = (leftBlank || loadedPages.has(leftPage)) && (rightBlank || loadedPages.has(rightPage));

    // 跳页：**一律以目标页重建本屏**——把跨页起点换到目标页（右页与末端随之由总页数推出来），
    // 不做「目标页已在本跨页内即不动作」的短路。「方向」对本模式无意义（位置式
    // 定位，不看前后）。这一次写入经 `flushSync` 同步提交，故方法返回时新屏已挂载、两侧图片
    // 对象已可读到。返回值携带本屏事实（页范围 = 本跨页首末端，末页单独成跨页时首末同页）
    const goToPage = useCallback((target: number): Promise<ScreenIntent> => {
      const clamped = Math.max(0, Math.min(target, totalPages - 1));
      flushSync(() => setSpreadStart(clamped));
      const end = clamped + 1 < totalPages ? clamped + 1 : clamped;
      return Promise.resolve({
        ok: true,
        pageRange: { start: clamped, end },
        isFirst: clamped <= 0,
        isEnd: end >= totalPages - 1,
      });
    }, [totalPages]);

    /** 本屏展示页（空白占位侧不入列）；全部页与展示页同批。 */
    const displayPages = useCallback(
      (): SmartImageHandle[] => {
        const entries: SmartImageHandle[] = [];
        if (!leftBlank && leftRef.current !== null) entries.push(leftRef.current);
        if (!rightBlank && rightRef.current !== null) entries.push(rightRef.current);
        return entries;
      },
      [leftBlank, rightBlank],
    );
    const allPages = useCallback(
      (): SmartImageHandle[] => displayPages(),
      [displayPages],
    );

    useStableHandle(ref, () => ({
      getDisplayPages: displayPages,
      getAllPages: allPages,
      // 本模式的屏只有一个跨页起点：进入 / 离开都没有内部状态要对齐或中断
      initDisplayMode: () => {},
      clearDisplayMode: () => {},
      // 上一页 / 下一页：由 goToPage 派生（跨页步进 2，目标页由 goToPage 按总页数钳位）。
      // prev 用 max(0, 首端 - 2)——跳页可能造成奇数首端（如 [1,2]），此时回退到 [0,1]
      prevPage: () => goToPage(Math.max(0, spreadStart - 2)),
      nextPage: () => goToPage(spreadEnd + 1),
      goToPage,
      // 「页面准备完毕」通知：等两侧图片就绪后各发一次 play() 播放指令（静态图为 no-op；
      // 加载失败不播）
      initPage: () => {
        const left = leftRef.current;
        if (left !== null) void left.waitLoaded().then(() => left.play(), () => {});
        const right = rightRef.current;
        if (right !== null) void right.waitLoaded().then(() => right.play(), () => {});
      },
      // 缩放下发：本模式只支持 fit_window（dock 内按 fit_window 贴合），收到下发不改变呈现
      setZoomMode: () => {},
    }));

    if (totalPages <= 0) return null;

    return (
      <div
        className={styles.container}
        style={{ visibility: ready ? 'visible' : 'hidden' }}
      >
        <div className={`${styles.dock} ${styles.dockLeft}`} ref={leftDockRef}>
          {leftBlank ? (
            <div className={styles.blank} />
          ) : (
            <SmartImageView
              key={leftPage}
              ref={leftRef}
              style={leftStyle}
              labels={pageLabels(volumeId, leftPage)}
              src={api.volumes.getPageUrl(volumeId, leftPage)}
              onLoad={(s) => {
                setLoadedPages((prev) => new Set(prev).add(leftPage));
                setLeftNatural({ page: leftPage, size: s });
              }}
              size={leftSize}
              onError={() => {
                setLoadedPages((prev) => new Set(prev).add(leftPage));
              }}
            />
          )}
        </div>
        <div className={`${styles.dock} ${styles.dockRight}`} ref={rightDockRef}>
          {rightBlank ? (
            <div className={styles.blank} />
          ) : (
            <SmartImageView
              key={rightPage}
              ref={rightRef}
              style={rightStyle}
              labels={pageLabels(volumeId, rightPage)}
              src={api.volumes.getPageUrl(volumeId, rightPage)}
              onLoad={(s) => {
                setLoadedPages((prev) => new Set(prev).add(rightPage));
                setRightNatural({ page: rightPage, size: s });
              }}
              size={rightSize}
              onError={() => {
                setLoadedPages((prev) => new Set(prev).add(rightPage));
              }}
            />
          )}
        </div>
      </div>
    );
  },
);

DoubleMode.displayName = 'DoubleMode';

/** 双页模式声明（由 ./index.ts 登记到阅读器服务层）。 */
export const doubleMode: ReaderDisplayMode = {
  id: 'double', label: '双页',
  component: DoubleMode,
  supportedZoomModes: [ZoomMode.FitWindow],
  defaultZoomMode: ZoomMode.FitWindow,
};
