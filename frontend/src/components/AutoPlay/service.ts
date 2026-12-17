/**
 * Copyright 2026 Arayuz
 * SPDX-License-Identifier: AGPL-3.0-only
 */

import { create } from 'zustand';
import { onAnyInput } from '@/lib/native';
import { CONTEXT_READER, getContext } from '@/lib/native/translate';
import { getReaderService, ReaderServiceUnavailableError } from '@/lib/readerService';
import { messageService } from '@/components/Reader/messageService';
import { declareSettingsModule } from '@/stores/settings';
import type { SmartImageHandle } from '@/components/SmartImage/SmartImage';

/**
 * 自动播放（外挂）：独立模块，独立于阅读器的定时翻页编排器。
 *
 * 能力：
 * - 编排翻页与换卷循环（用阅读器事实判断下一跳，一次请求 + 一次等待）
 * - 记住最后一次启动参数，并同步持久化到本模块设置字段（供下次回填）
 * - 活跃期间经阅读器消息窗口呈现运行状态，停止时分清正常结束与遇错原因
 *
 * 边界：不持有 UI 状态——面板开合与输入态归界面组件，本模块只经 `start(options)` 收齐参数。
 *
 * 设置自持：播放间隔（`interval`）与自动换卷（`next_volume`）两项设置字段由本模块自行声明、
 * 自行持有，只经本模块的声明句柄读写——不占用任何其他模块的设置字段。
 *
 * 与阅读器的交互只经阅读器服务的类型化入口（服务发现 / 导航动作 / 按域事实读取）。
 *
 * 工作模型——「用事实判断下一跳 + 一次请求 + 一次等待」的循环：
 * - **服务发现**：每轮经阅读器服务的类型化查询入口取当前阅读器；取不到即按遇错停止处理
 *   （不以静默或空值冒充可用）
 * - **下一跳用事实判断**：`getProgress()` 给出本屏展示页范围与整卷总页数——本屏末端未覆盖末页 →
 *   `nextPage()`；已覆盖 → `nextVolume()`（末页那次不先请求页）
 * - 阅读器的导航操作只做动作、不返回事实、失败抛错；等一拍用 `getPages()` 给出的本屏图片对象
 * - 整卷总页数为 0（卷信息未就绪）→ 等一拍再看；卷打不开不靠状态字段判断，失败由动作抛错带出原因
 * - **一次响应只等一拍**（等图片加载的事在自动播放）：
 *   ① 等图片全部加载成功（出现失败 → 遇错停）→ ② 仅 1 张且是动图 → 等该对象报「播完一轮」
 *   → ③ 否则等用户设定的自动播放等待时间；
 * - 操作抛错 → 遇错停（详情记录错误的真实原因）；`nextVolume()` 未换卷（无下一卷）→ 正常停，
 *   其中「已到最后一卷」提示由阅读器自己产生；
 * - 不设超时兜底：请求与等待都不设上限，由停止语义负责终结。
 *
 * 停止语义（监控式，无通知消息）——与循环并行：
 * 1. 任意真实原始输入（任何按键含输入框内打字 / 滚轮 / 点击 / 音量转轮）→ 立即停止；
 * 2. 阅读上下文被覆盖（卷导航/弹层推入非 reader 上下文）→ 立即停止（不享受宽限：覆盖期间
 *    阅读器不可用，宽限只会制造「标志在却不翻页」的假死）；
 * 3. 窗口失焦/隐藏 → 持续超过宽限期（AWAY_GRACE_MS）→ 停止；宽限期内返回不打断。
 * 离开期间的拍点不调用服务（暂停重试），返回后自动续播。自动播放自身调用阅读器服务不属原始
 * 输入，不会误触停止。
 *
 * 阅读器消息接入：每次运行由运行循环申请一个消息对象，呈现一条常驻「进行中」消息——正常结束时
 * 在 `try` 末尾置完成，遇错停止时在 `catch` 内置失败并记录原因；收尾只在正常结束与遇错两条路径
 * 上各做一次，清理段（`finally`）不写消息。停止只记录原因并唤醒运行，消息由运行自身收尾（模块与
 * 组件都不跨运行持有消息对象）。
 */

