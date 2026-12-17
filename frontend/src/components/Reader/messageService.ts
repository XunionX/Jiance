/**
 * Copyright 2026 Arayuz
 * SPDX-License-Identifier: AGPL-3.0-only
 */

/**
 * 阅读器消息服务：产生完整消息、按对象承载任务消息，服务持有列表、状态与生命周期。
 *
 * 能力：
 * - 完整消息产生：`notify(text)` 与 `failed(text, detail)` 各直接产生一条完整消息（无进行中阶段）
 * - 消息对象申请：`open()` 得到一个消息对象，其标识由服务内部生成
 * - 任务消息：写入内容并以「进行中」入队、完成、失败（失败可携带详情）
 * - 逐条驻留计时：条目进入完成 / 失败或作为提示产生后，驻留固定时长再由服务移除
 * - 计时暂停 / 恢复：暂停冻结各自剩余时间，恢复后按剩余时间继续
 * - 清空全部消息
 *
 * 契约：
 * - 状态基（对象内部状态）：未入队 / 进行中 / 完成 / 失败 / 失效——对象只承载任务线
 * - 列表条目承载其中四态：进行中 `'pending'`、完成 `'done'`、失败 `'failed'`，提示不带状态（`status` 为 null）
 * - 迁移表（行 = 当前状态，列 = 调用，✗ = 非法迁移）：
 *   - 未入队：`start` → 进行中
 *   - 进行中：`end` → 完成；`failed` → 失败
 *   - 完成 / 失败：任何调用都非法（终态封口，含重复 `end` / `failed`）
 * - 非法迁移同步抛 `Error`（生产环境同样抛），错误信息带当前状态与调用的方法名
 * - 没有「换文案」：`start` 只能调用一次
 * - 失效：条目已被驻留计时删除或已被清空；此后任何调用都静默忽略（不抛错、不入队、不改写列表）
 * - `failed(detail)` 的详情是提供方给出的呈现内容：文本与静态页面一视同仁，无详情时不渲染详情按钮
 * - 完成 / 失败 / 提示的条目驻留 5 秒后由服务移除；业务方不持有计时，也没有「删除某条」的入口（唯一批量入口是清空）
 * - 详情弹窗打开期间暂停全部计时，关闭后按各自剩余时间继续；暂停 / 恢复成对使用
 */
import { create } from 'zustand';
import type { ReactNode } from 'react';

/**
 * 消息状态代码值：`'pending'`（进行中）/ `'done'`（完成）/ `'failed'`（失败）。
 *
 * 「提示」不占代码值：没有过程与结果的提示不带状态（`null`），
 * 由服务入口 `notify(text)` 直接产生，呈现时该行不显示状态列。
 */
export type ReaderMessageStatus = 'pending' | 'done' | 'failed';

/** 一条阅读器消息（窗口列表条目）。 */
export interface ReaderMessage {
  /** 服务内部生成的标识：只用于列表键与定位，不承载业务语义 */
  id: string;
  /** 第一列：消息内容 */
  text: string;
  /** 第二列：消息状态；`null` = 无状态（一次性提示） */
  status: ReaderMessageStatus | null;
  /** 详情内容（文本或任意呈现内容）；null = 无详情 */
  detail: ReactNode | null;
}

/**
 * 消息对象：由 `messageService.open()` 申请，持有自身那一条任务消息的内容、状态与详情。
 *
 * 申请后该对象处于「未入队」：先 `start(text)` 才入队，此后只能沿迁移表推进；
 * 非法迁移同步抛错，失效（条目已被删除 / 已被清空）后一律静默忽略。
 */
export interface ReaderMessageHandle {
  /** 写入内容并以「进行中」入队（仅未入队可用；只能调用一次）。 */
  start: (text: string) => void;
  /** 进行中 → 完成：进入终态并起算驻留计时（无详情，不再接受参数）。 */
  end: () => void;
  /** 进行中 → 失败：进入终态、携带详情内容并起算驻留计时。 */
  failed: (detail: ReactNode) => void;
}

