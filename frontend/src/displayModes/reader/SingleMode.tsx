/**
 * Copyright 2026 Arayuz
 * SPDX-License-Identifier: AGPL-3.0-only
 */

/**
 * 单页显示模式（模式声明在本文件末尾）。
 *
 * 职责：一次只显示一页漫画，翻页键步进 1 页，适配标准纵向阅读习惯。
 *
 * 能力：
 * - 页面事实：展示页 = 当前页（1 条图片对象）；本模式没有额外持有页，全部页对象与展示页
 *   同批；首屏 / 末屏 = 当前页是否为首页 / 末页
 * - 翻页计算：本模式恒一页（当前页即 `p`）；**nextPage / prevPage 由 goToPage 派生**——
 *   `nextPage()` = `goToPage(p + 1)`；`prevPage()` = `goToPage(p - 1)`；
 *   `goToPage(target)` 一律以目标页重建本屏（目标页按总页数钳位，不做「目标页就是当前页就
 *   不动作」的短路）。三者改的是同一个页号，同步提交后按返回值交出本屏事实
 *   （页范围 = [当前页, 当前页]，首末屏 = 当前页是否首页 / 末页）
 * - 新屏初始化：`initPage()`（「页面准备完毕」通知）对当前页发 `play()` 播放指令
 * - 缩放：布局职责在本模式——经 ResizeObserver + window resize 量舞台可用盒，按缩放副本
 *   与图片自然尺寸算 scale，把 SmartImage 经
 *   inline style 布置为「自然尺寸 × scale」的精确盒（缩放的是整个 SmartImage 盒子而非内部
 *   图片元素，浮点 px 不取整）。副本由阅读器经 `setZoomMode` 下发更新（进入时下发一次、
 *   其后缩放值变化时各下发一次，本模式不订阅缩放值；未收到下发前按 fit_window 持有）。
 *   四种语义：fit_window = min(可用宽/自然宽, 可用高/自然高)；
 *   fit_width = 可用宽/自然宽；fit_height = 可用高/自然高；original = 1（自然尺寸 1:1，
 *   超出可用盒部分裁切）。图片大小经 SmartImage 的 onLoad 加载完成事件携带更新（size 属性
 *   受控回传，未出图为 null）；翻页经 key 重挂载，新实例出图前旧页尺寸失效；自然尺寸未知
 *   （未出图）或可用盒未量到时盒为 0（不显示画面）
 * - 图片加载：统一走 SmartImageView（动图/静态差异化渲染，契约见其注释）
 * - 动图：`initPage()` 经 ref 发 play() 播放指令——未就绪时仅置播放状态、加载完成后由
 *   SmartImage 自动兑现（首次 = 从首帧开始；静态图指令作废）；本模式不向上报完成信号
 * - 本屏页：一个页号（初值取自阅读器下发的起始页，只由翻页方法改；一次改动经 `flushSync`
 *   同步提交，故翻页方法返回时新屏已挂载、本屏图片对象已可读到）
 * - 进入 / 离开：本模式的屏只有一个页号，没有需要对齐或中断的内部状态
 *
 * 边界：totalPages <= 0 时直接返回 null，不渲染内容。
 */
import { forwardRef, useCallback, useRef, useLayoutEffect, useState } from 'react';
import type { CSSProperties } from 'react';
import { flushSync } from 'react-dom';
import { api } from '@/api/client';
import { ZoomMode } from '@/stores/frontendSettings';
import { SmartImageView } from '@/components/SmartImage/SmartImageView';
import type { SmartImageHandle } from '@/components/SmartImage/SmartImage';
import { pageLabels } from '@/lib/pageLabels';
import { useStableHandle } from './stableHandle';
import type { ReaderDisplayMode, ReaderModeProps, ReaderModeHandle, ScreenIntent } from './types';

/** 由 zoom 策略 / 可用盒 / 自然尺寸算精确盒 scale。
 *  fit_window = min(可用宽/自然宽, 可用高/自然高)；fit_width = 可用宽/自然宽；
 *  fit_height = 可用高/自然高；original = 1（自然尺寸 1:1）。
 *  自然尺寸或可用盒任一非正（未出图 / 未量到）时返回 0——盒为 0，不显示画面。 */
function computeScale(
  zoomMode: ZoomMode,
  box: { width: number; height: number },
  natural: { width: number; height: number },
): number {
  if (box.width <= 0 || box.height <= 0 || natural.width <= 0 || natural.height <= 0) return 0;
  if (zoomMode === 'fit_width') return box.width / natural.width;
  if (zoomMode === 'fit_height') return box.height / natural.height;
  if (zoomMode === 'original') return 1;
  return Math.min(box.width / natural.width, box.height / natural.height);
}

