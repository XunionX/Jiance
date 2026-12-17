/**
 * Copyright 2026 Arayuz
 * SPDX-License-Identifier: AGPL-3.0-only
 */

/**
 * 阅读器模块的会话状态、设置声明与显示模式注册表。
 *
 * 能力：
 * - 阅读器设置字段声明：显示模式、缩放模式、导航浮窗侧边、导航浮窗触发边缘距离
 * - 单一运行态 `useReader`：四项设置运行态与阅读会话状态（当前卷 id 与完整卷信息、加载态、
 *   展示页范围与首末屏、上一卷 / 下一卷邻居 id）同处一份状态，按字段订阅读取
 * - 显示模式与缩放模式的写入口 `setDisplayMode()` / `setZoomMode()`
 * - 显示模式注册表：一份按登记顺序排列的模式声明列表（唯一一份来源），提供登记、按 id 查询、
 *   按当前值查询、按顺序枚举
 * - 绑定句柄 `readerSettings`：按字段键读取、写入本模块设置值
 * - 换屏会话记录与关闭：`updateProgress()` / `close()`
 * - 跨卷邻居查询：`ensurePrevVolume()` / `ensureNextVolume()`
 *
 * 契约：
 * - 运行态是四项设置对外的唯一读取来源：缩放模式取 `ZoomMode`、导航浮窗侧边取
 *   `NavigatorSide`、触发边缘距离为像素数值、显示模式为模式标识字符串
 * - 显示模式没有内置默认值：默认取注册列表第一个模式的标识，注册列表为空即空字符串；
 *   首个模式登记时若显示模式当前值为空，把该模式设为当前值（运行态与持久化一并写入）
 * - `display_mode` 字段不声明选项：需要选项的一方经 `listDisplayModes()` 自行映射
 * - 初始运行态由本模块初始化时用句柄 `list()` 读一次填入
 * - 显示模式与缩放模式（不进设置页）由本模块写入口驱动：先改运行态，再经句柄
 *   `readerSettings.set(key, value)` 落持久化；经句柄写入不触发更新回调
 * - `setDisplayMode()` 写完新模式后校正缩放：当前缩放不在新模式的 `supportedZoomModes`
 *   内时改为其 `defaultZoomMode`（未声明则 `FitWindow`），同样经 `setZoomMode()` 生效
 * - `setZoomMode()` 先按当前显示模式的 `supportedZoomModes` 校验：不在支持范围内的值按该
 *   模式的 `defaultZoomMode`（未声明则 `FitWindow`）落地；模式未声明支持列表时不过滤；
 *   校验后的值一次写入运行态与持久化
 * - 导航浮窗侧边与触发边缘距离（`visible: true`，进设置页）不设写入口：值变化时本模块
 *   更新回调被调用一次，回调只携带这两项中本次真正变化的字段，本模块按出现的字段更新运行态、
 *   未出现的字段保持原值；显示模式与缩放模式不经更新回调更新
 * - 阅读进度与已读完的读写经进度存储的 `writeProgress()` / `markFinished()`，本模块不直接
 *   操作进度存储；会话里的页码以展示页范围首端为准，恢复页不入会话、不单独存页码字段
 * - 会话空值口径：`displayRange.end < displayRange.start` 表示当前没有展示页（即还没有上一屏）；
 *   此时 `isFirst` / `isEnd` 为真（不可再翻），恢复页不入会话记录
 * - `updateProgress()` 是会话记录的唯一写入口：随换页返回的本屏页范围与首末屏写入，并落进度；
 *   页码与上一屏（记录前展示页范围首端）相同（同一页）不重复写；没有上一屏（记录前展示页
 *   范围为空——打开卷）时不写进度；卷 id 为空或总页数不大于 0（失败卷）时进度不写；已读完
 *   仅在 `isEnd` 为真且本屏覆盖末页时标记，回看中间页不清除；换屏失败不进入此写入口
 * - `volumeInfo` 是当前卷标题与总页数的唯一来源，仅在卷打开成功时写入（复用打开请求的响应），
 *   切卷开始、打开失败与关闭时清空，不残留旧卷信息；无卷信息时总页数为 0
 * - 邻居查询失败同样抛错，不落字段：成功的邻居 id 写入 prevVolumeId / nextVolumeId，
 *   失败原因只随本次调用交出
 *
 * 边界：状态类型不对外导出，外部只经 `useReader` 的字段选择器读取。
 *
 * 注意：`display_mode` 值不做选项校验（字段不声明选项），写入与恢复的值原样保留
 */
import { create } from 'zustand';
import { declareSettingsModule } from '@/stores/settings';
import type { PageRange, ReaderDisplayMode } from '@/displayModes/reader/types';
import {
  NAVIGATOR_SIDE_LABELS,
  NavigatorSide,
  ZOOM_MODE_LABELS,
  ZoomMode,
} from '@/stores/frontendSettings';
import { getNextVolumeId, getPrevVolumeId, type GalleryVolume } from '@/components/Gallery/service';
import { markFinished, writeProgress } from '@/components/ProgressStore/service';

