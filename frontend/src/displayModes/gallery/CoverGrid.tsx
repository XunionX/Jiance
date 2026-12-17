/**
 * Copyright 2026 Arayuz
 * SPDX-License-Identifier: AGPL-3.0-only
 */

/**
 * 封面网格画廊显示模式（模式声明在本文件末尾）。
 *
 * 职责：以网格形式展示漫画卷封面，网格容量（一屏可显示的卷数）与列数 / 行数 / 封面尺寸
 * 由本组件私有推导。
 *
 * 能力：
 * - 封面网格渲染：列数与卡片尺寸直接采用本组件内部容量求解产出的布局元数据；满页
 *   （卷数 = 容量）按容量行列渲染，不足时沿用同一列数与卡片尺寸、剩余格子留空；
 *   布局未就绪时用 FALLBACK_LAYOUT 防 UI 崩溃
 * - 网格容量与每页条数自管（封面网格模式私有能力，非画廊模式层通用机制）：按容器
 *   尺寸与实时 DPR 推导每页条数与列数 / 行数 / 封面尺寸（面积占比评分；每页条数
 *   仅受容器尺寸与 DPR 影响，与卷列表数据量无关，无下限、仅受 200 上限约束）；
 *   容器 / DPR 变化经 ResizeObserver 与 matchMedia 监听、防抖后重算
 * - 卷列表自持：当前页要绘制的卷列表写入本模式模块级状态，组件订阅后渲染
 * - 容量上报：容量测出 / 变化后写入模块级状态并触发画廊重载
 * - 缩略图（懒加载）
 * - 阅读进度显示
 * - 悬停预览
 * - 失败卷拦截
 *
 * 契约：
 * - 每页条数只经 `getPageSize()` 对外提供，不写入画廊状态；尚未测出容量时返回 0
 * - 卷视图（后端卷信息 + 阅读进度 + 是否读完 + 缩略图地址闭包）只经 `drawPage()` 接收，
 *   不从组件 props 取；网格渲染、进度显示与卡片缩略图取自卷视图，本模式不直接读进度
 *   存储、不自行拼接缩略图地址；悬浮窗是详情视图，其展示内容经单卷详情请求获取
 * - 布局未就绪（容器不可测 / 求解失败）期间不发任何重载请求——不存在默认条数请求兜底，
 *   等待下一次测量事件
 * - 失败卷（failed）不请求缩略图，阻止进入阅读器并显示不可用提示
 */
import { useCallback, useEffect, useRef, useState, type RefObject } from 'react';
import { create } from 'zustand';
import type { GalleryDisplayMode, GalleryModeProps } from '@/displayModes/gallery/types';
import { api, TRANSPARENT_IMG } from '@/api/client';
import {
  useGallery,
  useGallerySettings,
  type GalleryVolume,
} from '@/components/Gallery/service';
import { CardPreview } from './CardPreview';
import type { LabelItem, VolumeInfo } from '@/api/types';
import styles from './CoverGrid.module.css';

// 网格单元间距与内边距（CSS 像素）
const GAP = 8;
const GRID_PADDING = 4;
// card padding(2+2) + border(2+2)
const H_CARD_EXTRA = 8;
// card padding(2+2) + border(2+2) + caption margin-top(4) + caption line-height(14*1.5)
const V_CARD_EXTRA = 33;
// 封面宽高物理（设备）像素上下限。浏览器缩放与系统 DPI 缩放都会改变 CSS 像素的物理
// 含义，布局时按实时 devicePixelRatio 把物理像素换算为 CSS 像素约束区间（96/DPR ~
// 288/DPR），保证任意缩放 / DPI 下卡片视觉大小恒定（3:4 比例，高度随宽度）。
const MIN_COVER_W_PHYS = 96;
const MAX_COVER_W_PHYS = 288;
const MIN_COVER_H_PHYS = Math.floor(MIN_COVER_W_PHYS * 4 / 3);
// 每页条数上限（与后端 per_page 允许上限一致）；无下限
const PAGE_SIZE_MAX = 200;
// 容器尺寸 / DPR 变化到每页条数重算的防抖间隔（毫秒）
const LAYOUT_DEBOUNCE_MS = 200;
// 悬停预览缩略图地址闭包的空实现：预览开关只判悬停卷，缩略图闭包仅是数据；
// 悬停卷始终与闭包同时写入，此处仅供类型收窄兜底（不可渲染到页面）
const NO_THUMBNAIL = () => TRANSPARENT_IMG;

