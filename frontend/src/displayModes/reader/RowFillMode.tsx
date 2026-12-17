/**
 * Copyright 2026 Arayuz
 * SPDX-License-Identifier: AGPL-3.0-only
 */

/**
 * 行填充显示模式（模式声明在本文件末尾）。
 *
 * 职责：按行填充布局显示模式，布局由前端按视口、行数与页宽高计算。
 *
 * 能力：
 * - 设置：本模式的行数与布局预加载页数字段在本文件声明（行数在设置页配置、预加载页数为隐藏项），
 *   运行态随设置值同步，对外提供订阅式读取
 * - 布局计算（本地行填充算法 + 批量取页页流；批量取回的页经图片保管并带自然尺寸）
 * - 布局代次：每提交一次新布局递增，代次进入页视图 key（换屏即整屏重建本屏页视图）
 * - 缩放适配（超宽行自适应；图片大小经 SmartImage 的 onLoad 加载完成事件携带）
 * - 防抖与版本锁
 * - Monitor 集成
 * - 允许手动播放：各页 SmartImage 开启「允许手动播放」，点击切换播放/暂停与暂停态播放
 *   图标均由图片组件承载（本模式不参与）
 *
 * 契约：
 * - 行数与预加载页数各只有一份：运行态持有当前值（数值），组件分别经 `useRowFillRowCount()` /
 *   `useRowFillBatchSize()` 订阅读取
 * - 行数变化经阅读器跳页动作（`getReaderService().goToPage`）以本屏首端重建本屏（换页返回值
 *   写入阅读器会话与进度），本模式不自行静默重排；失败按「保持现场」处理：调用失败不改本屏、
 *   异常不上抛给渲染；首屏尚未建立时不动作（由调用方随后建立首屏）
 * - 行数在设置页配置（字段 `visible: true`），预加载页数为隐藏字段：本模块不另设写入口，运行态
 *   只经更新回调随设置值同步（设置页保存即生效）
 * - 设置值变化时本模块的更新回调被调用一次，回调只携带本次真正变化的字段，本模块据 `rows` /
 *   `batch_size` 是否出现更新运行态，未出现即保持原值
 * - 初始运行态由声明后用句柄 `list()` 读一次填入（持久化恢复值或补齐的默认值）
 * - 页面事实：展示页 = 本布局各行的全部页；本模式没有额外持有页，全部页对象与展示页同批；
 *   首屏 = 本屏首端为首页，末屏 = 本屏末端为末页
 * - 布局计算期间经阅读器消息窗口呈现一条「进行中」消息：**每次布局请求在请求函数内申请一个消息
 *   对象**（同一页、同一方向再次请求是另一次任务，各自成条），成功转停止态、失败转失败态
 *   （携带原因）；结果被更新的请求取代而丢弃时按完成收尾
 * - 失败保持现场：布局计算失败时本屏**不清理、不推进、不写任何状态**——画面仍是原屏，
 *   阅读器据此也不写页码
 * - 计算被中断（离开本模式）：在途请求当场中断，调用方拿到中断结果，结果不再落地
 * - 翻页计算（本模式**不做 nextPage / prevPage 的 goToPage 派生**——方向语义与跳页不同，
 *   三者各自直接请求布局）：**`goToPage(target)` 一律正向、以目标页为首端起铺**
 *   （`fetchLayout(clamped, 'forward')`，不做「目标页已在本屏范围内即不动作」的短路，
 *   跳页到本屏首端之前的页也只是「以该页起铺」，绝不退化成「往前翻一屏」）；
 *   **`prevPage()` 直接反向布局**（请求 page = 本屏首端，反向语义即「铺到请求页的
 *   前一页为止」，故**精确回到**上一屏、不重不漏）；**`nextPage()` 直接正向布局**
 *   （请求 page = 本屏末端 + 1）。三者请求布局、把布局结果同步提交成本屏后按返回值交出本屏
 *   事实（页范围 = 本屏首末端，首末屏 = 本屏首末端是否首页 / 末页）
 * - 新屏初始化：`initPage()` 是「页面准备完毕」通知；本模式没有新屏初始化动作（布局在翻页
 *   方法内完成，播放由用户点击驱动），故为空实现
 * - 本屏页范围：**来自布局结果 `rows`**——`rows` 是唯一状态，本屏范围与本屏各页对象都由它
 *   派生（没有独立的范围状态）；布局结果经 `flushSync` 同步提交，故翻页方法返回时新屏已挂载
 * - 换屏 = 完全重建本屏页视图：上一屏 / 下一屏 / 跳页 / 行数变化触发的重建都提交新布局并进入
 *   新布局代次，代次进入页视图 key——本屏所有页视图随之重新挂载、重新按页上报加载事实，页号
 *   相同的旧实例不跨换屏复用。按页事实（到达 / 尺寸 / 行缩放）的清空与重建同属一次换屏，不
 *   出现「清了事实而实例未重建」或「实例重建而残留旧事实」；图片对象缓存（按标签检索的图片
 *   本体，地址只是加载地址）跨视图存活，重建不重复下载；动图随重建回到初始暂停态（播放由用户
 *   点击驱动）
 * - 离开本模式：本实例仍在进行的布局计算按「放弃」处置（在途请求当场中断、其消息置失败并带
 *   放弃原因），不留进行中残留
 * - 本模式不在阅读区中央显示加载指示
 * - 容器宽高非正或行数非法时跳过布局请求（本屏不变，就地交出本屏范围）
 */
