/**
 * Copyright 2026 Arayuz
 * SPDX-License-Identifier: AGPL-3.0-only
 */

/**
 * 画廊模块的设置声明、设置运行态、分页状态与显示模式注册表。
 *
 * 能力：
 * - 画廊设置字段声明：显示模式、排序、悬停延迟、预览缩略图数
 * - 四项设置的订阅式读取入口 `useGallerySettings()`
 * - 显示模式与排序的写入口 `setDisplayMode()` / `setSortBy()`
 * - 显示模式注册表：一份按登记顺序排列的模式声明列表（唯一一份来源），提供登记、按 id 查询、
 *   按当前值查询、按顺序枚举
 * - 绑定句柄 `gallerySettings`：按字段键读取、写入本模块设置值
 * - 排序选项的读取入口 `listSortOptions()`
 * - 过滤条件（库根 / 搜索词 / 标签）及其写入口
 * - 分页状态、视图重载入口 `refreshGallery()`、翻页入口 `setPage()`
 * - 卷视图组装：后端卷信息 + 阅读进度 + 已读完标记 + 缩略图地址闭包
 * - 单卷视图取用：按卷 id 取一个组装好的卷视图，取到时补齐该卷的进度记录
 * - 选中卷记录
 * - 卷导航：按本模块的过滤与排序取上一卷 / 下一卷 id，以及取以某卷为中心的邻居卷滑窗
 * - 画廊状态的订阅式读取入口 `useGallery()`：画廊状态即分页、过滤条件与选中卷
 *
 * 契约：
 * - 运行态是四项设置对外的唯一读取来源：显示模式为模式标识字符串、排序取 `GallerySortKey`、
 *   悬停延迟为毫秒数值、预览缩略图数为条数
 * - 显示模式没有内置默认值：默认取注册列表第一个模式的标识，注册列表为空即空字符串；
 *   首个模式登记时若显示模式当前值为空，把该模式设为当前值（运行态与持久化一并写入）
 * - `display_mode` 字段不声明选项：需要选项的一方经 `listDisplayModes()` 自行映射
 * - `sort_by` 字段声明选项，选项清单只此一份：需要列出排序项的一方经 `listSortOptions()` 取
 * - 初始运行态由本模块初始化时用句柄 `list()` 读一次填入
 * - 显示模式与排序（不进设置页）由本模块写入口驱动：先改运行态，再经句柄
 *   `gallerySettings.set(key, value)` 落持久化；经句柄写入不触发更新回调
 * - 悬停延迟与预览缩略图数（`visible: true`，进设置页）不设写入口：值变化时本模块
 *   更新回调被调用一次，回调只携带这两项中本次真正变化的字段，本模块按出现的字段更新
 *   运行态、未出现的字段保持原值；显示模式与排序不经更新回调更新
 * - 过滤三项与选中卷持久化到 localStorage（键 `STORAGE_KEYS.library`）；当前页码不直接
 *   持久化，而是经持久化的 `selectedVolumeId` 在下次 `refreshGallery()` 时通过
 *   `getPageIndex` 间接恢复（失败回退第 0 页）
 * - 本模块不存卷列表：取到的一页数据组装成卷视图（`GalleryVolume`）后，直接经当前显示模式
 *   的 `drawPage()` 交付给模式
 * - 卷视图 = 后端卷信息 + 阅读进度 + 是否读完 + 缩略图地址闭包：`progress` 只取有实际页数
 *   记录（`lastPage > 0` 且 `totalPages > 0`）且卷已建索引的条目，其余为 null；`finished`
 *   与 `progress` 同源（无进度记录即 false）
 * - 卷视图的进度读取经进度存储：列表装配经 `listProgress()` 一次取整份记录，单卷视图取用
 *   （`getVolume()`）经 `ensureRecord()` 补齐该卷记录（无记录补建、已有不覆盖）后再按记录
 *   组装
 * - `refreshGallery()` 无参数、无返回值，是视图重载的唯一入口：取当前显示模式（运行态
 *   当前值 + 注册表），没有当前模式即直接返回；有当前模式则按它的每页卷数、本模块的过滤与
 *   排序取列表，更新分页信息后调它的 `drawPage()`
 * - 每页卷数一律向当前显示模式取（`getPageSize()`），为 0（模式尚未测出容量）时用
 *   `GALLERY_DEFAULT_PAGE_SIZE`；页码索引请求、列表请求与总页数计算三处都用这个值，
 *   本模块不缓存每页卷数
 * - 同时只有一个在途列表请求：发起新请求前中止上一个在途请求
 * - 卷导航（上一卷 / 下一卷 / 邻居滑窗）的过滤与排序取值与卷列表同源：一律由本模块内部按
 *   `getGalleryQueryParams()` 补齐，调用方只给条数与方向
 *
 * 注意：`display_mode` 值不做选项校验（字段不声明选项），写入与恢复的值原样保留
 */