/** 封面网格布局元数据：网格容量与对应列数 / 行数 / 封面尺寸（CSS 像素）。
 *  容量 = cols × rows，超出 PAGE_SIZE_MAX 时按 PAGE_SIZE_MAX 计数（巨屏下超过后端
 *  每页上限时，页面按不足一屏的卷数渲染，列数与封面尺寸保持评分最优值）。 */
interface GalleryLayout {
  cols: number;
  rows: number;
  coverW: number;
  coverH: number;
  capacity: number;
}

/** 布局未就绪（容器不可测 / 求解失败）时的渲染兜底布局：5 列 × 10 行，防止 UI
 *  崩溃。仅用于渲染层面（列数 / 卡片尺寸），capacity 字段为同构占位值——兜底
 *  布局不写入模块状态，容量只在 layout 非 null 时写入。 */
const FALLBACK_LAYOUT: GalleryLayout = {
  cols: 5, rows: 10, coverW: 120, coverH: 160, capacity: 50,
};

/** 求指定列数下容器可容纳的行数与封面尺寸（固定点迭代）：从 1 行起算，按
 *  「行数定行单元高度 → 行单元高度定封面尺寸 → 卡片高度定可容纳行数」迭代直至
 *  收敛。行数随迭代单调不减（封面高度随行数增加而压缩），收敛后行数 × 卡片单元
 *  高度必然不超过容器高度。候选不可行返回 null。 */
function solveCapacityCols(
  w: number, h: number, cols: number,
  minCoverW: number, minCoverH: number, maxCoverW: number,
): { rows: number; coverW: number; coverH: number } | null {
  const cellW = Math.floor((w - (cols - 1) * GAP - 2 * GRID_PADDING) / cols);
  if (cellW <= 0) return null;
  const cellCoverMax = cellW - H_CARD_EXTRA;
  if (cellCoverMax < minCoverW) return null;

  let rows = 1;
  for (let i = 0; i < 32; i++) {
    const cellH = Math.floor((h - (rows - 1) * GAP - 2 * GRID_PADDING) / rows);
    if (cellH <= 0) return null;
    const maxCoverH = cellH - V_CARD_EXTRA;
    if (maxCoverH < minCoverH) return null;

    const coverW = Math.min(maxCoverW, cellCoverMax, Math.floor(maxCoverH * 3 / 4));
    if (coverW < minCoverW) return null;
    const coverH = Math.min(Math.floor(coverW * 4 / 3), maxCoverH);
    if (coverH < minCoverH) return null;

    const cardH = coverH + V_CARD_EXTRA;
    const rowsNext = Math.max(1, Math.floor((h - 2 * GRID_PADDING + GAP) / (cardH + GAP)));
    if (rowsNext === rows) {
      return { rows, coverW, coverH };
    }
    rows = rowsNext;
  }
  return null; // 迭代必收敛，此处为理论兜底
}

/** 推导容器的网格容量与布局（与当前页卷数无关）：对候选列数逐一求可容纳行数与
 *  封面尺寸，按面积占比取最优候选。占比 = （列数 × 行数 × 封面宽 × 封面高）÷ 容器
 *  面积——分母对所有候选相同，直接以分子（整数乘积）比较；占比相同取封面更宽者
 *  （仍相同保持先出现的候选，即列数更小者）。全候选不可行返回 null。 */