/** 显示模式注册表：按登记顺序排列的模式声明列表（唯一一份有序来源）。 */
const displayModes: ReaderDisplayMode[] = [];

// ---- 运行态 ----

/** 空展示页范围：末端小于首端表示当前没有展示页。 */
const EMPTY_DISPLAY_RANGE: PageRange = { start: 0, end: -1 };

/** 阅读器运行态：四项设置运行态、阅读会话状态与相应读写能力。 */
interface ReaderState {
  /** 显示模式标识 */
  displayMode: string;
  /** 缩放模式 */
  zoomMode: ZoomMode;
  /** 导航浮窗侧边 */
  navigatorSide: NavigatorSide;
  /** 导航浮窗触发边缘距离（像素） */
  navigatorTriggerMargin: number;

  volumeId: number | null;
  /** 当前卷信息（画廊卷视图）；仅打开成功时写入（复用打开请求响应），切卷开始、打开失败与关闭时清空。当前卷标题与总页数的唯一来源 */
  volumeInfo: GalleryVolume | null;
  /** 本屏展示页范围；末端小于首端表示当前没有展示页。随 `updateProgress()` 写入 */
  displayRange: PageRange;
  /** 最近一次换页返回的本屏是否首屏；本屏未建立时为真（不可再翻） */
  isFirst: boolean;
  /** 最近一次换页返回的本屏是否末屏；本屏未建立时为真（不可再翻） */
  isEnd: boolean;
  loading: boolean;
  prevVolumeId: number | null;
  nextVolumeId: number | null;

  /** 换屏成功后的会话记录：随换页返回的本屏页范围与首末屏写入并落进度（页码与上一屏的展示页
   *  范围首端相同（同一页）不重复写；没有上一屏（记录前展示页范围为空）不写进度；失败卷不写；
   *  已读完仅在 `isEnd` 为真且本屏覆盖末页时标记）。换屏失败不调用本入口。 */
  updateProgress: (pageRange: PageRange, isFirst: boolean, isEnd: boolean) => void;
  close: () => void;
  /** 取上一卷邻居 id 写入 prevVolumeId；失败抛错。 */
  ensurePrevVolume: () => Promise<void>;
  /** 取下一卷邻居 id 写入 nextVolumeId；失败抛错。 */
  ensureNextVolume: () => Promise<void>;
}

export const useReader = create<ReaderState>((set, get) => ({
  displayMode: displayModes[0]?.id ?? '',
  zoomMode: ZoomMode.FitWindow,
  navigatorSide: NavigatorSide.Left,
  navigatorTriggerMargin: 80,

  volumeId: null,
  volumeInfo: null,
  displayRange: EMPTY_DISPLAY_RANGE,
  isFirst: true,
  isEnd: true,
  loading: false,
  prevVolumeId: null,
  nextVolumeId: null,

  // 换屏成功后的会话记录：先读上一屏展示页范围首端作页码变化判断基准，再写入展示页范围与
  // 首末屏，随后落进度——页码即展示页范围首端（按当前卷总页数钳位），页码与基准相同（同一页）
  // 不写；记录前展示页范围为空即没有上一屏（打开卷时的首屏记录），进度不写；卷 id 为空或
  // 总页数不大于 0（失败卷）时不写；已读完仅在 isEnd 为真且本屏覆盖末页时标记，回看中间页
  // 不清除。
  updateProgress: (pageRange: PageRange, isFirst: boolean, isEnd: boolean) => {
    const prev = get();
    const totalPages = prev.volumeInfo?.page_count ?? 0;
    // 记录前展示页范围末端小于首端表示当时没有展示页（上一屏未建立）：页码没有可比基准，
    // 进度不写（打开卷的首屏记录不写进度）
    const prevPage =
      prev.displayRange.end >= prev.displayRange.start ? prev.displayRange.start : null;
    set({ displayRange: { ...pageRange }, isFirst, isEnd });
    if (prev.volumeId === null || totalPages <= 0) return;
    const page = Math.max(0, Math.min(pageRange.start, totalPages - 1));
    if (prevPage !== null && page !== prevPage) writeProgress(prev.volumeId, page);
    if (isEnd && pageRange.end >= totalPages - 1) markFinished(prev.volumeId);
  },

  // 关闭只清空会话：页码变化已在换屏时写入，关闭不写进度。
  close: () => {
    set({
      volumeId: null, volumeInfo: null,
      displayRange: EMPTY_DISPLAY_RANGE, isFirst: true, isEnd: true,
      prevVolumeId: null, nextVolumeId: null,
    });
  },

  ensurePrevVolume: async () => {
    const { volumeId, prevVolumeId } = get();
    if (volumeId === null || prevVolumeId !== null) return;
    const id = await getPrevVolumeId(volumeId);
    set({ prevVolumeId: id });
  },

  ensureNextVolume: async () => {
    const { volumeId, nextVolumeId } = get();
    if (volumeId === null || nextVolumeId !== null) return;
    const id = await getNextVolumeId(volumeId);
    set({ nextVolumeId: id });
  },
}));

// ---- 设置声明 ----