/// 离开阅读的宽限期：仅用于窗口失焦/隐藏——持续离开超过此时长才停播。
/// 上下文被覆盖（卷导航/弹层推入非 reader 上下文）不享受宽限：立即停止。
const AWAY_GRACE_MS = 3000;
/// 运行状态消息的内容（每次运行一条，随运行结束收尾）
const AUTOPLAY_TEXT = '自动播放';
/// 激活面巡检频率
const WATCHDOG_TICK_MS = 500;
/// 离开阅读期间的节拍重试间隔（拍点暂停，返回后自动续播）
const BEAT_RETRY_MS = 300;

// ---- 设置声明 ----

/** 本模块的设置句柄：播放间隔与自动换卷两项字段的唯一读写入口。 */
export const autoplaySettings = declareSettingsModule({
  module: 'autoplay',
  title: '自动播放',
  order: 30,
  fields: [
    {
      key: 'interval',
      label: '播放间隔（秒）',
      type: 'number',
      default: '3',
      storage: 'local',
      visible: false,
      min: 0.01,
    },
    {
      key: 'next_volume',
      label: '自动换卷',
      type: 'checkbox',
      default: '1',
      storage: 'local',
      visible: false,
    },
  ],
});

// ---- 启动参数记忆 ----

/** 自动播放的一次启动参数：开局一次带齐，运行期间不变。 */
export interface AutoPlayOptions {
  /// 播放间隔（秒）
  interval: number;
  /// 是否自动换卷
  nextVolume: boolean;
}

/// 最后一次生效的启动参数（回填来源）：初值取本模块持久化设置，使首次打开即可回填上次生效值。
let lastOptions: AutoPlayOptions = {
  interval: Number(autoplaySettings.get('interval')) || 1,
  nextVolume: autoplaySettings.get('next_volume') === '1',
};

/// 取最后一次生效的启动参数。返回副本，调用方改写不影响内部记忆。
export function getLastAutoPlayOptions(): AutoPlayOptions {
  return { ...lastOptions };
}

interface AutoPlayState {
  /// 是否正在自动播放（运行状态的呈现由阅读器消息窗口承载）
  active: boolean;
  /// 开始自动播放：参数一次带齐，运行期间不再变；同时记住并持久化为下次回填值。
  start: (options: AutoPlayOptions) => void;
  /**
   * 停止：`reason` 为空 = 正常停止（运行状态消息收尾为完成）；
   * 非空 = 遇错停止（运行状态消息收尾为失败并记录该原因）。
   */
  stop: (reason?: string) => void;
}

// ---- 自动播放私有状态（非响应式，仅内部读写）----

/** 一次运行的运行态：停止标志、外部停止原因与等待唤醒入口，随运行创建、随运行丢弃。 */
interface AutoPlayRun {
  /// 是否已被要求停止：循环条件与每次等待的唯一退出依据
  stopped: boolean;
  /// 外部停止原因（正常停止为空）；由停止写入，运行收尾时读取
  stopReason?: string;
  /// 唤醒当前等待的入口：停止时兑现，使等待中的节拍立刻醒来按 `stopped` 退出
  wake: (() => void) | null;
}

/// 当前运行；null = 未在播放。运行内状态都在 `run` 上，模块只留这一处引用。
let currentRun: AutoPlayRun | null = null;

let lastActiveAt = 0;
let watchdog: ReturnType<typeof setInterval> | null = null;
let offAnyInput: (() => void) | null = null;
/// 窗口焦点标志：由 blur/focus 事件驱动（比轮询 hasFocus 更可靠，也覆盖程序化 blur）
let windowFocused = true;

let offFocus: (() => void) | null = null;

/// 内部停止入口（监控触发）。必须经此调用 store 的 stop 动作——裸写 `stop()` 会被解析为
/// `window.stop()`（lib.dom 全局声明，TS 不报错、运行时静默无操作），自动播放将永不停止。
function stopEngine(): void {
  useAutoPlayStore.getState().stop();
}

/// 是否离开阅读：上下文被覆盖（卷导航/弹层）或窗口失焦/隐藏
function isAway(): boolean {
  return getContext().mode !== CONTEXT_READER || document.hidden || !windowFocused;
}

/** 等待指定时长（循环节拍）；本次运行被停止时提前醒来，醒来后由调用方按 `run.stopped` 退出。 */
function delay(ms: number, run: AutoPlayRun): Promise<void> {
  return new Promise((resolve) => {
    if (run.stopped) {
      resolve();
      return;
    }
    let finished = false;
    const finish = () => {
      if (finished) return;
      finished = true;
      run.wake = null;
      resolve();
    };
    const timer = setTimeout(finish, ms);
    run.wake = () => {
      clearTimeout(timer);
      finish();
    };
  });
}