import { forwardRef, useState, useRef, useCallback, useEffect, useLayoutEffect, useMemo } from 'react';
import { flushSync } from 'react-dom';
import { create } from 'zustand';
import { api } from '@/api/client';
import { declareSettingsModule } from '@/stores/settings';
import { ZoomMode } from '@/stores/frontendSettings';
import { useMonitorStore } from '@/stores/monitor';
import { useMonitorToken } from '@/stores/monitorTokens';
import { messageService } from '@/components/Reader/messageService';
import type { ReaderMessageHandle } from '@/components/Reader/messageService';
import { getReaderService } from '@/lib/readerService';
import { pageLabels } from '@/lib/pageLabels';
import { waitForTask } from '@/lib/taskPolling';
import { SmartImageView } from '../../components/SmartImage/SmartImageView';
import type { SmartImageHandle } from '../../components/SmartImage/SmartImage';
import { findFirst, preloadImage } from '../../components/SmartImage/imageManager';
import { useStableHandle } from './stableHandle';
import type { ReaderDisplayMode, ReaderModeProps, ReaderModeHandle, ScreenIntent } from './types';
import styles from './RowFillMode.module.css';

/** 行填充设置运行态。 */
interface RowFillSettingsState {
  /** 行数 */
  rows: number;
  /** 布局预加载页数（批量取页的每块页数） */
  batchSize: number;
}

const useRowFillSettingsStore = create<RowFillSettingsState>(() => ({
  rows: 3,
  batchSize: 20,
}));

/** 行填充设置句柄：行数与预加载页数存放在本模块的字段声明里。 */
const rowFillSettings = declareSettingsModule({
  module: 'row_fill',
  title: '行填充',
  order: 23,
  fields: [
    {
      key: 'rows',
      label: '行数',
      type: 'number',
      default: '3',
      storage: 'local',
      visible: true,
      min: 1,
      max: 10,
    },
    // 隐藏字段：批量取页的每块页数
    {
      key: 'batch_size',
      label: '布局预加载页数',
      type: 'number',
      default: '20',
      storage: 'local',
      visible: false,
      min: 1,
      max: 50,
    },
  ],
  update(changes) {
    if (changes.rows !== undefined) useRowFillSettingsStore.setState({ rows: Number(changes.rows) });
    if (changes.batch_size !== undefined) {
      useRowFillSettingsStore.setState({ batchSize: Number(changes.batch_size) });
    }
  },
});

// 运行态初值：初始化时读一次本模块设置值（持久化恢复值或补齐的默认值）
const initialValues = rowFillSettings.list();
useRowFillSettingsStore.setState({
  rows: Number(initialValues.rows),
  batchSize: Number(initialValues.batch_size),
});

/** 行数（订阅式读取，值变化时触发重渲染）。 */
function useRowFillRowCount(): number {
  return useRowFillSettingsStore((state) => state.rows);
}

/** 布局预加载页数（订阅式读取，值变化时触发重渲染）。 */
function useRowFillBatchSize(): number {
  return useRowFillSettingsStore((state) => state.batchSize);
}

export const ROW_FILL_LAYOUT_TOKEN = 'row_fill_layout';

/** 布局方向。 */
type LayoutDirection = 'forward' | 'backward';

/** 布局计算消息的内容：带页标识与方向，使同时并存的多条可区分（页号按 1 起呈现）。 */
function layoutMessageText(basePage: number, direction: LayoutDirection): string {
  return `计算布局 第 ${basePage + 1} 页（${direction === 'forward' ? '向后' : '向前'}）`;
}

/** 布局计算被放弃（卸载）时，该条详情承载的放弃原因。 */
const ABANDON_DETAIL = '已放弃';

/** 布局计算失败时，该条详情承载的原因（布局计算未给出原因）。 */
const LAYOUT_FAILED_DETAIL = '布局计算失败';

/** 本屏布局：一次布局提交即一个代次。代次进入页视图 key，故换屏即整屏重建本屏页视图。 */
interface ScreenLayout {
  /** 各行页索引（本屏唯一布局状态） */
  rows: number[][];
  /** 布局代次：每提交一次新布局递增；页号相同也不跨换屏复用旧页视图 */
  generation: number;
}