import { create } from 'zustand';
import { persist } from 'zustand/middleware';
import { api } from '@/api/client';
import { declareSettingsModule } from '@/stores/settings';
import type { SelectOption, VolumeInfo, VolumeNeighborsResponse } from '@/api/types';
import { STORAGE_KEYS } from '@/constants';
import { ensureRecord, listProgress, type ProgressEntry } from '@/components/ProgressStore/service';
import type { GalleryDisplayMode } from '@/displayModes/gallery/types';
import { GALLERY_SORT_LABELS, GallerySortKey } from '@/stores/frontendSettings';

/** 显示模式注册表：按登记顺序排列的模式声明列表（唯一一份有序来源）。 */
const displayModes: GalleryDisplayMode[] = [];

/**
 * 登记一个显示模式声明：同 id 重复登记原位替换（顺序不变），新 id 追加到末尾。
 * 首个模式登记时若显示模式当前值为空，把该模式设为当前值（运行态与持久化一并写入）。
 */
export function registerDisplayMode(mode: GalleryDisplayMode): void {
  const index = displayModes.findIndex((entry) => entry.id === mode.id);
  if (index === -1) displayModes.push(mode);
  else displayModes[index] = mode;
  if (useGallerySettingsStore.getState().displayMode !== '') return;
  useGallerySettingsStore.setState({ displayMode: mode.id });
  gallerySettings.set('display_mode', mode.id);
}

/** 全部模式声明（登记顺序）。 */
export function listDisplayModes(): GalleryDisplayMode[] {
  return [...displayModes];
}

/** 按模式标识取一条完整模式声明；未登记的模式标识 → undefined。 */
export function getDisplayMode(id: string): GalleryDisplayMode | undefined {
  return displayModes.find((mode) => mode.id === id);
}

/** 当前显示模式（运行态 `displayMode`）对应的完整声明；当前值为空或该标识未登记 → undefined。 */
export function getCurrentDisplayMode(): GalleryDisplayMode | undefined {
  return getDisplayMode(useGallerySettingsStore.getState().displayMode);
}

/** 画廊设置运行态。 */
export interface GallerySettingsState {
  /** 显示模式标识 */
  displayMode: string;
  /** 排序键 */
  sortBy: GallerySortKey;
  /** 悬停延迟（毫秒） */
  hoverDelay: number;
  /** 预览缩略图数 */
  hoverPreviewCount: number;
}

const useGallerySettingsStore = create<GallerySettingsState>(() => ({
  displayMode: displayModes[0]?.id ?? '',
  sortBy: GallerySortKey.Mtime,
  hoverDelay: 2000,
  hoverPreviewCount: 5,
}));

/** 排序选项清单：`sort_by` 字段声明与读取入口 `listSortOptions()` 共用这一份。 */
const SORT_OPTIONS: readonly SelectOption[] = [
  GallerySortKey.Mtime,
  GallerySortKey.Title,
  GallerySortKey.Path,
].map((value) => ({ value, label: GALLERY_SORT_LABELS[value] }));

