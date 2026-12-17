/**
 * Copyright 2026 Arayuz
 * SPDX-License-Identifier: AGPL-3.0-only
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

/// 订阅注册表：业务事件 → 处理器集合。原始输入经事件翻译后统一在此派发。
const subscribers = new Map<NativeEvent, Set<() => void>>();

/// 原始输入兜底订阅：任何真实输入（含未映射到业务事件的键）都会触发。
/// 用于全局兜底语义（如自动播放中任意输入即停止）。
const anyInputSubscribers = new Set<() => void>();

function dispatch(type: NativeEvent): void {
  subscribers.get(type)?.forEach((handler) => handler());
}

/// 原始输入通知。先于对应业务事件派发调用，复刻旧「先停止播放→再翻页」次序。
/// 同一来源被多处订阅时会通知多次——处理器须幂等（如「播放中则停止」）。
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

/// 订阅任意真实原始输入（任何按键、通过元素过滤的滚轮、音量转轮）。返回取消订阅函数。
export function onAnyInput(handler: () => void): () => void {
  ensurePointerListener();
  anyInputSubscribers.add(handler);
  return () => anyInputSubscribers.delete(handler);
}

/// 业务事件发射：界面入口（按钮等）以与原始输入一致的方式发起业务动作，消费方同样不区分
/// 消息来源。同步派发给该类型的当前订阅者；无订阅者时无操作。
export function emitNativeEvent(type: NativeEvent): void {
  dispatch(type);
}

/// 事件消费：订阅指定业务事件。键盘（`keydown`）、鼠标滚轮（`wheel`）、桌面壳音量转轮
/// （`jiance-volume-wheel`）的原始消息经事件翻译（上下文感知）统一为业务事件后，若与
/// 订阅的类型匹配则回调。使用方以相同方式消费，不区分消息来源、不各自解析原始消息。
/// 返回取消订阅函数；浏览器直接访问时无音量转轮事件，鼠标滚轮/键盘仍生效。
export function onNativeEvent(
  type: NativeEvent,
  handler: () => void,
  options?: WheelOptions,
): () => void {
  let set = subscribers.get(type);
  if (!set) {
    set = new Set();
    subscribers.set(type, set);
  }
  set.add(handler);

  const offVolume = () => {
    const listener = (e: Event) => {
      const message = parseVolumeWheelDetail((e as CustomEvent<unknown>).detail);
      if (!message) return;
      notifyAnyInput();
      if (translateVolumeWheel(message) === type) dispatch(type);
    };
    window.addEventListener(VOLUME_WHEEL_EVENT, listener);
    return () => window.removeEventListener(VOLUME_WHEEL_EVENT, listener);
  };

  const offMouse = () => {
    const target = options?.element ?? window;
    const mouseHandler = (e: WheelEvent) => {
      if (options?.element) {
        if (e.target instanceof HTMLInputElement || e.target instanceof HTMLTextAreaElement) return;
        if (options.element && !options.element.contains(e.target as Node)) return;
      }
      if (options?.preventDefault) e.preventDefault();
      if (options?.stopPropagation) e.stopPropagation();
      notifyAnyInput();
      if (translateMouseWheel(e) === type) dispatch(type);
    };
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    target.addEventListener('wheel', mouseHandler as any, { passive: false });
    return () =>
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      target.removeEventListener('wheel', mouseHandler as any);
  };

  const offKey = () => {
    const keyHandler = (e: KeyboardEvent) => {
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
      if (translated === type) {
        e.preventDefault();
        dispatch(type);
      }
    };
    window.addEventListener('keydown', keyHandler);
    return () => window.removeEventListener('keydown', keyHandler);
  };

  const offV = offVolume();
  const offM = offMouse();
  const offK = offKey();
  return () => {
    offV();
    offM();
    offK();
    set.delete(handler);
  };
}