function solveCapacityLayout(
  w: number, h: number, maxColsByWidth: number,
  minCoverW: number, minCoverH: number, maxCoverW: number,
): { cols: number; rows: number; coverW: number; coverH: number } | null {
  let best: { cols: number; rows: number; coverW: number; coverH: number; area: number } | null = null;
  for (let cols = 1; cols <= maxColsByWidth; cols++) {
    const r = solveCapacityCols(w, h, cols, minCoverW, minCoverH, maxCoverW);
    if (!r) continue;
    const area = cols * r.rows * r.coverW * r.coverH;
    const wins = !best
      || area > best.area
      || (area === best.area && r.coverW > best.coverW);
    if (wins) best = { cols, rows: r.rows, coverW: r.coverW, coverH: r.coverH, area };
  }
  if (!best) return null;
  return { cols: best.cols, rows: best.rows, coverW: best.coverW, coverH: best.coverH };
}

/** 按容器尺寸与实时 DPR 推导每页条数与网格布局：物理像素上下限换算为 CSS 像素约束
 *  区间后求解网格容量，仅应用上限（200）。容器尺寸无效或全部候选不可行返回 null。 */
function calcCapacityLayout(w: number, h: number, dpr: number): GalleryLayout | null {
  if (w <= 0 || h <= 0) return null;

  const minCoverW = MIN_COVER_W_PHYS / dpr;
  const minCoverH = MIN_COVER_H_PHYS / dpr;
  const maxCoverW = MAX_COVER_W_PHYS / dpr;

  // 列数候选上界：容器宽度按最小单元宽（最小封面宽 + 卡片水平额外 + 单元间距）可容纳的列数
  const maxColsByWidth = Math.max(1, Math.min(30,
    Math.floor((w - 2 * GRID_PADDING + GAP) / (minCoverW + H_CARD_EXTRA + GAP))));

  const best = solveCapacityLayout(w, h, maxColsByWidth, minCoverW, minCoverH, maxCoverW);
  if (!best) return null;
  return {
    cols: best.cols,
    rows: best.rows,
    coverW: best.coverW,
    coverH: best.coverH,
    capacity: Math.min(PAGE_SIZE_MAX, best.cols * best.rows),
  };
}

/** 测量封面网格内容容器尺寸并推导每页条数与网格布局。
 *
 * 契约：
 * - 返回 layout：容器尺寸有效且容量求解成功前为 null，期间保持等待、不发起任何
 *   请求，不存在默认条数兜底；测量完成 / 防抖重算后为布局元数据
 * - 容器尺寸经 ResizeObserver、DPR 经 matchMedia resolution 监听，变化防抖后重算；
 *   容器尺寸无效时保持当前值等待后续测量事件；求解失败时置 null，待容器恢复可测后
 *   经测量事件重新就绪
 */
function useGalleryCapacity(elRef: RefObject<HTMLElement | null>): { layout: GalleryLayout | null } {
  const [layout, setLayout] = useState<GalleryLayout | null>(null);
  // 实时 DPR（浏览器缩放 / 系统 DPI 缩放后变化）；重算时按最新 window.devicePixelRatio
  const [dpr, setDpr] = useState(() => window.devicePixelRatio || 1);
  const timerRef = useRef<ReturnType<typeof setTimeout>>();

  const recompute = useCallback(() => {
    const el = elRef.current;
    if (!el) return;
    clearTimeout(timerRef.current);
    timerRef.current = setTimeout(() => {
      const rect = el.getBoundingClientRect();
      if (rect.width <= 0 || rect.height <= 0) return; // 未布局，等待后续尺寸事件
      setLayout(calcCapacityLayout(rect.width, rect.height, window.devicePixelRatio || 1));
    }, LAYOUT_DEBOUNCE_MS);
  }, [elRef]);

  // 容器尺寸变化（ResizeObserver）→ 防抖重算；观察时立即回调一次覆盖初始测量
  useEffect(() => {
    const el = elRef.current;
    if (!el) return;
    const ro = new ResizeObserver(() => recompute());
    ro.observe(el);
    recompute();
    return () => {
      ro.disconnect();
      clearTimeout(timerRef.current);
    };
  }, [elRef, recompute]);

  // DPR 变化监听：matchMedia 以当前 DPR 注册 resolution 查询，变化后重算并随新值
  // 以新查询重新注册（覆盖浏览器缩放、窗口跨 DPI 显示器、系统缩放变更）
  useEffect(() => {
    const mql = window.matchMedia(`(resolution: ${dpr}dppx)`);
    const onChange = () => {
      setDpr(window.devicePixelRatio || 1);
      recompute();
    };
    mql.addEventListener('change', onChange);
    return () => mql.removeEventListener('change', onChange);
  }, [dpr, recompute]);

  return { layout };
}