/** 本屏图片加载失败（等待一拍内部的专用错误）：由运行循环的唯一出口归类为停止原因。 */
class PageLoadError extends Error {
  constructor() {
    super('页面加载失败');
    this.name = 'PageLoadError';
  }
}

/** 等图片加载完成的轮询间隔（毫秒）：自动播放按本屏图片对象上的加载状态自己等。 */
const LOAD_POLL_MS = 50;

/**
 * 等本屏图片全部加载完成：轮询本屏图片对象上的加载状态（非 loading 即算完成）。
 *
 * 本屏出现 failed 即抛 `PageLoadError`；本次运行被停止时直接返回，由调用方按 `run.stopped` 退出。
 */
async function waitImagesLoaded(images: SmartImageHandle[], run: AutoPlayRun): Promise<void> {
  for (;;) {
    if (run.stopped) return;
    const states = images.map((image) => image.loadState);
    if (states.includes('failed')) throw new PageLoadError();
    if (states.every((state) => state !== 'loading')) return;
    await delay(LOAD_POLL_MS, run);
  }
}

/**
 * 一次响应只等一拍（先加载、后播放）：
 * ① 等本屏图片全部加载成功（失败抛 `PageLoadError`）→ ② 只有 1 张且是动图 → 等该对象报「播完一轮」
 * → ③ 否则（多张 / 1 张静态）等用户设定的自动播放等待时间。
 */
async function waitOneBeat(
  images: SmartImageHandle[],
  intervalSec: number,
  run: AutoPlayRun,
): Promise<void> {
  await waitImagesLoaded(images, run);
  if (run.stopped) return;

  const only = images.length === 1 ? images[0] : undefined;
  if (only && only.kind === 'animated') {
    // 播放完毕由 SmartImage 自报：等它在下一个回绕点兑现（播完一轮）
    await only.waitPlayFinished();
    return;
  }
  await delay(intervalSec * 1000, run);
}

/** 运行循环抛出的异常归类为停止原因（外部停止原因不存在时才使用）。 */
function failureReasonOf(e: unknown): string {
  if (e instanceof ReaderServiceUnavailableError) return '阅读器不可用';
  if (e instanceof PageLoadError) return '页面加载失败';
  if (e instanceof Error && e.message) return e.message;
  return '阅读操作失败';
}

/**
 * 运行循环：**用服务事实判断下一跳**（`getProgress()` 的展示页范围与总页数），一次请求 + 一次等待。
 *
 * 循环条件只看 `run.stopped`，循环内不捕获错误：服务缺失、导航失败与页面加载失败一律冒泡到本函数的
 * `catch`，在那里归类为停止原因。本次运行的消息对象在本函数内申请、在 `try` 末尾与 `catch` 里收尾：
 * 正常结束置完成，遇错停止置失败并带原因；`finally` 只清理运行态与监控，不写消息。
 */