/** 消息对象的状态基（内部状态）；提示不由对象产生，故不在其中。 */
type MessageState = 'unentered' | 'pending' | 'done' | 'failed' | 'invalid';

/** 状态基的中文名：只用于非法迁移的错误信息。 */
const STATE_TEXT: Record<MessageState, string> = {
  unentered: '未入队',
  pending: '进行中',
  done: '完成',
  failed: '失败',
  invalid: '失效',
};

/** 终态条目（完成 / 失败 / 提示）的驻留时长（毫秒）。 */
const STOP_DWELL_MS = 5000;

/** 单条消息的驻留计时状态。 */
interface Countdown {
  /** 该条进入终态后尚未走完的毫秒数 */
  remaining: number;
  /** 本轮计时的起点（暂停期间无计时，为 null） */
  startedAt: number | null;
  /** 计时句柄（暂停期间无计时，为 null） */
  handle: ReturnType<typeof setTimeout> | null;
}

/** 消息列表（服务内部持有，经 `useMessageList` 供呈现层订阅）。 */
const store = create<{ messages: ReaderMessage[] }>(() => ({ messages: [] }));

/** 标识 → 驻留计时；模块级持有，不参与渲染。 */
const countdowns = new Map<string, Countdown>();

/** 全部计时是否暂停（详情弹窗打开期间冻结）。 */
let timersPaused = false;

/** 清空代次：清空后旧对象失效（后续调用不再入队、不再改写列表）。 */
let epoch = 0;

/** 消息标识的自增序号。 */
let nextId = 0;

/** 订阅消息列表（列表按到达顺序排列，新消息在下）。 */
export function useMessageList(): ReaderMessage[] {
  return store((s) => s.messages);
}

/** 释放某条消息的计时（删除条目 / 清空时用）。 */
function releaseCountdown(id: string): void {
  const countdown = countdowns.get(id);
  if (countdown?.handle) clearTimeout(countdown.handle);
  countdowns.delete(id);
}

/** 删除一条消息并释放其计时——列表删除单条的唯一实现，只由驻留计时调用。 */
function dropMessage(id: string): void {
  releaseCountdown(id);
  store.setState((s) => ({ messages: s.messages.filter((m) => m.id !== id) }));
}

/** 为一条已进入终态的消息排定驻留计时；暂停期间只冻结剩余时间、不排定计时。 */
function armCountdown(id: string): void {
  releaseCountdown(id);
  const countdown: Countdown = { remaining: STOP_DWELL_MS, startedAt: null, handle: null };
  countdowns.set(id, countdown);
  if (timersPaused) return;
  countdown.startedAt = Date.now();
  countdown.handle = setTimeout(() => dropMessage(id), countdown.remaining);
}

/** 写入一条消息（已在列表中则原地替换，否则追加到末尾）。 */
function write(message: ReaderMessage): void {
  store.setState((s) => {
    const index = s.messages.findIndex((m) => m.id === message.id);
    const next = s.messages.slice();
    if (index < 0) next.push(message);
    else next[index] = message;
    return { messages: next };
  });
}

/**
 * 写入一条产生即终态的完整消息并起算驻留。
 *
 * 标识由服务生成，不经消息对象；`status` 为 null 表示无状态提示。
 */
function writeCompleteMessage(
  text: string,
  status: ReaderMessageStatus | null,
  detail: ReactNode | null,
): void {
  const id = `msg-${(nextId += 1)}`;
  write({ id, text, status, detail });
  armCountdown(id);
}