export const gallerySettings = declareSettingsModule({
  module: 'gallery',
  title: '画廊',
  order: 10,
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
      key: 'sort_by',
      label: '排序',
      type: 'select',
      default: GallerySortKey.Mtime,
      storage: 'local',
      visible: false,
      options: SORT_OPTIONS,
    },
    {
      key: 'hover_delay',
      label: '悬停延迟（毫秒）',
      type: 'number',
      default: '2000',
      storage: 'local',
      visible: true,
      min: 500,
      max: 5000,
    },
    {
      key: 'hover_preview_count',
      label: '预览缩略图数',
      type: 'number',
      default: '5',
      storage: 'local',
      visible: true,
      min: 1,
      max: 12,
    },
  ],
  update(changes) {
    const current = useGallerySettingsStore.getState();
    const hoverDelay =
      changes.hover_delay === undefined ? current.hoverDelay : Number(changes.hover_delay);
    const hoverPreviewCount =
      changes.hover_preview_count === undefined
        ? current.hoverPreviewCount
        : Number(changes.hover_preview_count);
    if (hoverDelay === current.hoverDelay && hoverPreviewCount === current.hoverPreviewCount) {
      return;
    }
    useGallerySettingsStore.setState({ hoverDelay, hoverPreviewCount });
  },
});

// 运行态初值：初始化时读一次本模块设置值（持久化恢复值或补齐的默认值）
const initialValues = gallerySettings.list();
useGallerySettingsStore.setState({
  displayMode: initialValues.display_mode,
  sortBy: initialValues.sort_by as GallerySortKey,
  hoverDelay: Number(initialValues.hover_delay),
  hoverPreviewCount: Number(initialValues.hover_preview_count),
});

/** 写显示模式：运行态即时生效，并落持久化。 */
export function setDisplayMode(mode: string): void {
  useGallerySettingsStore.setState({ displayMode: mode });
  gallerySettings.set('display_mode', mode);
}

/** 写排序键：运行态即时生效，并落持久化。 */
export function setSortBy(sort: GallerySortKey): void {
  useGallerySettingsStore.setState({ sortBy: sort });
  gallerySettings.set('sort_by', sort);
}

/**
 * 排序选项（`sort_by` 字段声明的选项清单）。
 *
 * 排序的可选值只由本模块的字段声明承载：需要列出排序项的一方经本入口取，
 * 不读句柄的字段定义。返回副本，调用方改动不影响字段声明。
 */
export function listSortOptions(): { value: string; label: string }[] {
  return SORT_OPTIONS.map(({ value, label }) => ({ value, label }));
}

/** 画廊四项设置的当前值（订阅式读取，值变化时触发重渲染）。 */
export function useGallerySettings(): GallerySettingsState {
  return useGallerySettingsStore();
}

let debounceTimer: ReturnType<typeof setTimeout> | null = null;

/** 每页条数缺省值：当前显示模式尚未测出容量（`getPageSize()` 返回 0）时使用。 */
export const GALLERY_DEFAULT_PAGE_SIZE = 10;

/** 画廊对外的卷：后端卷信息 + 阅读进度 + 是否读完 + 缩略图地址闭包。 */
export interface GalleryVolume extends VolumeInfo {
  /** 阅读进度：读到第几页 / 总页数；从未读过为 null */
  progress: { lastPage: number; totalPages: number } | null;
  /** 已读完 */
  finished: boolean;
  /** 缩略图地址：传入页序号返回该页缩略图的完整地址 */
  thumbnail: (num: number) => string;
}

/**
 * 把一条后端卷信息与该卷的进度记录组装成画廊对外口径的卷视图。
 *
 * 进度与已读完标记同源：未建索引的卷、无记录的卷、以及记录缺实际页数（`lastPage` 或
 * `totalPages` 不为正）的卷，`progress` 为 null、`finished` 为 false。
 */
function toGalleryVolume(volume: VolumeInfo, entry: ProgressEntry | null): GalleryVolume {
  const record = volume.indexed ? entry : null;
  const hasProgress = record !== null && record.lastPage > 0 && record.totalPages > 0;
  return {
    ...volume,
    progress: hasProgress ? { lastPage: record.lastPage, totalPages: record.totalPages } : null,
    finished: hasProgress && record.finished === true,
    thumbnail: (num: number) => api.volumes.getThumbnailUrl(volume.id, num),
  };
}