/** 一次进行中的布局请求：请求对象与本次请求的消息对象（任务内申请，随本次请求结束）。 */
interface InFlightLayout {
  /** 中断信号：离开本模式时中止在途请求 */
  controller: AbortController;
  /** 本次请求的消息对象 */
  message: ReaderMessageHandle;
}

/** 布局页：页号与自然宽高。 */
interface LayoutPage {
  /** 页号，0 起 */
  pageIndex: number;
  /** 自然宽度 */
  width: number;
  /** 自然高度 */
  height: number;
}

/**
 * 布局页流：按消费序交出页，下一个待消费页由 `peek` 交出。
 *
 * 契约：
 * - `peek()` 返回下一页（已无页时为 null），不消费
 * - `advance()` 消费下一页
 * - `isEnd()` 表示页流已触界，此后不会再取页
 * - `takeAccepted()` 取走并清空解压任务标识；有值时本次布局作废
 */
interface RowPageFeed {
  peek(): Promise<LayoutPage | null>;
  advance(): void;
  isEnd(): boolean;
  takeAccepted(): string | null;
}

/**
 * 面积判断：当最后一页按行高放不下时，把该行全部页（含新页）缩放到恰好铺满视口宽后的总面积，
 * 与不放时的总面积比较；严格更大才返回真。
 */
function areaGain(
  rowWidth: number,
  rowHeight: number,
  viewportWidth: number,
  aspectSum: number,
  newAspect: number,
): boolean {
  // 含新页的总宽高比 → 恰好铺满整行宽的缩放高度 → 放入后总面积
  const aspectTotal = aspectSum + newAspect;
  const fitHeight = viewportWidth / aspectTotal;
  const areaNew = fitHeight * viewportWidth;
  // 不放时总面积（保持当前行高与行宽）
  const areaCurrent = rowHeight * rowWidth;
  return areaNew > areaCurrent;
}

/**
 * 单行填充：从页流逐页取出，按宽高比与行高判断能否放入，直到行满或页流触界。
 *
 * 行满时未放入的页不消费，留在页流内供下一行使用。返回行内页号（收集序）。
 * 页流异常原样上抛（整批失败）。
 */
async function fillRow(
  feed: RowPageFeed,
  viewportWidth: number,
  rowHeight: number,
): Promise<number[]> {
  let rowWidth = 0;
  let aspectSum = 0;
  const row: number[] = [];

  for (let page = await feed.peek(); page !== null; page = await feed.peek()) {
    // 该页宽高比（ar = width / height）；scaledWidth = rowHeight * ar 恒成立
    const aspect = page.width / page.height;
    const scaledWidth = page.width * (rowHeight / page.height);
    if (rowWidth + scaledWidth <= viewportWidth) {
      feed.advance();
      row.push(page.pageIndex);
      rowWidth += scaledWidth;
      aspectSum += aspect;
    } else if (rowWidth === 0) {
      // 本行为空（单页比整行宽）→ 强塞一页后结束本行
      feed.advance();
      row.push(page.pageIndex);
      break;
    } else if (areaGain(rowWidth, rowHeight, viewportWidth, aspectSum, aspect)) {
      // 放不下但面积判断通过：放入该页并结束本行
      feed.advance();
      row.push(page.pageIndex);
      break;
    } else {
      break;
    }
  }

  return row;
}

/**
 * 计算一屏布局：从起始页按方向取页，按行高填满给定行数。
 *
 * forward 从 `startPage` 起消费；backward 从 `startPage - 1` 起消费（起始页为 0 时无页可取）。
 * 每行后先取解压任务：有任务即整屏作废并返回任务标识（不返回行）。backward 触界时丢弃已收集
 * 行，改为从第 0 页正向重算（退化，递归深度恒为 1）。backward 正常结束时行内与行集合都反转
 * 恢复正向。返回行集合与解压任务标识（无任务时为 null）。
 * 行数与视口合法性由调用方前置判定，本函数不做额外校验。
 */
async function calculateRows(
  openFeed: (startPage: number | null, forward: boolean) => RowPageFeed,
  startPage: number,
  forward: boolean,
  viewportWidth: number,
  viewportHeight: number,
  rowCount: number,
): Promise<{ rows: number[][]; accepted: string | null }> {
  const rowHeight = viewportHeight / rowCount;
  const feed = openFeed(forward ? startPage : startPage > 0 ? startPage - 1 : null, forward);
  const rows: number[][] = [];

  for (let i = 0; i < rowCount; i++) {
    const row = await fillRow(feed, viewportWidth, rowHeight);
    // 解压中：立即放弃本次布局；须先于触界判断
    const accepted = feed.takeAccepted();
    if (accepted !== null) return { rows: [], accepted };

    if (feed.isEnd()) {
      if (!forward) {
        // 退化：backward 触界 → 丢弃已收集行，从第 0 页正向重算（深度恒为 1）
        return calculateRows(openFeed, 0, true, viewportWidth, viewportHeight, rowCount);
      }
      // forward 触界：末行非空则并入后结束
      if (row.length > 0) rows.push(row);
      break;
    }
    rows.push(row);
  }

  // backward 逐行从新页往旧页收集，统一反转恢复正向（行内与行集合）
  if (!forward) {
    for (const row of rows) row.reverse();
    rows.reverse();
  }

  return { rows, accepted: null };
}