/** 申请一个消息对象：标识由服务内部生成，此刻不入队（状态基「未入队」）。 */
function open(): ReaderMessageHandle {
  const id = `msg-${(nextId += 1)}`;
  const createdIn = epoch;
  /** 该对象的状态基：首次写入前为「未入队」，进入终态或失效后不再回到可写状态。 */
  let state: MessageState = 'unentered';

  /** 该对象对应的列表条目；已被驻留计时删除时为 undefined。 */
  const current = (): ReaderMessage | undefined =>
    store.getState().messages.find((m) => m.id === id);

  /**
   * 按清空代次与列表刷新状态：已被清空、或条目已被驻留计时删除 → 失效。
   *
   * 失效是服务侧行为（清空与驻留删除），调用方感知不到，故此后一律不抛错。
   */
  const refreshState = (): MessageState => {
    if (state === 'invalid') return state;
    if (createdIn !== epoch) state = 'invalid';
    else if (state !== 'unentered' && current() === undefined) state = 'invalid';
    return state;
  };

  /**
   * 迁移校验：刷新状态后判定本次调用是否合法。
   *
   * 失效 → 返回 false（静默忽略）；状态不在 `from` 内 → 同步抛错（带当前状态与方法名）。
   */
  const accepts = (from: MessageState[], method: string): boolean => {
    const currentState = refreshState();
    if (currentState === 'invalid') return false;
    if (!from.includes(currentState)) {
      throw new Error(
        `阅读器消息对象当前为「${STATE_TEXT[currentState]}」，不能调用 ${method}()`,
      );
    }
    return true;
  };

  /** 进行中 → 完成 / 失败：改写条目并起算驻留（进行中必有对应条目，无条目时不动）。 */
  const settle = (status: 'done' | 'failed', detail: ReactNode | null): void => {
    const existing = current();
    if (existing === undefined) return;
    state = status;
    write({ ...existing, status, detail });
    armCountdown(id);
  };

  return {
    start: (text) => {
      if (!accepts(['unentered'], 'start')) return;
      state = 'pending';
      write({ id, text, status: 'pending', detail: null });
    },

    end: () => {
      if (!accepts(['pending'], 'end')) return;
      settle('done', null);
    },

    failed: (detail) => {
      if (!accepts(['pending'], 'failed')) return;
      settle('failed', detail ?? null);
    },
  };
}

export const messageService = {
  /** 一次性提示：直接产生一条无状态条目并起算驻留（不申请对象、无进行中阶段）。 */
  notify(text: string): void {
    writeCompleteMessage(text, null, null);
  },

  /** 失败消息：直接产生一条失败条目（内容 `text`、详情 `detail`）并起算驻留（不申请对象、无进行中阶段）。 */
  failed(text: string, detail?: ReactNode): void {
    writeCompleteMessage(text, 'failed', detail ?? null);
  },

  /** 申请一个消息对象（未入队；先 `start(text)` 才入队）。 */
  open,

  /** 暂停全部驻留计时（各自剩余时间冻结）。 */
  pauseTimers(): void {
    if (timersPaused) return;
    timersPaused = true;
    const now = Date.now();
    for (const countdown of countdowns.values()) {
      if (countdown.handle === null) continue;
      clearTimeout(countdown.handle);
      countdown.handle = null;
      countdown.remaining = Math.max(
        0,
        countdown.remaining - (now - (countdown.startedAt ?? now)),
      );
      countdown.startedAt = null;
    }
  },

  /** 恢复全部驻留计时（按各自剩余时间继续）。 */
  resumeTimers(): void {
    if (!timersPaused) return;
    timersPaused = false;
    const now = Date.now();
    for (const [id, countdown] of countdowns) {
      if (countdown.handle !== null) continue;
      countdown.startedAt = now;
      countdown.handle = setTimeout(() => dropMessage(id), countdown.remaining);
    }
  },

  /** 清空全部消息并释放全部计时（离开阅读器）；此前申请的对象随之失效。 */
  clear(): void {
    epoch += 1;
    for (const countdown of countdowns.values()) {
      if (countdown.handle) clearTimeout(countdown.handle);
    }
    countdowns.clear();
    timersPaused = false;
    store.setState({ messages: [] });
  },
};