export const readerSettings = declareSettingsModule({
  module: 'reader',
  title: '阅读',
  order: 20,
  fields: [
    {
      key: 'display_mode',
      label: '显示模式',
      type: 'select',
      default: displayModes[0]?.id ?? '',
      storage: 'local',
      visible: false,
    },
    {
      key: 'zoom_mode',
      label: '缩放模式',
      type: 'select',
      default: ZoomMode.FitWindow,
      storage: 'local',
      visible: false,
      options: [ZoomMode.FitWindow, ZoomMode.FitWidth, ZoomMode.FitHeight, ZoomMode.Original].map(
        (value) => ({ value, label: ZOOM_MODE_LABELS[value] }),
      ),
    },
    {
      key: 'navigator_side',
      label: '导航浮窗侧边',
      type: 'select',
      default: NavigatorSide.Left,
      storage: 'local',
      visible: true,
      options: [
        NavigatorSide.Left,
        NavigatorSide.Right,
        NavigatorSide.Top,
        NavigatorSide.Bottom,
      ].map((value) => ({ value, label: NAVIGATOR_SIDE_LABELS[value] })),
    },
    {
      key: 'navigator_trigger_margin',
      label: '触发边缘距离（像素）',
      type: 'number',
      default: '80',
      storage: 'local',
      visible: true,
      min: 20,
      max: 300,
    },
  ],
  update(changes) {
    const current = useReader.getState();
    const navigatorSide =
      changes.navigator_side === undefined
        ? current.navigatorSide
        : (changes.navigator_side as NavigatorSide);
    const navigatorTriggerMargin =
      changes.navigator_trigger_margin === undefined
        ? current.navigatorTriggerMargin
        : Number(changes.navigator_trigger_margin);
    if (
      navigatorSide === current.navigatorSide &&
      navigatorTriggerMargin === current.navigatorTriggerMargin
    ) {
      return;
    }
    useReader.setState({ navigatorSide, navigatorTriggerMargin });
  },
});

// 运行态初值：初始化时读一次本模块设置值（持久化恢复值或补齐的默认值）
const initialValues = readerSettings.list();
useReader.setState({
  displayMode: initialValues.display_mode,
  zoomMode: initialValues.zoom_mode as ZoomMode,
  navigatorSide: initialValues.navigator_side as NavigatorSide,
  navigatorTriggerMargin: Number(initialValues.navigator_trigger_margin),
});

/**
 * 写显示模式：运行态即时生效，并落持久化；随后按新模式限定的缩放模式校正当前缩放
 * （当前缩放不在 `supportedZoomModes` 内时改为其 `defaultZoomMode`）。
 */
export function setDisplayMode(mode: string): void {
  useReader.setState({ displayMode: mode });
  readerSettings.set('display_mode', mode);
  const def = getDisplayMode(mode);
  if (def?.supportedZoomModes === undefined) return;
  const current = readerSettings.get('zoom_mode');
  if (def.supportedZoomModes.includes(current)) return;
  setZoomMode(def.defaultZoomMode ?? ZoomMode.FitWindow);
}

/**
 * 写缩放模式：先按当前显示模式的 `supportedZoomModes` 校验——不在支持范围内的值按该模式的
 * `defaultZoomMode`（未声明则 `FitWindow`）落地；模式未声明支持列表时不过滤。校验后的值
 * 运行态即时生效并一次落持久化。
 */
export function setZoomMode(mode: string): void {
  const def = getCurrentDisplayMode();
  if (def?.supportedZoomModes !== undefined && !def.supportedZoomModes.includes(mode)) {
    mode = def.defaultZoomMode ?? ZoomMode.FitWindow;
  }
  useReader.setState({ zoomMode: mode as ZoomMode });
  readerSettings.set('zoom_mode', mode);
}

// ---- 显示模式注册表与查询 ----

/**
 * 登记一个显示模式声明：同 id 重复登记原位替换（顺序不变），新 id 追加到末尾。
 * 首个模式登记时若显示模式当前值为空，把该模式设为当前值（运行态与持久化一并写入）。
 */
export function registerDisplayMode(mode: ReaderDisplayMode): void {
  const index = displayModes.findIndex((entry) => entry.id === mode.id);
  if (index === -1) displayModes.push(mode);
  else displayModes[index] = mode;
  if (useReader.getState().displayMode !== '') return;
  useReader.setState({ displayMode: mode.id });
  readerSettings.set('display_mode', mode.id);
}

/** 全部模式声明（登记顺序）。 */
export function listDisplayModes(): ReaderDisplayMode[] {
  return [...displayModes];
}

/** 按模式标识取一条完整模式声明；未登记的模式标识 → undefined。 */
export function getDisplayMode(id: string): ReaderDisplayMode | undefined {
  return displayModes.find((mode) => mode.id === id);
}

/** 当前显示模式（运行态 `displayMode`）对应的完整声明；当前值为空或该标识未登记 → undefined。 */
export function getCurrentDisplayMode(): ReaderDisplayMode | undefined {
  return getDisplayMode(useReader.getState().displayMode);
}