/**
 * 批量取页的页流实现：按起始页与方向取页，页经图片保管并带自然尺寸。
 *
 * 构造参数：卷标识、卷总页数、起始页（null 表示立即触界）、方向（true 为页号递增）、每块页数与中止信号。
 *
 * 契约：
 * - `peek` 起始页越过末页（卷总页数大于 0 且起始页大于等于它）即触界：起始页置 null，
 *   不查保管、不发请求；否则先查图片保管：该页已保管且自然尺寸就绪即直接交出；否则取一批页
 *   放进保管并等初始化，再查一次
 * - 一次只请求一批页：按方向区间取页，空块或解压任务即触界（任务标识由 `takeAccepted` 取走）
 * - 页字节经图片管理器保管，每页等初始化结束才交出自然尺寸
 * - 失败原样上抛（整批失败），不吞错、不重试
 */
class BatchPageFeed implements RowPageFeed {
  /** 起始页：下一个待消费页；null 表示已触界 */
  private startPage: number | null;
  /** 解压任务标识：有值即本次布局作废 */
  private accepted: string | null = null;

  private readonly volumeId: number;
  /** 卷总页数：页号大于等于它即不存在（0 表示未知，不做越界判定） */
  private readonly totalPages: number;
  private readonly forward: boolean;
  private readonly blockSize: number;
  private readonly signal: AbortSignal;

  constructor(
    volumeId: number,
    totalPages: number,
    startPage: number | null,
    forward: boolean,
    blockSize: number,
    signal: AbortSignal,
  ) {
    this.volumeId = volumeId;
    this.totalPages = totalPages;
    this.startPage = startPage;
    this.forward = forward;
    this.blockSize = blockSize;
    this.signal = signal;
  }

  isEnd(): boolean {
    return this.startPage === null;
  }

  /**
   * 返回起始页的页号与自然宽高（已无页时为 null），不消费。
   *
   * 起始页越过末页即触界（起始页置 null、返回 null），不查保管、不发请求；否则先按页标签查
   * 图片保管；对象不存在或自然尺寸未就绪时取一批页（`fillBlock`），再查一次；仍不可用返回 null。
   */
  async peek(): Promise<LayoutPage | null> {
    const p = this.startPage;
    if (p === null) return null;
    // 卷内不存在该页：直接触界，不请求越界区间
    if (this.totalPages > 0 && p >= this.totalPages) {
      this.startPage = null;
      return null;
    }
    const labels = pageLabels(this.volumeId, p);
    let image = findFirst(labels);
    if (image === null || image.naturalSize === null) {
      await this.fillBlock(p);
      image = findFirst(labels);
    }
    const size = image?.naturalSize;
    if (size === null || size === undefined) return null;
    return { pageIndex: p, width: size.width, height: size.height };
  }

  /**
   * 取一批页放进图片保管并等全部初始化结束，无返回。
   *
   * 入参为本次取页的起始页：forward 取 `[p, p + blockSize - 1]`，backward 取
   * `[max(0, p - blockSize + 1), p]`。取页返回空块或解压任务时起始页置 null（任务标识由
   * `takeAccepted` 取走）。页按响应顺序逐页放进保管，再逐页等初始化；不排序、不校验页号。
   * 取页异常原样上抛；每次等待后检查中止信号，已中止以 AbortError 结束。
   */
  private async fillBlock(p: number): Promise<void> {
    const start = this.forward ? p : Math.max(0, p - this.blockSize + 1);
    const end = this.forward ? p + this.blockSize - 1 : p;
    const result = await api.volumes.getPagesBatch(this.volumeId, { start, end }, this.signal);
    if (this.signal.aborted) throw new DOMException('请求已中止', 'AbortError');
    if ('task_id' in result) {
      this.accepted = result.task_id;
      this.startPage = null;
      return;
    }
    const entries = result.pages;
    if (entries.length === 0) {
      this.startPage = null;
      return;
    }
    const images = entries.map((entry) =>
      preloadImage(pageLabels(this.volumeId, entry.pageIndex), entry.bytes),
    );
    for (const image of images) {
      await image.waitInitialized();
      if (this.signal.aborted) throw new DOMException('请求已中止', 'AbortError');
    }
  }

  /** 起始页按方向推进一页（backward 到第 0 页后为 null）。 */
  advance(): void {
    const p = this.startPage;
    if (p === null) return;
    this.startPage = this.forward ? p + 1 : p === 0 ? null : p - 1;
  }

