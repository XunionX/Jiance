/**
 * Copyright 2026 Arayuz
 * SPDX-License-Identifier: AGPL-3.0-only
 */

/**
 * 图片本体：一张图片的核心对象——键、加载态、原始字节、图形种类、自然尺寸、当前帧、播放状态、
 * 冻结位、图层表与释放位。
 *
 * 能力：
 * - 加载与种类判定：按地址取字节或接收外部注入的字节，静态 / 动图由字节检测判定
 * - 初始化：取得字节后判定种类并写入自然尺寸（静态图解码字节、动图解码首帧），不依赖视图挂载
 * - 外部字节注入：已有字节时幂等丢弃，加载中注入则中止原加载并改用新字节
 * - 播放控制与帧推进：动图逐帧解码，画到挂接的 canvas
 * - 冻结：定格当前帧、停止推进
 * - 图层承载：外部图层按叠放顺序求值绘制；内部图层（调试层、播放层、工具栏）由本对象写入。
 *   呈现侧统一要求图片已加载且未冻结，各层自身的求值条件照旧
 * - 释放与中断登记：释放时逐个调用已登记的中断函数
 * - 状态订阅：加载态 / 种类 / 播放 / 冻结 / 图层变化时通知订阅方
 *
 * 契约：
 * - labels：条目元数据（通用标签组），构造时深拷贝、生命周期内不变；含义由使用方解释，
 *   不参与加载、种类判定、播放、图层、冻结与释放
 * - src：加载地址，可缺省（有外部字节时不需要），生命周期内恒定；换源由调用方换用另一个本体
 * - 实例标识：取用时生成一次，生命周期内不变
 * - 三组正交状态：加载态（loading / ready / failed）、播放状态（paused / playing）、
 *   图形种类（static / animated；加载中与失败为 null）
 * - 状态转换：新建 → loading + paused + 种类为空；静态路径图片加载完成 → ready + static；
 *   动画路径首帧绘制完成 → ready + animated；加载失败 → failed + paused
 * - 初始化：取得字节后完成种类判定与自然尺寸写入（静态图解码字节、动图解码首帧），并兑现初始化
 *   等待者；与视图挂载无关。失败按现有失败路径落定，并以错误拒绝初始化等待者
 * - 加载完成与加载失败都经等待接口与状态变化表达：加载失败以错误拒绝加载与初始化等待者
 * - 初始化等待与显示等待相互独立：初始化等待在尺寸写入后兑现、失败或释放时以错误拒绝，可重复
 *   调用；显示等待的语义不变
 * - play / pause 只写播放状态：play 是唯一的起播入口，起播条件（已就绪 + 动图 + 已挂接
 *   canvas + 未冻结）在 play 内一次判定，条件不齐的指令直接作废——不置状态、不排队，加载完成
 *   与挂接 canvas 都不自动起播
 * - 停止在下一个帧检查点生效：暂停、冻结、解除挂接与释放都不等待播放链收尾（只改播放状态），
 *   播放链在下一个帧检查点退出——最多多推进一帧，该开销可接受
 * - 播放链代次递增：暂停后立刻播放时旧链凭代次在下一个帧检查点退出，不与新链并存
 * - 冻结位出场即为真：冻结期间除 unfreeze 外的命令一律不生效、不报错；freeze / unfreeze 幂等，
 *   解除冻结不恢复播放
 * - 挂接只挂接：解除挂接即冻结（没有呈现面即不推进、不呈现图层），重新挂接只补画当前帧——
 *   不起播、不解冻
 * - 时间一律取有效时间轴：帧推进时刻、等待时长与调试帧间隔同源，页面不可见的时间段不推进
 * - 图层：外部图层由写入方登记，本对象只负责排序 / 求值 / 供订阅方绘制；同 id 不允许重复
 *   登记（再次登记报错，既有图层不受影响），新 id 登记即默认显示；开关声明与生成器由
 *   写入方经交回的图层对象写入
 * - 内部图层只是没有外部图层服务：不进外部图层表的查询与写命令，其余构成、求值与命中与
 *   外部图层同一套规则；内部图层的增删改不对外生效
 * - 呈现门：图层呈现统一要求图片已加载且未冻结——加载中、加载失败与冻结期间不呈现任何图层；
 *   各层自身的求值条件照旧，门在求值之外另设
 * - 播放层：内部图层，命中层不随播放状态消失——求值 = 已就绪动图（未冻结照旧并入求值）；
 *   承载播放按钮与进度条：按钮的显示与点击能力由「允许手动播放」开关绑定（只在暂停且允许时
 *   呈现，不允许时点击由本层消费且无动作），进度条常显、帧推进时直写呈现（不触发重渲染）
 * - 工具栏：内部图层，开关由本对象持有（默认关闭、运行期状态不落盘），求值 = 开关开启且未冻结
 * - 释放：先冻结（停播放、停呈现），再丢弃本体资源——置已释放 → 逐个调用登记的中断函数 →
 *   清空登记与图层表 → 关闭解码器与未绘制首帧、撤销静态地址、清空监听、兑现残留的加载与播完等待者
 * - 释放后登记抛错、图层写命令不生效、图层查询返回无，播放与冻结命令不生效；不再有新通知
 */
