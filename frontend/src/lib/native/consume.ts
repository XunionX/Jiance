/**
 * Copyright 2026 Arayuz
 * SPDX-License-Identifier: AGPL-3.0-only
 */

/**
 * 统一事件消费与派发。
 *
 * 能力：
 * - 业务事件订阅（同一业务事件允许多个订阅者，优先级按订阅先后，后订阅者优先）
 * - 原始输入单份监听（键盘、鼠标滚轮、音量转轮各一份 window 监听）
 * - 单接收者派发（每次原始输入只派发给最高优先级适用订阅者）
 * - 任意输入兜底通知（每次原始输入通知一次）
 *
 * 契约：
 * - 订阅注销只移除自己的条目，注销后由前一个订阅者接回。
 * - 键盘与音量转轮对所有订阅者适用；鼠标滚轮订阅带目标元素时，仅元素内且目标非输入框适用。
 * - 翻译规则见 `translate.ts`。
 */
import type { NativeEvent } from './events';
import {
  parseVolumeWheelDetail,
  passesTextInput,
  translateKeyDown,
  translateMouseWheel,
  translateVolumeWheel,
  VOLUME_WHEEL_EVENT,
} from './translate';

export interface WheelOptions {
  /// 鼠标滚轮只在此元素及其内部响应（元素级）；不传则在 window 上监听所有滚轮。
  element?: HTMLElement | null;
  /// 鼠标滚轮是否阻止默认行为（阻止浏览器滚动等）。
  preventDefault?: boolean;
  /// 鼠标滚轮是否阻止冒泡（用于弹层优先消费，避免冒泡到上层 window 监听）。
  stopPropagation?: boolean;
}

/// 订阅项：一次订阅的处理器、滚轮选项与订阅序号（序号越大优先级越高）。
interface Subscription {
  handler: () => void;
  options?: WheelOptions;
  seq: number;
}

/// 订阅表：业务事件 → 订阅项列表（按订阅先后追加，尾部优先级最高）。
const subscribers = new Map<NativeEvent, Subscription[]>();
let nextSubscriberSeq = 0;

/// 原始输入兜底订阅：任何真实输入（含未映射到业务事件的键）都会触发。
/// 用于全局兜底语义（如自动播放中任意输入即停止）。
const anyInputSubscribers = new Set<() => void>();

/// 取该业务事件的最高优先级订阅项：从列表尾部向前找第一个适用项
/// （未传 `applicable` 时所有订阅均适用）；无则返回 null。
function pickSubscriber(
  type: NativeEvent,
  applicable?: (sub: Subscription) => boolean,
): Subscription | null {
  const list = subscribers.get(type);
  if (!list) return null;
  for (let i = list.length - 1; i >= 0; i--) {
    const sub = list[i]!;
    if (!applicable || applicable(sub)) return sub;
  }
  return null;
}

/// 鼠标滚轮订阅是否适用：无目标元素限制时恒适用；带目标元素时仅其内部且目标非输入框适用。
function wheelApplicable(sub: Subscription, e: WheelEvent): boolean {
  const el = sub.options?.element;
  if (!el) return true;
  if (e.target instanceof HTMLInputElement || e.target instanceof HTMLTextAreaElement) return false;
  return el.contains(e.target as Node);
}

/// 原始输入通知。先于对应业务事件派发调用（先停止自动播放，再执行动作）。
/// 每次原始输入通知一次；处理器须幂等（如「播放中则停止」）。
function notifyAnyInput(): void {
  anyInputSubscribers.forEach((handler) => handler());
}

/// 点击不映射为业务事件，但属真实用户活动：首个 onAnyInput 订阅出现时安装一次
/// 全局 pointerdown 监听（单例，避免按订阅者数量重复安装）。
let pointerListenerInstalled = false;
function ensurePointerListener(): void {
  if (pointerListenerInstalled) return;
  pointerListenerInstalled = true;
  window.addEventListener('pointerdown', () => notifyAnyInput());
}