/** 把后端卷信息组装成画廊对外的一页卷视图（进度表整份读一次，按卷取记录后逐卷装配）。 */
function toGalleryVolumes(volumes: VolumeInfo[]): GalleryVolume[] {
  const progressMap = new Map<number, ProgressEntry>(
    listProgress().map(({ volumeId, entry }): [number, ProgressEntry] => [volumeId, entry]),
  );
  return volumes.map((volume) => toGalleryVolume(volume, progressMap.get(volume.id) ?? null));
}

/**
 * 取单卷视图（画廊对外口径），并补齐该卷的进度记录。
 *
 * 取到卷信息后经进度存储补建该卷记录（无记录补建、已有不覆盖），再按记录组装视图。
 * 请求失败抛错，补记录不发生。
 */
export async function getVolume(id: number, signal?: AbortSignal): Promise<GalleryVolume> {
  const volume = await api.volumes.get(id, signal);
  const entry = ensureRecord(id, volume.display_title, volume.page_count);
  return toGalleryVolume(volume, entry);
}

/** 画廊状态：过滤条件、分页、加载标记与选中卷。 */
export interface GalleryState {
  totalVolumes: number;
  currentPage: number;
  totalPages: number;
  loading: boolean;
  filterRoot: number | null;
  filterQuery: string;
  filterLabels: number[];
  selectedVolumeId: number | null;

  /** 重载当前视图（无参数、无返回值）：取到的数据经当前显示模式的 `drawPage()` 交付 */
  refreshGallery: () => void;
  /** 跳到指定页 */
  setPage: (page: number) => void;
  setFilterRoot: (rootId: number | null) => void;
  setFilterQueryDebounced: (query: string) => void;
  setFilterLabels: (labels: number[]) => void;
  clearFilters: () => void;
  selectVolume: (id: number | null) => void;
}

/**
 * 画廊状态（订阅式读取入口）：分页、过滤条件与选中卷。
 *
 * 组件内按选择器订阅（`useGallery((s) => s.currentPage)`）；命令式访问经 `useGallery.getState()`。
 */