  /** 取走并清空解压任务标识。 */
  takeAccepted(): string | null {
    const taskId = this.accepted;
    this.accepted = null;
    return taskId;
  }
}

export const RowFillMode = forwardRef<ReaderModeHandle, ReaderModeProps>(
  ({ volumeId, initialPage, totalPages }, ref) => {
    useMonitorToken(ROW_FILL_LAYOUT_TOKEN);
    const containerRef = useRef<HTMLDivElement>(null);
    // 容器高度：ResizeObserver + window resize 双通道测量（> 0 才采用），useLayoutEffect 同步首测，
    // 避免首帧先按 0 渲染再跳变；行高度按它 / 行数算出（渲染期只读这份状态，不读 ref）
    const [containerHeight, setContainerHeight] = useState(0);
    useLayoutEffect(() => {
      const el = containerRef.current;
      if (!el) return;
      const measure = () => {
        const height = el.clientHeight;
        setContainerHeight((prev) => (height > 0 && prev !== height ? height : prev));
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
    // 本模式的屏 = **布局结果**：`rows` 是唯一布局状态（每行一组页索引），本屏范围、本屏
    // 各页对象都由它派生——没有独立的范围状态。翻页方法在布局结果到达时用 `flushSync` 把它同步
    // 提交，故方法返回时新屏已挂载、各页对象已可读到。每次提交同时进入新布局代次：代次进入页视图
    // key，本屏页视图随之整屏重建
    const [screen, setScreen] = useState<ScreenLayout>({ rows: [], generation: 0 });
    const { rows, generation } = screen;
    const versionRef = useRef(0);
    /** 本实例是否受理布局结果（进入本模式后为 true，离开后为 false） */
    const activeRef = useRef(true);
    /** 本实例进行中的布局请求（离开本模式时中断，其消息按放弃收尾）。 */
    const inFlightRef = useRef(new Set<InFlightLayout>());
    const rowCount = useRowFillRowCount();
    const batchSize = useRowFillBatchSize();

    // 按页记录的「图片到达」集合（onLoad 或 onError）：行缩放计算的触发输入
    const [arrivedSet, setArrivedSet] = useState<Set<number>>(new Set());

    // 各页 SmartImage 对象（按页索引登记）：翻页 / 跳页时组装本屏图片对象列表用
    const imageHandlesRef = useRef(new Map<number, SmartImageHandle | null>());

    // 按页收集的图片自然尺寸（经 SmartImage 的 onLoad 加载完成事件携带，size 属性受控回传），
    // 用于检测布局算出的超宽行并缩放渲染
    const [sizes, setSizes] = useState<Map<number, { width: number; height: number }>>(new Map());
    /** onLoad 时机信号：登记该页「图片到达」（行缩放计算的触发输入，与 sizes 区分——
     *  错误页也算「到达」但不贡献宽高比） */
    const handlePageArrive = useCallback((pageIndex: number) => {
      setArrivedSet((prev) => {
        const next = new Set(prev);
        next.add(pageIndex);
        return next;
      });
    }, []);
    /** onLoad：把随加载完成事件携带的该页图片大小写入 sizes（行缩放计算的宽高比输入） */
    const handlePageSize = useCallback((pageIndex: number, s: { width: number; height: number }) => {
      setSizes((prev) => {
        const next = new Map(prev);
        next.set(pageIndex, s);
        return next;
      });
    }, []);
    // 行缩放结果：rowIndex → 缩放高度（px）；非缩放行 = null；未收录 = 该行尚未计算 → 行图片隐藏
    const [rowScale, setRowScale] = useState<Map<number, number | null>>(new Map());

    // 布局代次变化时重置按页事实：这些事实只能由页视图的 onLoad（或 onError）一次性上报，而本屏
    // 页视图随代次整屏重建、各自重新上报——重置与重建必须成对（不重置则残留旧代次的事实；不重建
    // 则页号相同的复用实例不再上报，该行永远未收录 → 行图片隐藏）。渲染期比对代次当场重置
    //（派生自 state 的重置按条件在渲染期调整自身 state，不经 effect 触发级联渲染）
    const [prevGeneration, setPrevGeneration] = useState(generation);
    if (prevGeneration !== generation) {
      setPrevGeneration(generation);
      setArrivedSet(new Set());
      setSizes(new Map());
      setRowScale(new Map());
    }

    // 行缩放计算（防抖 ~150ms）：图片到达（sizes/arrivedSet 变化）触发行重算。
    // 超宽行判定：rowHeight × Σ(w/h) > 容器宽 → 缩放行（高度 = 容器宽 / Σ(w/h)）；否则非缩放行。
    // 该行尚无任何图片到达（onLoad/onError 均未发生）→ 不计算（保持未收录 → 行隐藏）。
    const rowScaleTimerRef = useRef<ReturnType<typeof setTimeout>>();
    useEffect(() => {
      if (rows.length === 0) return;
      clearTimeout(rowScaleTimerRef.current);
      rowScaleTimerRef.current = setTimeout(() => {
        const container = containerRef.current;
        if (!container) return;
        const width = container.clientWidth;
        const height = container.clientHeight;
        if (width <= 0 || height <= 0) return;
        const rowHeight = height / rowCount;
        const next = new Map<number, number | null>();
        rows.forEach((row, rowIndex) => {
          if (row.length === 0) return;
          let sumAspect = 0;
          let arrivedCount = 0;
          for (const pageIndex of row) {
            // onError 计入「该行有图片到达」但不贡献宽高比
            if (arrivedSet.has(pageIndex)) arrivedCount += 1;
            const s = sizes.get(pageIndex);
            if (s && s.height > 0) {
              sumAspect += s.width / s.height;
            }
          }
          // 该行尚无任何图片到达 → 不参与缩放（保持未收录，行图片隐藏）
          if (arrivedCount === 0) return;
          if (rowHeight * sumAspect > width) {
            next.set(rowIndex, width / sumAspect);
          } else {
            next.set(rowIndex, null);
          }
        });
        setRowScale(next);
      }, 150);
      return () => clearTimeout(rowScaleTimerRef.current);
    }, [sizes, arrivedSet, rows, rowCount]);

    const getViewportSize = useCallback(() => {
      if (!containerRef.current) return { width: 0, height: 0 };
      return {
        width: containerRef.current.clientWidth,
        height: containerRef.current.clientHeight,
      };
    }, []);

    // 本屏范围以**当前布局的各页**为准；尚未布局（无屏）时退化为阅读器下发的起始页
    const layoutRange = useMemo(
      (): [number, number] =>
        rows.length > 0
          ? [rows[0]![0]!, rows[rows.length - 1]![rows[rows.length - 1]!.length - 1]!]
          : [initialPage, initialPage],
      [rows, initialPage],
    );

    /** 请求行布局并把结果落成本屏（本屏范围由 `rows` 派生；各页对象经 `getDisplayPages()`
     *  查询）。布局在本地按批量页流计算：布局结果经 `flushSync` 同步提交，故本方法返回时新屏各页
     *  对象已挂载可读；返回值携带新屏事实（页范围 = 本屏首末端，首末屏 = 本屏首末端是否首页 /
     *  末页）。版本锁：响应返回时版本号已被更新的请求递增 → 丢弃旧结果，返回「动作被更新请求
     *  取代」。容器宽高非正或行数非法时跳过请求（本屏不变，就地按本屏范围交出本屏事实）；请求
     *  异常返回「布局计算失败」且不改动本屏——画面仍是原屏，阅读器据此不写页码。批量取页返回
     *  解压任务时等任务结束后以同一起始页 / 方向重算（同一消息对象保持进行中）。每次请求的消息
     *  对象在请求内申请、随本次请求结束（同时并存的多次请求各自成条）；它只被收尾一次——请求
     *  自身按完成 / 失败收尾，或离开本模式时按放弃收尾，两者互斥（在途登记随收尾移除）。 */
    const fetchLayout = useCallback(async (startPage: number, direction: LayoutDirection): Promise<ScreenIntent> => {
      const { width, height } = getViewportSize();
      if (width <= 0 || height <= 0 || rowCount < 1) {
        // 视口或行数不合法跳过布局：本屏不变，就地按本屏范围交出页范围与首末屏
        return {
          ok: true,
          pageRange: { start: layoutRange[0], end: layoutRange[1] },
          isFirst: layoutRange[0] <= 0,
          isEnd: layoutRange[1] >= totalPages - 1,
        };
      }
      const version = ++versionRef.current;
      const t0 = performance.now();
      // 本次请求的消息对象：「进行中」自请求发起起呈现，本实例进行中的请求登记下来供离开时按放弃处置
      const controller = new AbortController();
      const message = messageService.open();
      const inFlight: InFlightLayout = { controller, message };
      inFlightRef.current.add(inFlight);
      message.start(layoutMessageText(startPage, direction));
      try {
        // 页流工厂：卷总页数取本模式 prop，每块页数取设置运行态，signal 取本次请求的中止信号
        const openFeed = (feedStart: number | null, forward: boolean) =>
          new BatchPageFeed(volumeId, totalPages, feedStart, forward, batchSize, controller.signal);
        let layout: { rows: number[][]; accepted: string | null };
        do {
          layout = await calculateRows(openFeed, startPage, direction === 'forward', width, height, rowCount);
          // 缓存未就绪（解压任务）：等任务成功后以同一起始页 / 方向重算（同一 signal 贯穿等待与
          // 重算；任务失败由等待抛出，按下方的请求失败处置）
          if (layout.accepted !== null) {
            await waitForTask(layout.accepted);
            // 等待期间已离开本模式：中止即退出（消息由离开处置收尾）
            if (!activeRef.current || controller.signal.aborted) return { ok: false, reason: 'superseded' };
          }
        } while (layout.accepted !== null);
        // 已离开本模式：结果丢弃（在途请求的收尾由离开处置负责——中断并置失败）
        if (!activeRef.current || controller.signal.aborted) return { ok: false, reason: 'superseded' };
        // 被本实例更新的请求取代：结果丢弃，本次请求的消息按完成收尾
        if (version !== versionRef.current) {
          message.end();
          return { ok: false, reason: 'superseded' };
        }
        // 同步提交：布局结果写入即落地，本方法返回时新屏各页的图片对象已挂载（代次 +1，本屏页
        // 视图整屏重建，旧代次的实例在本次提交中卸载）
        flushSync(() => setScreen((prev) => ({ rows: layout.rows, generation: prev.generation + 1 })));
        message.end();
        // 新屏事实：页范围 = 本屏首末端（布局各页的真实页号端值），首末屏随之判定
        const pages = layout.rows.flat();
        const start = pages[0] ?? startPage;
        const end = pages[pages.length - 1] ?? startPage;
        return {
          ok: true,
          pageRange: { start, end },
          isFirst: start <= 0,
          isEnd: end >= totalPages - 1,
        };
      } catch {
        // 离开本模式（请求已被中断）不算失败：不改本屏，消息由离开处置收尾
        if (!activeRef.current || controller.signal.aborted) return { ok: false, reason: 'superseded' };
        message.failed(LAYOUT_FAILED_DETAIL);
        return { ok: false, reason: 'layout-failed' };
      } finally {
        inFlightRef.current.delete(inFlight);
        useMonitorStore.getState().record('row_fill_layout', performance.now() - t0);
      }
    }, [volumeId, rowCount, batchSize, getViewportSize, totalPages, layoutRange]);

    // 跳页：**一律正向、以目标页为首端起铺**——无条件重新计算布局
    //（不做「目标页已在本屏内即不动作」的短路），也**不做方向自判**：跳页的语义就是
    //「以目标页开始往下铺」，跳到本屏首端之前的页同样以该页起铺（若按「目标页在首端之前 →
    //  反向布局」处理，反向布局会「铺到目标页为止」，新屏就以目标页为**末端**，看起来像往前翻了一屏）。
    // 需要「往回一屏」的是 prevPage，由它自己反向请求（见 useStableHandle）。
    // 返回值即 fetchLayout 交出的新屏事实（尚未布局（无屏）时事实以起始页为端值退化）
    const goToPage = useCallback(async (target: number): Promise<ScreenIntent> => {
      const clamped = Math.max(0, Math.min(target, totalPages - 1));
      return fetchLayout(clamped, 'forward');
    }, [totalPages, fetchLayout]);

    // 行数变化：经阅读器跳页动作（`getReaderService().goToPage`，即阅读器的跳页动作）以本屏
    // 首端重建本屏——换页返回值由阅读器写入会话与进度（页范围、首末屏、进度随新范围落定），
    // 本模式不自行静默重排。以「最近一次已受理的行数」判定变化（阅读器动作内部同样以本屏首端
    // 正向起铺，身份随布局结果更新而变化时不重复起铺）；首屏尚未建立（无布局结果）时不动作，
    // 由调用方随后建立首屏。失败按「保持现场」处理：同步抛出（阅读器不在场）与 Promise 拒绝
    // 都不改本屏、不上抛给渲染
    const appliedRowCountRef = useRef(rowCount);
    useEffect(() => {
      if (appliedRowCountRef.current === rowCount) return;
      appliedRowCountRef.current = rowCount;
      if (rows.length === 0) return;
      try {
        void getReaderService().goToPage(layoutRange[0]).catch(() => {
          // 失败保持现场：本屏不改动，异常不上抛给渲染
        });
      } catch {
        // 失败保持现场：本屏不改动，异常不上抛给渲染
      }
    }, [rowCount, rows, layoutRange]);

    // 本屏各页（按页索引登记）：展示页 = 本布局各行的全部页，展示页与全部页同批
    const displayPages = useCallback(
      (): SmartImageHandle[] =>
        rows
          .flat()
          .map((pageIndex) => imageHandlesRef.current.get(pageIndex))
          .filter((handle): handle is SmartImageHandle => handle != null),
      [rows],
    );

    /** 本模式当前持有的全部页对象：按页索引登记的全部已挂载实例 */
    const allPages = useCallback(
      (): SmartImageHandle[] =>
        [...imageHandlesRef.current.values()].filter(
          (handle): handle is SmartImageHandle => handle != null,
        ),
      [],
    );

    /**
     * 离开本模式：本实例仍在进行的布局计算按「放弃」处置——在途请求中断、其消息置失败并带放弃
     * 原因，不留进行中残留；已自行收尾的请求随收尾移出在途登记，终态后不再改写。
     *
     * 延后一拍执行：开发期模拟卸载（同一实例随即重挂）不得误判为放弃——届时实例已重新挂载，
     * 进行中的计算照常收尾。
     */
    const clearDisplayMode = useCallback(() => {
      activeRef.current = false;
      const inFlight = inFlightRef.current;
      const pending = [...inFlight];
      if (pending.length === 0) return;
      // 延后一拍再定：本实例若已重新进入（开发期模拟卸载）则不算离开——在途计算照常收尾，
      // 不吃掉请求、不把该条盖成放弃态
      setTimeout(() => {
        if (activeRef.current) return;
        // 真离开：中断在途请求（调用方当场拿到中断结果，不留在网络上等），
        // 并在途的那些条按放弃收尾（已自行收尾的不在此列——收尾即移出在途登记）
        for (const entry of pending) {
          if (!inFlight.has(entry)) continue;
          entry.controller.abort();
          entry.message.failed(ABANDON_DETAIL);
        }
        inFlight.clear();
      }, 0);
    }, []);

    /** 进入本模式：受理布局结果（首屏由阅读器随后以 goToPage 起铺布局）。 */
    const initDisplayMode = useCallback(() => {
      activeRef.current = true;
    }, []);

    useStableHandle(ref, () => ({
      getDisplayPages: displayPages,
      getAllPages: allPages,
      // 进入：受理布局结果（首屏由阅读器随后以 goToPage 起铺布局）
      initDisplayMode,
      // 离开：中断在途布局请求（在途计算按放弃收尾）
      clearDisplayMode,
      // 上一页 / 下一页：**不经 goToPage**，各自直接请求布局（方向语义不同，见头注释契约）。
      // prev 用反向布局精确回退上一屏（请求 page = 本屏首端 → 反向铺到其前一页为止）
      prevPage: () => fetchLayout(layoutRange[0], 'backward'),
      nextPage: () => fetchLayout(layoutRange[1] + 1, 'forward'),
      goToPage,
      // 「页面准备完毕」通知：本模式没有新屏初始化动作（播放由用户点击驱动）
      initPage: () => {},
      // 缩放下发：本模式只支持 fit_window（每页尺寸由行布局算出），收到下发不改变呈现
      setZoomMode: () => {},
    }));

    // 行高按容器高 / 行数算出；尚无布局结果时按 0（此时也没有行可渲染）
    const rowHeight = rows.length > 0 ? containerHeight / rowCount : 0;

    return (
      <div className={styles.container} ref={containerRef} data-testid="row-fill-container">
        {rows.map((row, rowIndex) => {
          // 行可见性跟随行缩放状态：rowScale 未收录（该行尚未计算）→ 行图片隐藏
          // （仅隐藏，不卸载 SmartImage，加载/尺寸收集照常进行）；确定后按最终高度一次显示
          const computed = rowScale.has(rowIndex);
          const scaledH = rowScale.get(rowIndex);
          return (
            <div
              key={rowIndex}
              className={styles.row}
              style={{ height: rowHeight, opacity: computed ? undefined : 0 }}
              data-testid="row-fill-row"
              data-row-index={rowIndex}
            >
              {row.map((pageIndex) => {
                // key 含布局代次：换屏（新代次）即重建本屏页视图，页号相同的旧实例不复用
                return (
                  <div
                    key={`${generation}:${pageIndex}`}
                    className={styles.page}
                    style={{
                      width: 'auto',
                      // 已计算：缩放行 scaledH / 非缩放行 100%（撑满行高）；未计算：高度 0（配合行隐藏）
                      height: computed ? (scaledH ?? '100%') : 0,
                      flexShrink: 0,
                    }}
                    data-testid="row-fill-page"
                    data-page={pageIndex}
                  >
                    <SmartImageView
                      ref={(el) => {
                        if (el) imageHandlesRef.current.set(pageIndex, el);
                        else imageHandlesRef.current.delete(pageIndex);
                      }}
                      allowManualPlay
                      labels={pageLabels(volumeId, pageIndex)}
                      src={api.volumes.getPageUrl(volumeId, pageIndex)}
                      onLoad={(s) => {
                        handlePageArrive(pageIndex);
                        handlePageSize(pageIndex, s);
                      }}
                      size={sizes.get(pageIndex) ?? null}
                      onError={() => {
                        setArrivedSet((prev) => {
                          const next = new Set(prev);
                          next.add(pageIndex);
                          return next;
                        });
                      }}
                    />
                  </div>
                );
              })}
            </div>
          );
        })}
      </div>
    );
  },
);

RowFillMode.displayName = 'RowFillMode';

/** 行填充模式声明（由 ./index.ts 登记到阅读器服务层）。 */
export const rowFillMode: ReaderDisplayMode = {
  id: 'row_fill', label: '行填充',
  component: RowFillMode,
  supportedZoomModes: [ZoomMode.FitWindow],
  defaultZoomMode: ZoomMode.FitWindow,
};