export const SingleMode = forwardRef<ReaderModeHandle, ReaderModeProps>(
  ({ volumeId, initialPage, totalPages }, ref) => {
    // 缩放副本：由阅读器经 `setZoomMode` 下发更新，本模式不订阅读取器的缩放值；未收到下发前
    // 按 fit_window 持有
    const [zoomMode, setZoomModeLocal] = useState<ZoomMode>(ZoomMode.FitWindow);

    // SmartImage 控制句柄：新屏初始化时发 play 播放指令让动图自动播放（未就绪时由
    // SmartImage 置播放状态、加载完成后自动兑现；静态图指令作废）
    const imageRef = useRef<SmartImageHandle>(null);

    // 本模式的屏 = **一个页号**：翻页就是换这个页号（本模式没有跨页、没有窗口、没有多页布局）。
    // 页号是唯一状态，其余页事实（首屏 / 末屏 / 展示页 / 全部页）都由它按总页数算出
    const [page, setPage] = useState(initialPage);

    // 舞台可用盒：舞台 wrapper 占满父容器（ReaderView 的 pageContainer），其 client 尺寸
    // 即可用盒。ResizeObserver + window resize 双通道测量（> 0 才采用）；useLayoutEffect
    // 同步首测，避免首帧先按盒 0 渲染再跳变
    const stageRef = useRef<HTMLDivElement>(null);
    const [stageBox, setStageBox] = useState({ width: 0, height: 0 });
    useLayoutEffect(() => {
      const el = stageRef.current;
      if (!el) return;
      const measure = () => {
        const { clientWidth, clientHeight } = el;
        setStageBox((prev) =>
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
    }, []);

    // 当前页自然尺寸：图片大小经 SmartImage 的 onLoad 加载完成事件携带更新（size 属性受控
    // 回传；静态 = naturalWidth/Height，动图 = 首帧绘制完成时的 canvas 位图尺寸），随页配对
    // 存放。翻页经 key={page} 重挂载，新实例出图前旧页尺寸不得沿用（配对页 ≠ 当前页即视为未知）
    const [natural, setNatural] = useState<{ page: number; size: { width: number; height: number } } | null>(null);
    const naturalSize = natural && natural.page === page ? natural.size : null;

    const handleSizeChange = useCallback((s: { width: number; height: number }) => {
      setNatural({ page, size: s });
    }, [page]);

    // 精确盒 = 自然尺寸 × scale；scale 为 0（未出图 / 可用盒未量到）时盒为 0，不显示画面。
    // 缩放副本变化 / 可用盒变化 / 自然尺寸到达均只重算本派生值，无额外 effect
    const scale = computeScale(zoomMode, stageBox, naturalSize ?? { width: 0, height: 0 });
    const imageStyle: CSSProperties = {
      width: (naturalSize?.width ?? 0) * scale,
      height: (naturalSize?.height ?? 0) * scale,
    };

    // 跳页：**一律以目标页重建本屏**——无条件换到目标页（不做「目标页就是当前页即不动作」
    // 的短路）。这一次写入经 `flushSync` 同步提交，故方法返回时新屏已挂载、本屏图片对象已可读
    // 到——不需要任何等待兑现。返回值携带本屏事实（页范围 = [目标页, 目标页]、首末屏按
    // 当前页判定）
    const goToPage = useCallback((target: number): Promise<ScreenIntent> => {
      const clamped = Math.max(0, Math.min(target, totalPages - 1));
      flushSync(() => setPage(clamped));
      return Promise.resolve({
        ok: true,
        pageRange: { start: clamped, end: clamped },
        isFirst: clamped <= 0,
        isEnd: clamped >= totalPages - 1,
      });
    }, [totalPages]);

    // 本屏图片对象：当前页 1 个（展示页与全部页同批——本模式没有额外持有的页）
    const displayPages = useCallback(
      (): SmartImageHandle[] => {
        const image = imageRef.current;
        return image === null ? [] : [image];
      },
      [],
    );
    const allPages = useCallback((): SmartImageHandle[] => {
      const image = imageRef.current;
      return image === null ? [] : [image];
    }, []);

    useStableHandle(ref, () => ({
      getDisplayPages: displayPages,
      getAllPages: allPages,
      // 本模式的屏只有一个页号：进入 / 离开都没有内部状态要对齐或中断
      initDisplayMode: () => {},
      clearDisplayMode: () => {},
      // 上一页 / 下一页：由 goToPage 派生（目标页由 goToPage 按总页数钳位）
      prevPage: () => goToPage(page - 1),
      nextPage: () => goToPage(page + 1),
      goToPage,
      // 「页面准备完毕」通知：等当前页图片就绪后发 play() 播放指令（静态图为 no-op；加载失败不播）
      initPage: () => {
        const image = imageRef.current;
        if (image === null) return;
        void image.waitLoaded().then(() => image.play(), () => {}); // 加载失败不播
      },
      // 缩放下发：以本次入参更新自身缩放副本并重算呈现（不触发跳转）
      setZoomMode: setZoomModeLocal,
    }));

    if (totalPages <= 0) return null;

    return (
      <div
        ref={stageRef}
        style={{
          width: '100%',
          height: '100%',
          display: 'flex',
          alignItems: 'center',
          justifyContent: 'center',
          overflow: 'hidden',
        }}
      >
        <SmartImageView
          key={page}
          ref={imageRef}
          style={imageStyle}
          labels={pageLabels(volumeId, page)}
          src={api.volumes.getPageUrl(volumeId, page)}
          onLoad={handleSizeChange}
          size={naturalSize}
        />
      </div>
    );
  },
);

SingleMode.displayName = 'SingleMode';

/** 单页模式声明（由 ./index.ts 登记到阅读器服务层）。 */
export const singleMode: ReaderDisplayMode = {
  id: 'single', label: '单页',
  component: SingleMode,
  supportedZoomModes: [ZoomMode.FitWindow, ZoomMode.FitWidth, ZoomMode.FitHeight, ZoomMode.Original],
  defaultZoomMode: ZoomMode.FitWindow,
};