import type { ReactNode } from 'react';
import { detectImageFormat, isAnimatedImage } from '@/lib/animatedImage';
import { waitForTask } from '@/lib/taskPolling';
import { now as timelineNow } from '@/lib/timeline';
import { Layer } from './layers';

/** 加载状态。 */
export type LoadState = 'loading' | 'ready' | 'failed';

/** 播放状态。 */
export type PlayerState = 'paused' | 'playing';

/** 图形种类（字节检测结果）；加载中与失败为 null。 */
export type ImageKind = 'static' | 'animated';

/** 自然尺寸（像素）。 */
export interface ImageSize {
  width: number;
  height: number;
}

/** 单条标签：键与值；键为字符串，值不限定类型，比较时键与值都按严格相等（原始值按值、对象按引用）。 */
export interface Label {
  key: string;
  value: unknown;
}

/** 标签组：键值对对象列表，图片本体的保管元数据（含义由使用方解释；数目任意，可为空）。 */
export type Labels = ReadonlyArray<Label>;

/** 动图的调试指标：当前帧的采集结果。 */
export interface DebugMetrics {
  /** 当前帧 decode 的实际用时（毫秒） */
  decodeMs: number;
  /** 相邻两次帧推进的实际间隔（毫秒） */
  intervalMs: number;
  /** 当前帧号（0 起） */
  frameIndex: number;
  /** 总帧数 */
  frameCount: number;
  /** 当前帧的内嵌时长（毫秒） */
  durationMs: number;
  /** 播放状态 */
  playing: boolean;
}

/** 视图挂接：内部图层的呈现节点与调试指标、播放进度的落点。 */
export interface SmartImageBinding {
  /** 调试层节点 */
  renderDebugLayer: () => ReactNode;
  /** 播放层节点 */
  renderPlayLayer: () => ReactNode;
  /** 工具栏节点 */
  renderToolbarLayer: () => ReactNode;
  /** 刷新调试指标的呈现（帧推进与播放状态变化时调用，不进入订阅通知） */
  flushDebugMetrics: () => void;
  /** 刷新播放进度的呈现（帧推进时调用，不进入订阅通知） */
  flushPlayProgress: (progress: number) => void;
}

/**
 * 图片控制句柄（调用方经 ref 持有）；实例生命周期内 src 不变，
 * 换源由调用方换用另一个本体。
 * 除播放指令外还暴露本图的属性事实（属性访问时读取当前值），供上层按需读取；
 * 事实访问均不产生加载副作用。
 */
export interface SmartImageHandle {
  /** 播放指令（异步）：置播放状态为 playing 并从当前帧启动播放链（首次 = 从首帧开始），不受
   *  上一条链的收尾左右；起播条件（已就绪、动图、已挂接 canvas、未冻结）不齐时指令直接作废——
   *  不置播放状态、不排队，之后加载完成或挂接 canvas 也不会自动起播；重复调用已在播放时不打断；
   *  静态图指令作废；冻结期间 no-op */
  play(): Promise<void>;
  /** 暂停指令（同步）：置播放状态为 paused——不在暂停内等待播放链收尾、不清定时器；播放链在
   *  下一个帧检查点退出，最多多推进一帧（该开销可接受）。画面停在当前帧，不回到首帧、不重绘；
   *  静态图 no-op；冻结期间 no-op */
  pause(): void;
  /** 冻结指令（同步）：暂停（与暂停同一时机——播放链在下一个帧检查点退出，最多多推进一帧）并置
   *  内部冻结位；图层声明值不改写——冻结期间各图层的 `enabled()` 求值即返回假，故画面定格且不画
   *  任何图层。本体出场即冻结，故已冻结时重复调用无额外效果（幂等）。解除冻结不恢复播放——之后
   *  是否播放由调用方重新发指令决定 */
  freeze(): void;
  /** 解除冻结（同步）：只清冻结位——图层按冻结前的声明值恢复绘制，播放状态保持冻结时的暂停值。
   *  重复调用幂等（未冻结时无副作用）——调用方可对同一批对象无条件解冻，不必区分它此前是否
   *  被冻结过。本体出场即冻结，故新本体必由调用方解冻后才进入正常显示 */
  unfreeze(): void;
  /** 工具栏开关命令（同步）：写入本图工具栏层的开关声明——工具栏层是内部图层，求值 = 开关
   *  开启且未冻结；呈现另需图片已加载且未冻结（统一呈现门）。默认关闭；与当前相同不生效
   *  （幂等）；冻结期间 no-op；运行期状态，不落盘 */
  setToolbarEnabled(enabled: boolean): void;
  /** 外部图层（内部图层不暴露），按 z 升序（同 z 按 id 字典序，保证同一组图层的顺序稳定）；
   *  已释放后返回空 */
  listLayers(): Layer[];
  /** 按 id 取外部图层；不存在、为内部图层 id 或已释放后为 null */
  getLayer(id: string): Layer | null;
  /** 登记图层并交回该图层对象：标识不存在则新建（默认显示、无 status、无生成器），标识已存在
   *  时抛错且既有图层不受影响；内部图层标识的登记不生效，交回一个未登记的图层对象；冻结期间
   *  与已释放后同样不生效、交回未登记的对象 */
  addLayer(id: string, z: number): Layer;
  /** 删除图层：内部图层 id no-op；冻结期间与已释放后 no-op */
  deleteLayer(id: string): void;
  /** 登记中断函数：本体被淘汰释放时依次调用全部已登记的中断函数；返回登记标识。
   *  已释放时登记抛错（本体已释放，登记不被接受） */
  onRelease(handler: () => void): number;
  /** 注销一次登记：注销后该中断函数不再被调用；标识不存在无效果 */
  unregister(registration: number): void;
  /** 等本图加载落定：已就绪与已释放本体立即兑现；加载失败以错误拒绝。可重复调用，访问不产生
   *  加载副作用 */
  waitLoaded(): Promise<void>;
  /** 等本图初始化结束（字节就绪、种类判定与自然尺寸写入）：已结束立即兑现；加载失败或已释放
   *  以错误拒绝。可重复调用，访问不产生加载副作用 */
  waitInitialized(): Promise<void>;
  /** 保管元数据（通用标签组）：构造时深拷贝，实例生命周期内不变；含义由使用方解释，
   *  不参与本图的内容判定 */
  readonly labels: Labels;
  /** 实例标识：取用时生成的随机值，实例生命周期内不变 */
  readonly instanceId: string;
  /** 图形种类（字节检测结果）：`static` / `animated`；加载中、失败为 null */
  readonly kind: ImageKind | null;
  /** 加载状态：`loading` / `ready` / `failed` */
  readonly loadState: LoadState;
  /** 图片原始字节（通用图片事实，与任何业务无关）：加载完成后为取得的原始字节（联网取得或
   *  外部注入），加载中、失败或非图片内容时为 null。只读事实——属性访问时读取当前值，访问
   *  不产生任何加载副作用（不触发加载、不等待加载完成）；实例生命周期内 src 恒定，故字节在
   *  加载完成后即定型 */
  readonly bytes: Uint8Array | null;
  /** 等「本图一轮播完」（动画帧号回绕到 0）一次——播放完毕由本对象自报：
   *  已就绪动图在下一个回绕点兑现（无论此刻是否在播放，故对「过渡期结束后才起播」的
   *  调用方也成立）；静态图、已释放与未挂接 canvas 的本体无可等待的播放，立即兑现 */
  waitPlayFinished: () => Promise<void>;
}