export const useGallery = create<GalleryState>()(
  persist(
    (set, get) => ({
      totalVolumes: 0,
      currentPage: 0,
      totalPages: 1,
      loading: false,
      filterRoot: null,
      filterQuery: '',
      filterLabels: [],
      selectedVolumeId: null,

      // 视图重载：先取当前显示模式，没有当前模式即直接返回。目标页码来源：存在选中卷时经
      // getPageIndex 取其所在页（失败回退第 0 页），否则沿用当前页；目标页确定后按该模式的
      // 每页卷数拉取一页，数据经该模式的 drawPage() 交付（本模块不保存卷列表）。
      refreshGallery: async () => {
        const mode = getCurrentDisplayMode();
        if (!mode) return;

        const perPage = mode.getPageSize() || GALLERY_DEFAULT_PAGE_SIZE;
        const { root, q, sort, label } = getGalleryQueryParams();

        inflightFetch?.abort();
        const ac = new AbortController();
        inflightFetch = ac;

        const st = get();
        let page = st.currentPage;
        if (st.selectedVolumeId !== null) {
          try {
            const res = await api.volumes.getPageIndex(
              st.selectedVolumeId,
              { root, q, sort, per_page: perPage, label },
              ac.signal
            );
            page = res.page;
          } catch (e) {
            // 被后续请求中止：目标页改由后续请求决定
            if (e instanceof DOMException && e.name === 'AbortError') return;
            page = 0;
          }
        }

        useGallery.setState({ currentPage: page, loading: true });

        try {
          const res = await api.volumes.list(
            { root, q, sort, page, per_page: perPage, label },
            ac.signal
          );
          useGallery.setState({
            totalVolumes: res.total,
            totalPages: Math.max(1, Math.ceil(res.total / perPage)),
            loading: false,
          });
          mode.drawPage(toGalleryVolumes(res.items));
        } catch (e) {
          if (e instanceof DOMException && e.name === 'AbortError') return;
          useGallery.setState({ loading: false });
        }
      },

      // 跳到指定页：不做页码定位，直接按传入页码取一页；数据同样交由当前显示模式绘制。
      setPage: async (page: number) => {
        const mode = getCurrentDisplayMode();
        if (!mode) return;

        const perPage = mode.getPageSize() || GALLERY_DEFAULT_PAGE_SIZE;
        const { root, q, sort, label } = getGalleryQueryParams();

        inflightFetch?.abort();
        const ac = new AbortController();
        inflightFetch = ac;

        useGallery.setState({ currentPage: page, loading: true });

        try {
          const res = await api.volumes.list(
            { root, q, sort, page, per_page: perPage, label },
            ac.signal
          );
          useGallery.setState({
            totalVolumes: res.total,
            totalPages: Math.max(1, Math.ceil(res.total / perPage)),
            loading: false,
          });
          mode.drawPage(toGalleryVolumes(res.items));
        } catch (e) {
          if (e instanceof DOMException && e.name === 'AbortError') return;
          useGallery.setState({ loading: false });
        }
      },

      setFilterRoot: (rootId: number | null) => {
        set({ filterRoot: rootId });
        get().refreshGallery();
      },

      setFilterQueryDebounced: (query: string) => {
        set({ filterQuery: query });
        if (debounceTimer) clearTimeout(debounceTimer);
        debounceTimer = setTimeout(() => {
          get().refreshGallery();
        }, 300);
      },

      setFilterLabels: (labels: number[]) => {
        set({ filterLabels: labels });
        get().refreshGallery();
      },

      clearFilters: () => {
        set({ filterRoot: null, filterQuery: '', filterLabels: [] });
        if (debounceTimer) clearTimeout(debounceTimer);
        debounceTimer = null;
        get().refreshGallery();
      },

      selectVolume: (id: number | null) => {
        set({ selectedVolumeId: id });
      },
    }),
    {
      // 仅持久化过滤条件与选中卷；当前页码不直接持久化，而是经持久化的
      // selectedVolumeId 在下次 refreshGallery 时通过 getPageIndex 间接恢复
      name: STORAGE_KEYS.library,
      partialize: (state) => ({
        filterRoot: state.filterRoot,
        filterQuery: state.filterQuery,
        selectedVolumeId: state.selectedVolumeId,
        filterLabels: state.filterLabels,
      }),
    }
  )
);

/** 当前在途列表请求：发起新请求前中止上一个，避免旧数据覆盖新数据。 */
let inflightFetch: AbortController | null = null;

/** 画廊当前的卷筛选与排序参数：列表请求、页码索引与卷导航共用同一份取值。 */
function getGalleryQueryParams(): {
  root?: number;
  q?: string;
  sort: string;
  label: number[];
} {
  const st = useGallery.getState();
  return {
    root: st.filterRoot ?? undefined,
    q: st.filterQuery || undefined,
    sort: gallerySettings.get('sort_by'),
    label: st.filterLabels,
  };
}

/** 按画廊当前过滤与排序取上一卷 id；无上一卷 → null，请求失败抛错。 */
export async function getPrevVolumeId(volumeId: number): Promise<number | null> {
  const res = await api.volumes.getPrevNeighbor(volumeId, getGalleryQueryParams());
  return res.id;
}

/** 按画廊当前过滤与排序取下一卷 id；无下一卷 → null，请求失败抛错。 */
export async function getNextVolumeId(volumeId: number): Promise<number | null> {
  const res = await api.volumes.getNextNeighbor(volumeId, getGalleryQueryParams());
  return res.id;
}

/**
 * 按画廊当前过滤与排序取邻居卷滑窗：`around` 以 `volumeId` 为中心，`prev` / `next` 从
 * `volumeId` 起向两侧取 `count` 条。
 *
 * 过滤与排序参数由本模块补齐，调用方只给条数与方向；请求失败抛错。
 */
export function getNeighbors(
  volumeId: number,
  params: { count: number; direction: 'around' | 'prev' | 'next' },
): Promise<VolumeNeighborsResponse> {
  return api.volumes.getNeighbors(volumeId, { ...getGalleryQueryParams(), ...params });
}