/// 键盘原始输入：翻译为业务事件后派发给最高优先级订阅者。
function handleKeyDown(e: KeyboardEvent): void {
  // 任意物理按键=用户活动，先于一切守卫通知兜底监听（自动播放停止等）。
  // 输入框打字同样算活动——只有「业务事件翻译」受下方守卫约束。
  notifyAnyInput();
  // 文本输入目标：仅 modal 上下文放行（其映射即表单语义），其余上下文属于打字不触发动作
  if (
    (e.target instanceof HTMLInputElement || e.target instanceof HTMLTextAreaElement) &&
    !passesTextInput()
  ) {
    return;
  }
  const translated = translateKeyDown(e);
  if (translated === null) return;
  const sub = pickSubscriber(translated);
  if (!sub) return;
  e.preventDefault();
  sub.handler();
}

/// 鼠标滚轮原始输入：翻译为业务事件后，取最高优先级的适用订阅者，
/// 按该订阅的选项阻止默认行为 / 冒泡，再通知兜底并派发。
function handleWheel(e: WheelEvent): void {
  const translated = translateMouseWheel(e);
  const sub = pickSubscriber(translated, (s) => wheelApplicable(s, e));
  if (!sub) return;
  if (sub.options?.preventDefault) e.preventDefault();
  if (sub.options?.stopPropagation) e.stopPropagation();
  notifyAnyInput();
  sub.handler();
}

/// 音量转轮原始输入：解析消息后翻译为业务事件，派发给最高优先级订阅者。
function handleVolumeWheel(e: Event): void {
  const message = parseVolumeWheelDetail((e as CustomEvent<unknown>).detail);
  if (!message) return;
  notifyAnyInput();
  const translated = translateVolumeWheel(message);
  const sub = pickSubscriber(translated);
  if (sub !== null) sub.handler();
}

/// 订阅任意真实原始输入（任何按键、适用范围内的滚轮、音量转轮）。返回取消订阅函数。
export function onAnyInput(handler: () => void): () => void {
  ensurePointerListener();
  anyInputSubscribers.add(handler);
  return () => anyInputSubscribers.delete(handler);
}

/// 原始输入监听单次安装：键盘 / 鼠标滚轮 / 音量转轮各挂一份 window 监听，
/// 后续订阅直接复用，避免按订阅者数量重复监听导致一次输入多次派发。
let rawListenersInstalled = false;
function ensureRawListeners(): void {
  if (rawListenersInstalled) return;
  rawListenersInstalled = true;
  window.addEventListener('keydown', handleKeyDown);
  window.addEventListener('wheel', handleWheel, { passive: false });
  window.addEventListener(VOLUME_WHEEL_EVENT, handleVolumeWheel);
}

/// 业务事件发射：界面入口（按钮等）以与原始输入一致的方式发起业务动作，消费方同样不区分
/// 消息来源。同步派发给该类型的最高优先级订阅者；无订阅者时无操作。
export function emitNativeEvent(type: NativeEvent): void {
  const sub = pickSubscriber(type);
  if (sub !== null) sub.handler();
}

/// 事件消费：订阅指定业务事件。键盘（`keydown`）、鼠标滚轮（`wheel`）、桌面壳音量转轮
/// （`jiance-volume-wheel`）的原始消息经事件翻译（上下文感知）统一为业务事件后，派发给
/// 该事件的最高优先级适用订阅者（同一事件可多个订阅者，后订阅者优先）。
/// 使用方以相同方式消费，不区分消息来源、不各自解析原始消息。
/// 返回取消订阅函数：只移除本次订阅，注销后由前一个订阅者接回。
/// 浏览器直接访问时无音量转轮事件，鼠标滚轮/键盘仍生效。
export function onNativeEvent(
  type: NativeEvent,
  handler: () => void,
  options?: WheelOptions,
): () => void {
  const sub: Subscription = { handler, options, seq: ++nextSubscriberSeq };
  let list = subscribers.get(type);
  if (!list) {
    list = [];
    subscribers.set(type, list);
  }
  list.push(sub);
  ensureRawListeners();

  return () => {
    const current = subscribers.get(type);
    if (!current) return;
    const idx = current.indexOf(sub);
    if (idx !== -1) current.splice(idx, 1);
    if (current.length === 0) subscribers.delete(type);
  };
}