const DEFAULT_FRAME_DURATION_US = 100_000; // 100ms，解码无 duration 时的兜底帧时长

// ---- 图层 ----
/** 内部图层标识：由图片本体自己写入，外部命令对其 no-op */
const DEBUG_LAYER_ID = 'debug';
const PLAY_LAYER_ID = 'play';
const TOOLBAR_LAYER_ID = 'toolbar';
/** 内部图层标识集合：对外查询不可见，外部写命令对其不生效 */
export const INTERNAL_LAYER_IDS: ReadonlySet<string> = new Set([
  DEBUG_LAYER_ID,
  PLAY_LAYER_ID,
  TOOLBAR_LAYER_ID,
]);
/** 内部图层的叠放顺序：调试层在下，播放层居中，工具栏在全部图层之上 */
const PLAY_LAYER_Z = 35;
const DEBUG_LAYER_Z = 30;
const TOOLBAR_LAYER_Z = 40;

/** 图层排序的唯一入口：z 升序，同 z 按 id 字典序（同一组图层的绘制顺序稳定） */
const sortLayers = (layers: Map<string, Layer>): Layer[] =>
  [...layers.values()].sort((a, b) => {
    if (a.z !== b.z) return a.z - b.z;
    if (a.id === b.id) return 0;
    return a.id < b.id ? -1 : 1;
  });

/** 帧间隔（µs）的唯一决策入口：播放速度策略在本函数收敛，调度一律经它取帧间隔。
 *  当前无播放速度设置，返回帧内嵌 duration（原速）。 */
const frameIntervalUs = (durationUs: number): number => {
  return Math.max(1, durationUs);
};