async function runLoop(run: AutoPlayRun): Promise<void> {
  const message = messageService.open();
  message.start(AUTOPLAY_TEXT);

  try {
    while (!run.stopped) {
      // 离开阅读期间不调用服务（此刻阅读器不可用）：暂停一拍再看，是否停止交由看门狗
      if (isAway()) {
        await delay(BEAT_RETRY_MS, run);
        continue;
      }

      // 取不到阅读器即抛 ReaderServiceUnavailableError：冒泡到 `catch` 按「阅读器不可用」收尾
      const service = getReaderService();

      // 判断下一跳的前提是当前卷事实：总页数为 0（卷信息尚未就绪）时等一拍再看。
      // 卷打不开不靠状态字段感知——打开失败由动作抛错带出（原因随错误交出），见下方换卷分支
      const progress = service.getProgress();
      const { totalPages } = progress;
      if (totalPages <= 0) {
        await delay(LOAD_POLL_MS, run);
        continue;
      }

      // 两项设置都由本模块自持：间隔按秒数使用（值缺失或不可解析时回退 1 秒），自动换卷以 '1' 为开
      const intervalSec = Number(autoplaySettings.get('interval')) || 1;
      const nextVolumeEnabled = autoplaySettings.get('next_volume') === '1';

      // ① 判断下一跳：本屏展示页末端已覆盖末页 → nextVolume（末页那次不先请求页）；
      //    未覆盖 → nextPage
      const coveredLastPage = progress.displayPages[1] >= totalPages - 1;
      if (coveredLastPage && !nextVolumeEnabled) break; // 末页 + 不换卷 → 正常结束

      // ② 一次请求：只调该调的那个操作；失败抛错 → 冒泡到 `catch`（详情记录真实原因）
      if (coveredLastPage) {
        const beforeVolumeId = service.getVolume()?.id ?? null;
        await service.nextVolume();
        if (run.stopped) break;
        // 无下一卷时阅读器走边界行为（不动作、不抛错）：卷未变 → 正常结束
        if ((service.getVolume()?.id ?? null) === beforeVolumeId) break;
      } else {
        await service.nextPage();
        if (run.stopped) break;
      }

      // ③ 一次等待：本屏图片全部加载成功 → 仅 1 张且是动图 → 等它报「播放完毕」→ 否则等固定时间
      await waitOneBeat(service.getPages(), intervalSec, run);
    }
    // 正常结束：外部停止原因存在则按失败收尾，否则按完成收尾
    if (run.stopReason === undefined) message.end();
    else message.failed(run.stopReason);
  } catch (e) {
    // 正常停止期间抛出的错误：停止优先，按完成收尾；其余按外部停止原因 / 错误归类收尾
    if (run.stopped && run.stopReason === undefined) message.end();
    else message.failed(run.stopReason ?? failureReasonOf(e));
  } finally {
    // 收尾只做运行态与监控的清理，不写消息；停止入口已当场清过时不再重复（旧运行的收尾不得误清新运行）
    if (currentRun === run) {
      endSupervision();
      currentRun = null;
      useAutoPlayStore.setState({ active: false });
    }
  }
}

/// 巡检启停：订阅原始输入兜底 + 激活面看门狗
function beginSupervision(): void {
  lastActiveAt = Date.now();
  windowFocused = document.hasFocus();
  const onBlur = () => {
    windowFocused = false;
  };
  const onFocus = () => {
    windowFocused = true;
  };
  window.addEventListener('blur', onBlur);
  window.addEventListener('focus', onFocus);
  offFocus = () => {
    window.removeEventListener('blur', onBlur);
    window.removeEventListener('focus', onFocus);
  };
  offAnyInput = onAnyInput(() => {
    if (currentRun !== null) stopEngine();
  });
  watchdog = setInterval(() => {
    if (currentRun === null) return;
    // 上下文被覆盖（卷导航/弹层）→ 立即停止：不享受宽限。
    // 若只走宽限，宽限期内自动播放会继续调用阅读器入口，而此刻阅读器不可用
    //（表现为「标志还在却不再翻页」），返回阅读后看门狗更不会再停机。
    if (getContext().mode !== CONTEXT_READER) {
      stopEngine();
      return;
    }
    // 窗口失焦/隐藏 → 宽限式停止（短暂切窗浏览不打断）
    if (document.hidden || !windowFocused) {
      if (Date.now() - lastActiveAt >= AWAY_GRACE_MS) stopEngine();
      return;
    }
    lastActiveAt = Date.now();
  }, WATCHDOG_TICK_MS);
}

function endSupervision(): void {
  offAnyInput?.();
  offAnyInput = null;
  offFocus?.();
  offFocus = null;
  if (watchdog !== null) {
    clearInterval(watchdog);
    watchdog = null;
  }
}

export const useAutoPlayStore = create<AutoPlayState>()((set) => ({
  active: false,

  start: (options) => {
    if (currentRun !== null) return; // 已在播放：循环唯一，不重启
    lastOptions = { interval: options.interval, nextVolume: options.nextVolume };
    autoplaySettings.set('interval', String(options.interval));
    autoplaySettings.set('next_volume', options.nextVolume ? '1' : '0');
    const run: AutoPlayRun = { stopped: false, wake: null };
    currentRun = run;
    lastActiveAt = Date.now();
    beginSupervision();
    set({ active: true });
    // 运行状态经阅读器消息窗口常驻呈现：消息对象由运行循环自行申请并收尾
    // （模块不持有消息对象）
    void runLoop(run);
  },

  stop: (reason) => {
    const run = currentRun;
    if (run === null) return;
    run.stopped = true;
    run.stopReason = reason;
    // 当场放开启停门：旧循环凭自身 stopped 退出，其收尾不会误清新运行
    currentRun = null;
    // 停止只记录原因并唤醒运行：消息由运行在自己的收尾处置完成 / 失败
    run.wake?.();
    endSupervision();
    set({ active: false });
  },
}));