/** 封面网格模块状态：本模式自己的数据面（画廊不存卷列表，模式之间互不共享）。
 *  `volumes` 为当前页要绘制的卷视图（画廊经 `drawPage()` 交付，含阅读进度与缩略图闭包）；
 *  `capacity` 为本网格一屏可容纳的卷数（0 = 尚未测出容量）。 */
const useCoverGridState = create<{ volumes: GalleryVolume[]; capacity: number }>(() => ({
  volumes: [],
  capacity: 0,
}));

export function CoverGrid({ selectedVolumeId, onSelectVolume, onOpenVolume }: GalleryModeProps) {
  const volumes = useCoverGridState((s) => s.volumes);

  // 每页条数自管（封面网格模式私有职责，见本文件头部注释）：测量内容容器（外层
  // 包裹元素，高度恒定为内容区 100%，不随卷数变化）推导网格容量（每页条数）。
  // 布局就绪后：
  // - 首次就绪（挂载后首次测量成功，含从阅读器返回 / 显示模式切回）：写入容量并触发
  //   一次画廊重载——画廊按容量取当前视图（存在选中卷时取其所在页）
  // - 此后容量变化（窗口 / DPR 缩放）：同样写入并重载；容量不变但布局元数据变化时
  //   （如同容量下卡片尺寸微调）不重载，渲染直接采用新元数据
  // - 布局未就绪（容器不可测 / 求解失败）期间不发任何请求；容量只受容器尺寸与
  //   DPR 影响，重载后不回头，本 effect 不会循环触发
  const containerRef = useRef<HTMLDivElement>(null);
  const { layout } = useGalleryCapacity(containerRef);
  const lastCapacityRef = useRef<number | null>(null);

  useEffect(() => {
    if (layout === null) return;
    const cap = layout.capacity;
    if (lastCapacityRef.current === cap) return;
    lastCapacityRef.current = cap;
    useCoverGridState.setState({ capacity: cap });
    useGallery.getState().refreshGallery();
  }, [layout]);

  const [previewVolId, setPreviewVolId] = useState<number | null>(null);
  const [previewThumbnail, setPreviewThumbnail] = useState<((num: number) => string) | null>(null);
  const [previewLabels, setPreviewLabels] = useState<LabelItem[]>([]);
  const [previewPageCount, setPreviewPageCount] = useState(0);
  const [previewFailed, setPreviewFailed] = useState(false);
  const [previewMousePos, setPreviewMousePos] = useState<{ x: number; y: number } | null>(null);

  // 失败卷（failed=true）打开拦截提示
  const [tipVisible, setTipVisible] = useState(false);
  const tipTimerRef = useRef<ReturnType<typeof setTimeout>>();

  const openTimerRef = useRef<ReturnType<typeof setTimeout>>();
  const closeTimerRef = useRef<ReturnType<typeof setTimeout>>();
  // 悬浮详情请求：发起新请求前 / 停止预览时中止在途请求，避免旧响应覆盖当前预览
  const fetchAcRef = useRef<AbortController | null>(null);
  const popupRef = useRef<HTMLDivElement>(null);
  const hoverRef = useRef<{ volId: number | null; overPopup: boolean }>({ volId: null, overPopup: false });
  const lastMousePosRef = useRef({ x: 0, y: 0 });
  const previewVolIdRef = useRef(previewVolId);

  useEffect(() => {
    previewVolIdRef.current = previewVolId;
  }, [previewVolId]);

  const { hoverDelay, hoverPreviewCount } = useGallerySettings();

  const clearPreview = useCallback(() => {
    fetchAcRef.current?.abort();
    fetchAcRef.current = null;
    setPreviewVolId(null);
    setPreviewThumbnail(null);
    setPreviewLabels([]);
    setPreviewPageCount(0);
    setPreviewFailed(false);
    setPreviewMousePos(null);
  }, []);

  // 打开卷：失败卷（failed=true）阻止进入阅读器并显示轻提示
  const handleOpenVolume = useCallback((vol: VolumeInfo) => {
    if (vol.failed) {
      setTipVisible(true);
      if (tipTimerRef.current) clearTimeout(tipTimerRef.current);
      tipTimerRef.current = setTimeout(() => setTipVisible(false), 2000);
      return;
    }
    onOpenVolume(vol);
  }, [onOpenVolume]);

  useEffect(() => {
    return () => {
      clearTimeout(openTimerRef.current);
      clearTimeout(closeTimerRef.current);
      if (tipTimerRef.current) clearTimeout(tipTimerRef.current);
      fetchAcRef.current?.abort();
    };
  }, []);

  useEffect(() => {
    const handleMouseMove = (e: MouseEvent) => {
      const target = e.target as HTMLElement;
      const cardEl = target.closest('[data-testid="volume-card"]') as HTMLElement | null;
      const volId = cardEl ? Number(cardEl.dataset.volId) : null;
      const overPopup = popupRef.current?.contains(target) ?? false;

      lastMousePosRef.current = { x: e.clientX, y: e.clientY };
      hoverRef.current = { volId, overPopup };

      const currentPreview = previewVolIdRef.current;

      if (volId !== null || overPopup) {
        clearTimeout(closeTimerRef.current);

        if (volId !== null && volId !== currentPreview) {
          if (currentPreview !== null) {
            clearPreview();
          }
          clearTimeout(openTimerRef.current);
          openTimerRef.current = setTimeout(() => {
            if (hoverRef.current.volId !== volId || hoverRef.current.overPopup) return;
            if (previewVolIdRef.current === volId) return;

            // 悬浮窗是详情视图：标签 / 页数 / 失败标记 / 缩略图地址均由单卷详情的返回生成，
            // 不消费列表概览数据；请求被中止或失败时不弹预览
            fetchAcRef.current?.abort();
            const ac = new AbortController();
            fetchAcRef.current = ac;

            api.volumes.get(volId, ac.signal)
              .then((info) => {
                setPreviewMousePos(lastMousePosRef.current);
                setPreviewLabels(info.labels);
                setPreviewPageCount(info.page_count);
                setPreviewFailed(info.failed);
                setPreviewThumbnail(() => (num: number) => api.volumes.getThumbnailUrl(info.id, num));
                setPreviewVolId(volId);
              })
              .catch((err: unknown) => {
                if (err instanceof DOMException && err.name === 'AbortError') return;
              });
          }, hoverDelay);
        }
      } else {
        clearTimeout(openTimerRef.current);
        closeTimerRef.current = setTimeout(() => {
          clearPreview();
        }, 50);
      }
    };

    document.addEventListener('mousemove', handleMouseMove);
    return () => document.removeEventListener('mousemove', handleMouseMove);
  }, [hoverDelay, clearPreview]);

  const handleLabelClick = useCallback((labelId: number) => {
    const st = useGallery.getState();
    if (!st.filterLabels.includes(labelId)) {
      st.setFilterLabels([...st.filterLabels, labelId]);
    }
    clearPreview();
  }, [clearPreview]);

  // 布局元数据与容量同源（来自本组件容量求解）：满页按容量行列渲染，不足容量的
  // 末页沿用同一列数与卡片尺寸、剩余格子留空；布局未就绪时用 FALLBACK_LAYOUT
  // 兜底渲染（仅防 UI 崩溃，不写入容量——容量只在 layout 非 null 时由上述测量
  // effect 写入）。
  const meta = layout ?? FALLBACK_LAYOUT;
  const { coverW: coverWidth, coverH: coverHeight, cols } = meta;

  return (
    <div className={styles.container} ref={containerRef}>
      <div
        className={styles.grid}
        data-testid="gallery-grid"
        style={{
          '--cover-width': `${coverWidth}px`,
          '--cover-height': `${coverHeight}px`,
          '--grid-cols': String(cols),
        } as React.CSSProperties}
      >
      {volumes.map((vol) => {
        const progress = vol.progress;
        const pct = progress ? (progress.lastPage / progress.totalPages) * 100 : 0;
        const finished = vol.finished;
        return (
          <div
            key={vol.id}
            data-testid="volume-card"
            data-vol-id={vol.id}
            data-selected={vol.id === selectedVolumeId ? 'true' : 'false'}
            data-finished={finished ? 'true' : 'false'}
            className={`${styles.card} ${vol.id === selectedVolumeId ? styles.selected : ''}`}
            onClick={() => onSelectVolume(vol.id)}
            onDoubleClick={() => handleOpenVolume(vol)}
            // 控件级行为（不经统一事件系统）：卡片是可聚焦按钮式控件（role="button"），
            // Enter 激活等同原生按钮的回车确认，属控件自身交互而非全局快捷键。
            onKeyDown={(e) => {
              if (e.key === 'Enter') handleOpenVolume(vol);
            }}
            role="button"
            tabIndex={0}
          >
            <div className={styles.cover}>
              <img
                className={styles.coverImage}
                src={vol.failed ? TRANSPARENT_IMG : vol.thumbnail(0)}
                alt={vol.display_title}
                loading="lazy"
                onError={(e) => {
                  (e.target as HTMLImageElement).src = '';
                }}
              />
              {vol.failed && (
                <div className={styles.failedBadge} data-testid="volume-failed-badge">
                  不可用
                </div>
              )}
              {finished && (
                <div className={styles.finishedMark} data-testid="volume-finished-badge" />
              )}
              {progress && (
                <div className={styles.progressBar} data-testid="progress-bar">
                  <div
                    className={styles.progressFill}
                    data-testid="progress-fill"
                    style={{ width: `${pct}%` }}
                  />
                </div>
              )}
            </div>
            <div className={styles.caption} title={vol.display_title}>{vol.display_title}</div>
          </div>
        );
      })}

      {previewVolId !== null && previewMousePos && (
        <CardPreview
          ref={popupRef}
          thumbnail={previewThumbnail ?? NO_THUMBNAIL}
          mousePos={previewMousePos}
          labels={previewLabels}
          pageCount={previewPageCount}
          failed={previewFailed}
          previewCount={hoverPreviewCount}
          onLabelClick={handleLabelClick}
        />
      )}

      {tipVisible && (
        <div className={styles.unavailableTip} data-testid="volume-unavailable-tip">
          该卷不可用
        </div>
      )}
      </div>
    </div>
  );
}

/** 封面网格模式声明（由 ./index.ts 登记到画廊服务层）。 */
export const coverOnlyMode: GalleryDisplayMode = {
  id: 'cover_only', label: '封面网格',
  component: CoverGrid,
  getPageSize: () => useCoverGridState.getState().capacity,
  drawPage: (volumes) => useCoverGridState.setState({ volumes }),
};