/** 生成实例标识：取用时生成一次的随机值；`crypto.randomUUID()` 不可用时回退随机字符串。 */
const createInstanceId = (): string => {
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
    return crypto.randomUUID();
  }
  return `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;
};

/** 登记标识自增源：全局唯一，本体被释放后旧标识不复用 */
let nextRegistrationId = 0;

export class SmartImage implements SmartImageHandle {
  readonly labels: Labels;
  readonly src: string;
  readonly instanceId: string;

  // ---- 对外状态 ----
  private kindValue: ImageKind | null = null;
  private loadStateValue: LoadState = 'loading';
  private playerStateValue: PlayerState = 'paused';
  /** 冻结位：出场即冻结——新本体一出现即定格，只有 unfreeze 能解 */
  private frozenValue = true;
  private bytesValue: Uint8Array | null = null;
  private naturalSizeValue: ImageSize | null = null;
  /** 静态路径的字节地址（`<img>` 取用）；动图路径与加载中为 null */
  private objectUrlValue: string | null = null;
  private releasedValue = false;

  // ---- 图层与登记 ----
  /** 图层表：图层标识 → 图层；外部图层由写入方登记，内部图层由本对象写入 */
  private readonly layers = new Map<string, Layer>();
  /** 中断登记：登记标识 → 中断函数；释放时逐个调用 */
  private readonly releaseHandlers = new Map<number, () => void>();
  /** 状态订阅方：状态变化时逐个通知 */
  private readonly listeners = new Set<() => void>();

  // ---- 调试 ----
  private debugEnabled = false;
  /** 工具栏开关：内部图层「工具栏」的求值条件之一；默认关闭，运行期状态、不落盘 */
  private toolbarEnabledValue = false;
  private readonly debugMetricsValue: DebugMetrics = {
    decodeMs: 0,
    intervalMs: 0,
    frameIndex: 0,
    frameCount: 0,
    durationMs: 0,
    playing: false,
  };
  private lastFrameAt = timelineNow();

  // ---- 视图挂接（内部图层节点与调试指标、播放进度落点） ----
  /** 「允许手动播放」开关：宿主声明（默认不允许）；只绑定播放层内播放按钮的显示与点击能力，
   *  不参与播放层的求值 */
  private manualPlayAllowedValue = false;
  private binding: SmartImageBinding | null = null;
  private canvas: HTMLCanvasElement | null = null;

  // ---- 解码与播放链运行态 ----
  private decoder: ImageDecoder | null = null;
  private frameCount = 0;
  /** 下一帧要显示的帧号（加载路径解码首帧后指向 1） */
  private frameIndex = 0;
  /** 待绘制首帧：canvas 挂接后绘制（挂接前绘制会因 canvas 为空丢失首帧） */
  private pendingFrame: VideoFrame | null = null;
  /** 播放链代次：每次起播自增——暂停后立刻起播时旧链凭它放弃收尾，不与新链并存 */
  private playToken = 0;
  /** 单轮循环进度 0..1：帧推进时按已绘帧数更新并直写播放层呈现（回绕归 0），暂停即停在
   *  当前值；供视图在播放层挂载时补写一次 */
  private playProgressValue = 0;

  // ---- 等待者 ----
  private loadWaiters: Array<{ resolve: () => void; reject: (error: Error) => void }> = [];
  /** 初始化等待者：尺寸写入时兑现，失败或释放时以错误拒绝（各只落定一次） */
  private initWaiters: Array<{ resolve: () => void; reject: (error: Error) => void }> = [];
  private playFinishedWaiters: Array<() => void> = [];
  private abortController: AbortController | null = null;

  constructor(labels: Labels, src?: string, bytes?: Uint8Array) {
    // 深拷贝标签组：调用方之后修改入参数组或其中任一项都不影响本体
    this.labels = labels.map((label) => ({ ...label }));
    // 地址可缺省：有外部字节时不需要地址，缺省记空串（不联网加载）
    this.src = src ?? '';
    this.instanceId = createInstanceId();
    // 内部图层与本对象同生：与外部图层用同一图层对象承载，生成器在呈现时经视图挂接取节点，
    // 求值读本对象状态
    const debugLayer = new Layer(DEBUG_LAYER_ID, DEBUG_LAYER_Z, () => this.notify());
    debugLayer.setRender(() => this.binding?.renderDebugLayer() ?? null);
    // 调试层：调试开关开启且未冻结（静态图与动图同一判定；是否呈现另受统一呈现门约束）
    debugLayer.enabled = () => this.debugEnabled && !this.frozenValue;
    this.layers.set(DEBUG_LAYER_ID, debugLayer);
    const playLayer = new Layer(PLAY_LAYER_ID, PLAY_LAYER_Z, () => this.notify());
    playLayer.setRender(() => this.binding?.renderPlayLayer() ?? null);
    // 播放层：命中层不随播放状态消失——已就绪动图且未冻结即存在，不受「允许手动播放」影响；
    // 层内承载播放按钮与进度条（按钮的显示与点击能力由开关绑定、进度条常显，呈现侧决定）
    playLayer.enabled = () =>
      this.kindValue === 'animated' &&
      this.loadStateValue === 'ready' &&
      !this.frozenValue;
    this.layers.set(PLAY_LAYER_ID, playLayer);
    const toolbarLayer = new Layer(TOOLBAR_LAYER_ID, TOOLBAR_LAYER_Z, () => this.notify());
    toolbarLayer.setRender(() => this.binding?.renderToolbarLayer() ?? null);
    // 工具栏：开关开启且未冻结——本层求值不看加载状态与图形种类；呈现侧另有统一门
    // （图片已加载且未冻结）
    toolbarLayer.enabled = () => this.toolbarEnabledValue && !this.frozenValue;
    this.layers.set(TOOLBAR_LAYER_ID, toolbarLayer);
    void this.load(bytes);
  }

  // ---- 事实读取 ----

  get kind(): ImageKind | null {
    return this.kindValue;
  }

  get loadState(): LoadState {
    return this.loadStateValue;
  }

  get playerState(): PlayerState {
    return this.playerStateValue;
  }

  get frozen(): boolean {
    return this.frozenValue;
  }

  get bytes(): Uint8Array | null {
    return this.bytesValue;
  }

  get naturalSize(): ImageSize | null {
    return this.naturalSizeValue;
  }

  get objectUrl(): string | null {
    return this.objectUrlValue;
  }

  get released(): boolean {
    return this.releasedValue;
  }

  /** 调试指标当前值：供视图在调试层挂载时补写一次呈现 */
  get debugMetrics(): Readonly<DebugMetrics> {
    return this.debugMetricsValue;
  }

  /** 单轮循环进度当前值（0..1）：供视图在播放层挂载时补写一次呈现 */
  get playProgress(): number {
    return this.playProgressValue;
  }

  /** 「允许手动播放」开关当前值（宿主声明）：供播放层呈现读取——绑定播放按钮的显示与点击 */
  get manualPlayAllowed(): boolean {
    return this.manualPlayAllowedValue;
  }

  // ---- 订阅 ----

  /** 订阅状态变化；返回退订函数。已释放本体不再产生新通知 */
  subscribe(listener: () => void): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  // ---- 视图挂接 ----

  /**
   * 挂接 canvas：挂接后动图帧画到该 canvas 上；有待绘制首帧时当场绘制并置就绪，已就绪时补画
   * 当前帧。
   *
   * 挂接只挂接：不起播、不解冻——是否播放由调用方另行下发播放指令。
   */
  attachCanvas(canvas: HTMLCanvasElement): void {
    if (this.releasedValue) return;
    this.canvas = canvas;
    const pending = this.pendingFrame;
    if (pending !== null) {
      this.pendingFrame = null;
      this.drawFrame(pending, canvas);
      pending.close();
      this.naturalSizeValue = { width: canvas.width, height: canvas.height };
      if (this.loadStateValue === 'loading') {
        this.loadStateValue = 'ready';
        this.settleLoadWaiters(null);
        this.notify();
      }
    } else {
      void this.repaint(canvas);
    }
  }

  /**
   * 解除 canvas 挂接：画面停在当前帧并冻结本图——没有呈现面即不推进帧、不呈现图层；播放链在
   * 下一个帧检查点退出。
   *
   * 只有解除自己当前的 canvas 才生效；残留的「一轮播完」等待者一并兑现（已无可等待的播放）。
   * 不自动解冻：重新挂接只补画当前帧，是否显示与播放由调用方重新下发指令决定。
   */
  detachCanvas(canvas: HTMLCanvasElement): void {
    if (this.canvas !== canvas) return;
    this.canvas = null;
    this.freeze();
    this.flushPlayFinished();
  }

  /** 挂接内部图层的节点生成与调试指标落点；传 null 表示视图已脱离 */
  bindView(binding: SmartImageBinding | null): void {
    this.binding = binding;
    if (binding !== null) this.notify();
  }

  /** 写调试开关：开启时采集指标并呈现调试层，关闭时零开销 */
  setDebugEnabled(enabled: boolean): void {
    if (this.debugEnabled === enabled) return;
    this.debugEnabled = enabled;
    if (enabled) this.binding?.flushDebugMetrics();
    this.notify();
  }

  /** 写「允许手动播放」开关：只绑定播放层内播放按钮的显示与点击能力（不参与层的求值——
   *  已就绪动图即呈现与命中）；开关值经 getter 供呈现读取 */
  setManualPlayAllowed(allowed: boolean): void {
    if (this.manualPlayAllowedValue === allowed) return;
    this.manualPlayAllowedValue = allowed;
    this.notify();
  }

  /** 写工具栏开关：工具栏层是内部图层，求值 = 开关开启且未冻结；呈现另需图片已加载且未冻结；
   *  与当前相同不生效；冻结期间不生效 */
  setToolbarEnabled(enabled: boolean): void {
    if (this.releasedValue || this.frozenValue) return;
    if (this.toolbarEnabledValue === enabled) return;
    this.toolbarEnabledValue = enabled;
    this.notify();
  }

  // ---- 静态路径的加载落定（由呈现静态图的调用方回报） ----

  /** 静态图加载完成：写入自然尺寸并置就绪；非静态路径或已落定时不生效 */
  reportStaticLoaded(size: ImageSize): void {
    if (this.releasedValue || this.kindValue !== 'static' || this.loadStateValue !== 'loading') return;
    this.naturalSizeValue = size;
    this.loadStateValue = 'ready';
    this.settleLoadWaiters(null);
    this.notify();
  }

  /** 静态图加载失败：置失败并拒绝加载等待者；非静态路径或已落定时不生效 */
  reportStaticFailed(): void {
    if (this.releasedValue || this.kindValue !== 'static' || this.loadStateValue !== 'loading') return;
    this.fail();
  }

  // ---- 播放指令 ----

  async play(): Promise<void> {
    if (this.releasedValue || this.frozenValue) return;
    if (this.playerStateValue === 'playing') return;
    const decoder = this.decoder;
    // 起播条件不齐（未就绪 / 非动图 / 无 canvas）：指令作废——不置状态、不排队，之后条件齐备
    // 也不自动起播
    if (this.loadStateValue !== 'ready' || this.kindValue !== 'animated' || decoder === null) return;
    if (this.canvas === null) return;
    // 指令落地：置播放状态与代次
    this.playerStateValue = 'playing';
    const token = ++this.playToken;
    this.refreshDebugPlayState();
    this.notify();
    // 起播整点 = 当前有效时刻，首轮立即推进
    let frameAt = timelineNow();
    while (this.playerStateValue === 'playing' && this.playToken === token) {
      // 等到推进时刻（定时器只存在于本次等待内）：有效时间在页面不可见期间不推进
      await new Promise<void>((resolve) => {
        window.setTimeout(resolve, Math.max(1, frameAt - timelineNow()));
      });

      // 调试采集（仅开关开启时）：帧间隔 = 距上次帧推进的实际间隔；t0 为 decode 计时起点
      const debug = this.debugEnabled;
      const t0 = debug ? timelineNow() : 0;
      if (debug) {
        this.debugMetricsValue.intervalMs = t0 - this.lastFrameAt;
        this.lastFrameAt = t0;
      }

      // 取「下一帧」帧号（frameIndex = 下一帧要显示的帧号）；到达帧尾回绕到 0——
      // 一轮循环结束：兑现「本图播完一轮」的等待者
      if (this.frameIndex >= this.frameCount) {
        this.frameIndex = 0;
        // 播放层进度直写：回绕归 0，直写不触发重渲染
        this.writePlayProgress(0);
        this.flushPlayFinished();
      }

      let durationUs = DEFAULT_FRAME_DURATION_US;
      let image: VideoFrame | null = null;
      try {
        // 现场解码：解码耗时自然计入本次推进（减速不丢帧）
        const result = await decoder.decode({ frameIndex: this.frameIndex });
        image = result.image;
        durationUs = result.image.duration ?? DEFAULT_FRAME_DURATION_US;
      } catch {
        // 单帧解码失败：跳过该帧继续播放（不终止循环；decode reject 无结果帧，无泄漏；
        // 帧号在下方统一推进 = 跳过失败帧）
      }
      // 解码后不再检查停止条件：结果按画布是否存在决定绘制或丢弃，停止在下一个帧检查点生效
      if (image !== null) {
        const canvas = this.canvas;
        if (canvas !== null) this.drawFrame(image, canvas);
        // 画完即弃：现场解码不缓存，立即 close 防 VideoFrame 泄漏
        image.close();
        // 播放层进度直写：按已绘帧数计，直写不触发重渲染
        this.writePlayProgress((this.frameIndex + 1) / this.frameCount);
      }

      if (debug) {
        // 采集本帧指标并交给调试层：解码耗时（decode 实际用时）、本次解码帧号/总帧数、
        // 帧时长（µs → ms）、播放状态
        this.debugMetricsValue.decodeMs = timelineNow() - t0;
        this.debugMetricsValue.frameIndex = this.frameIndex;
        this.debugMetricsValue.frameCount = this.frameCount;
        this.debugMetricsValue.durationMs = durationUs / 1000;
        this.debugMetricsValue.playing = this.playerStateValue === 'playing';
        this.binding?.flushDebugMetrics();
      }

      this.frameIndex += 1; // 指向下一帧（失败帧同样跳过）
      // 按帧时长累加固定间隔：正常播放的帧间隔就是这个值，不随累计误差漂移
      frameAt += frameIntervalUs(durationUs) / 1000;
    }
  }

  pause(): void {
    if (this.releasedValue || this.frozenValue) return;
    if (this.playerStateValue === 'paused') return;
    // 只改播放状态：播放链在下一个帧检查点退出——不等待链收尾、不清定时器
    this.playerStateValue = 'paused';
    this.refreshDebugPlayState();
    this.notify();
  }

  freeze(): void {
    if (this.releasedValue || this.frozenValue) return;
    this.pause();
    this.frozenValue = true;
    this.notify();
  }

  unfreeze(): void {
    if (this.releasedValue || !this.frozenValue) return;
    this.frozenValue = false;
    this.notify();
  }

  // ---- 等待 ----

  waitLoaded(): Promise<void> {
    if (this.releasedValue || this.loadStateValue === 'ready') return Promise.resolve();
    if (this.loadStateValue === 'failed') return Promise.reject(new Error('图片加载失败'));
    return new Promise<void>((resolve, reject) => {
      this.loadWaiters.push({ resolve, reject });
    });
  }

  waitInitialized(): Promise<void> {
    if (this.releasedValue) return Promise.reject(new Error('图片已释放'));
    if (this.loadStateValue === 'failed') return Promise.reject(new Error('图片加载失败'));
    if (this.naturalSizeValue !== null) return Promise.resolve();
    return new Promise<void>((resolve, reject) => {
      this.initWaiters.push({ resolve, reject });
    });
  }

  waitPlayFinished(): Promise<void> {
    if (this.releasedValue || this.kindValue !== 'animated' || this.canvas === null) {
      return Promise.resolve();
    }
    return new Promise<void>((resolve) => {
      this.playFinishedWaiters.push(resolve);
    });
  }

  // ---- 图层指令 ----

  /** 全部图层的呈现顺序（含内部图层）：z 升序、同 z 按标识；已释放后返回空 */
  orderedLayers(): Layer[] {
    return this.releasedValue ? [] : sortLayers(this.layers);
  }

  listLayers(): Layer[] {
    if (this.releasedValue) return [];
    return sortLayers(this.layers).filter((layer) => !INTERNAL_LAYER_IDS.has(layer.id));
  }

  getLayer(id: string): Layer | null {
    if (this.releasedValue || INTERNAL_LAYER_IDS.has(id)) return null;
    return this.layers.get(id) ?? null;
  }

  addLayer(id: string, z: number): Layer {
    // 内部图层标识、冻结期间与已释放后：不登记，交回一个未登记的对象（其写入不落到本图）
    if (this.releasedValue || this.frozenValue || INTERNAL_LAYER_IDS.has(id)) {
      return new Layer(id, z);
    }
    // 同标识不允许重复添加：报错，既有图层不受影响
    if (this.layers.has(id)) throw new Error('图层已存在');
    const layer = new Layer(id, z, () => this.notify());
    // 求值由本对象维护：外部图层 = 自身开关声明且未冻结
    layer.enabled = () => layer.visible && !this.frozenValue;
    this.layers.set(id, layer);
    this.notify();
    return layer;
  }

  deleteLayer(id: string): void {
    if (this.releasedValue || this.frozenValue) return;
    if (INTERNAL_LAYER_IDS.has(id)) return;
    if (!this.layers.delete(id)) return;
    this.notify();
  }

  // ---- 释放 ----

  onRelease(handler: () => void): number {
    if (this.releasedValue) throw new Error('图片已释放');
    const registration = ++nextRegistrationId;
    this.releaseHandlers.set(registration, handler);
    return registration;
  }

  unregister(registration: number): void {
    this.releaseHandlers.delete(registration);
  }

  /**
   * 释放 = 先冻结（停播放、停呈现），再丢弃本体资源：置已释放 → 逐个调用已登记的中断函数 →
   * 清空登记与图层表 → 关闭解码器与未绘制首帧、撤销静态地址、清空监听、兑现残留的加载与播完等待者，
   * 并以错误拒绝初始化等待者。
   *
   * 同一本体重复调用无额外效果。
   */
  dispose(): void {
    if (this.releasedValue) return;
    this.freeze();
    this.releasedValue = true;
    for (const handler of [...this.releaseHandlers.values()]) handler();
    this.releaseHandlers.clear();
    this.layers.clear();
    // 在途加载先中止：否则加载完成后仍会建解码器、造静态地址，释放也拦不住
    if (this.abortController !== null) {
      this.abortController.abort();
      this.abortController = null;
    }
    if (this.decoder !== null) {
      this.decoder.close();
      this.decoder = null;
    }
    if (this.pendingFrame !== null) {
      this.pendingFrame.close();
      this.pendingFrame = null;
    }
    if (this.objectUrlValue !== null) {
      URL.revokeObjectURL(this.objectUrlValue);
      this.objectUrlValue = null;
    }
    this.listeners.clear();
    this.settleLoadWaiters(null);
    this.settleInitWaiters(new Error('图片已释放'));
    this.flushPlayFinished();
  }

  // ---- 内部：状态通知 ----

  private notify(): void {
    for (const listener of [...this.listeners]) listener();
  }

  private refreshDebugPlayState(): void {
    if (!this.debugEnabled) return;
    this.debugMetricsValue.playing = this.playerStateValue === 'playing';
    this.binding?.flushDebugMetrics();
  }

  /** 直写播放层进度呈现：帧推进时调用——只记当前值并直写呈现（不进组件渲染状态、不通知、
   *  不触发重渲染）；暂停时无写入即停在当前值，播放层挂载时由视图补写当前值 */
  private writePlayProgress(value: number): void {
    this.playProgressValue = value;
    this.binding?.flushPlayProgress(value);
  }

  private settleLoadWaiters(error: Error | null): void {
    const waiters = this.loadWaiters;
    if (waiters.length === 0) return;
    this.loadWaiters = [];
    for (const waiter of waiters) {
      if (error === null) waiter.resolve();
      else waiter.reject(error);
    }
  }

  private settleInitWaiters(error: Error | null): void {
    const waiters = this.initWaiters;
    if (waiters.length === 0) return;
    this.initWaiters = [];
    for (const waiter of waiters) {
      if (error === null) waiter.resolve();
      else waiter.reject(error);
    }
  }

  private flushPlayFinished(): void {
    const waiters = this.playFinishedWaiters;
    if (waiters.length === 0) return;
    this.playFinishedWaiters = [];
    for (const resolve of waiters) resolve();
  }

  // ---- 外部字节注入 ----

  /**
   * 注入外部字节：已有字节、已失败或已释放时无效果（丢弃本次字节，不复活）；正在按地址加载时
   * 中止该加载并改用本次字节完成初始化。幂等。
   */
  adoptBytes(bytes: Uint8Array): void {
    if (this.releasedValue || this.loadStateValue === 'failed' || this.bytesValue !== null) return;
    if (this.abortController !== null) {
      this.abortController.abort();
      this.abortController = null;
    }
    void this.load(bytes);
  }

  // ---- 内部：加载 ----

  /**
   * 加载并初始化：字节来源为外部注入（`externalBytes`）或地址获取；取得字节后判定种类并完成
   * 初始化（写入自然尺寸、兑现初始化等待者）。
   *
   * 无字节且无地址时立即落失败态、不请求网络；有外部字节时不联网加载。
   */
  private async load(externalBytes?: Uint8Array): Promise<void> {
    const controller = new AbortController();
    this.abortController = controller;
    try {
      let bytes: Uint8Array;
      if (externalBytes !== undefined) {
        bytes = externalBytes;
      } else {
        // 无地址：加载立即落失败态（可观测，不请求网络）
        if (this.src === '') {
          this.fail();
          return;
        }
        let response = await fetch(this.src, { signal: controller.signal });
        // 缓存未就绪（202，携带解压任务 id）：等任务成功后重新取图，任务失败由等待抛出
        while (response.status === 202) {
          const { task_id } = (await response.json()) as { task_id: string };
          await waitForTask(task_id);
          // 等待期间被释放或注入字节：中止即退出
          if (controller.signal.aborted) return;
          response = await fetch(this.src, { signal: controller.signal });
        }
        if (!response.ok) throw new Error(`图片加载失败: ${response.status}`);
        const buffer = await response.arrayBuffer();
        if (controller.signal.aborted) return;
        bytes = new Uint8Array(buffer);
      }
      if (controller.signal.aborted) return;
      this.bytesValue = bytes;

      if (!isAnimatedImage(bytes)) {
        // 静态路径：交出字节地址；自然尺寸由本体自行解码，不依赖视图 <img> 回报
        this.objectUrlValue = URL.createObjectURL(new Blob([bytes.slice()]));
        this.kindValue = 'static';
        this.notify();
        const element = new Image();
        element.src = this.objectUrlValue;
        await element.decode();
        if (controller.signal.aborted || this.loadStateValue === 'failed') return;
        this.naturalSizeValue = { width: element.naturalWidth, height: element.naturalHeight };
        this.settleInitWaiters(null);
        this.notify();
        return;
      }

      // 动图路径：解码器 + 首帧；尺寸取首帧位图，显示就绪仍在首帧绘制完成时
      const type = detectImageFormat(bytes) === 'webp' ? 'image/webp' : 'image/gif';
      this.decoder = new ImageDecoder({ type, data: bytes });
      await this.decoder.tracks.ready;
      if (controller.signal.aborted) return;

      const track = this.decoder.tracks.selectedTrack;
      if (track === null || track.frameCount <= 0) {
        throw new Error('动图帧信息解析失败');
      }
      this.frameCount = track.frameCount;

      // 解码首帧（暂停态：只解码第 1 帧，不启动播放链）
      const first = await this.decoder.decode({ frameIndex: 0 });
      if (controller.signal.aborted) {
        first.image.close();
        return;
      }
      this.pendingFrame = first.image;
      // 帧号语义：frameIndex = 下一帧要显示的帧号——帧 0 将由挂接 canvas 时绘制，指向帧 1
      this.frameIndex = 1;
      this.kindValue = 'animated';
      this.naturalSizeValue = { width: first.image.displayWidth, height: first.image.displayHeight };
      this.settleInitWaiters(null);
      this.notify();
    } catch {
      if (controller.signal.aborted) return; // 释放或注入字节时的中止：静默退出
      if (this.loadStateValue === 'failed') return; // 视图已回报失败：不重复落定
      this.fail();
    }
  }

  private fail(): void {
    if (this.decoder !== null) {
      this.decoder.close();
      this.decoder = null;
    }
    this.abortController = null;
    this.settleLoadWaiters(new Error('图片加载失败'));
    this.settleInitWaiters(new Error('图片加载失败'));
    this.loadStateValue = 'failed';
    this.playerStateValue = 'paused';
    this.notify();
  }

  // ---- 内部：绘制 ----

  private drawFrame(frame: VideoFrame, canvas: HTMLCanvasElement): void {
    const width = frame.displayWidth;
    const height = frame.displayHeight;
    if (canvas.width !== width) canvas.width = width;
    if (canvas.height !== height) canvas.height = height;
    // 行填充等「父宽不定、仅高确定」场景下 canvas 无 intrinsic ratio，显式声明宽高比保证 CSS 尺寸按比例
    canvas.style.aspectRatio = `${width} / ${height}`;
    const context = canvas.getContext('2d');
    if (context === null) return;
    context.drawImage(frame, 0, 0, width, height);
  }

  /**
   * 补画当前帧：新的 canvas 挂接到一个已就绪但画面在旧 canvas 上的本体时，重画暂停时的当前帧。
   *
   * 播放链在跑时交给播放链绘制；补画结果在 canvas 已换来或播放链已启动时丢弃。
   */
  private async repaint(canvas: HTMLCanvasElement): Promise<void> {
    const decoder = this.decoder;
    if (decoder === null || this.kindValue !== 'animated' || this.loadStateValue !== 'ready') return;
    if (this.playerStateValue === 'playing' || this.frameCount <= 0) return;
    const index = (this.frameIndex + this.frameCount - 1) % this.frameCount;
    try {
      const result = await decoder.decode({ frameIndex: index });
      if (this.canvas !== canvas || this.playerState === 'playing' || this.releasedValue) {
        result.image.close();
        return;
      }
      this.drawFrame(result.image, canvas);
      result.image.close();
    } catch {
      // 补画失败：画面保持空白，下一次帧推进时再绘制
    }
  }
}
