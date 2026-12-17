/**
 * Copyright 2026 Arayuz
 * SPDX-License-Identifier: AGPL-3.0-only
 */

import type { NativeEvent } from './events';
import type { NavigatorSide } from '@/stores/frontendSettings';

/// 输入上下文标识：各上下文模式取值的唯一来源，NativeContext 联合类型由这些常量派生。
export const CONTEXT_READER = 'reader';
export const CONTEXT_VOLUME_NAVIGATOR = 'volume_navigator';
export const CONTEXT_MODAL = 'modal';

/// 输入上下文：决定同一原始消息（方向键/滚轮/Enter 等）翻译成哪个业务事件。
/// - `reader`（CONTEXT_READER）：阅读器/画廊（默认）。方向键/滚轮 → 翻页/翻卷，Esc → 返回，J → 请求跳转，A → 自动播放面板。
/// - `volume_navigator`（CONTEXT_VOLUME_NAVIGATOR）：卷导航弹层。方向键/滚轮 → 翻卷（移动选中项），Enter → 确认，Esc → 取消。
/// - `modal`（CONTEXT_MODAL）：模态弹窗（Overlay/自动播放面板等）。Esc → 取消；`enterConfirm` 为 true 时 Enter → 确认；
///   其余键不映射。文本输入目标在该上下文下放行（见 `passesTextInput`），输入框内 Esc/Enter 也走业务事件。
export type NativeContext =
  | { mode: typeof CONTEXT_READER }
  | { mode: typeof CONTEXT_VOLUME_NAVIGATOR; side: NavigatorSide }
  | { mode: typeof CONTEXT_MODAL; enterConfirm?: boolean };

const contextStack: NativeContext[] = [{ mode: CONTEXT_READER }];

/// 当前激活上下文（栈顶）。默认 reader。
export function getContext(): NativeContext {
  return contextStack[contextStack.length - 1] ?? { mode: CONTEXT_READER };
}

/// 文本输入目标（input/textarea）中的按键是否放行进入业务事件分发：
/// 仅 modal 上下文放行——其映射（确认/取消）本就是表单语义；其余上下文中
/// 输入框内的按键属于打字，不触发全局动作。
export function passesTextInput(): boolean {
  return getContext().mode === CONTEXT_MODAL;
}

/// 推入上下文（如弹层打开），返回还原函数。栈保证嵌套上下文退出后回到上层。
export function pushContext(ctx: NativeContext): () => void {
  contextStack.push(ctx);
  return () => {
    if (contextStack.length > 1) contextStack.pop();
  };
}

/// 桌面壳音量转轮的原始消息负载。
export type VolumeWheelMessage = 'next' | 'prev';

/// 桌面壳注入音量转轮事件的自定义事件名。
export const VOLUME_WHEEL_EVENT = 'jiance-volume-wheel';

/// 解析桌面壳注入的音量转轮消息负载：仅接受 'next' | 'prev'，其余视为无效（防注入/脏数据）。
export function parseVolumeWheelDetail(detail: unknown): VolumeWheelMessage | null {
  if (detail === 'next' || detail === 'prev') return detail;
  return null;
}

/// 滚轮方向（down/up）→ 业务事件，按当前上下文：reader → 翻页，volume_navigator → 翻卷。
function translateWheelDirection(dir: 'down' | 'up'): NativeEvent {
  const volume = getContext().mode === CONTEXT_VOLUME_NAVIGATOR;
  if (dir === 'down') return volume ? 'turn_volume_down' : 'turn_page_down';
  return volume ? 'turn_volume_up' : 'turn_page_up';
}

/// 事件翻译：鼠标滚轮（DOM `wheel`）→ 业务事件（`deltaY` 正→down、负→up，再按上下文）。
export function translateMouseWheel(e: WheelEvent): NativeEvent {
  return translateWheelDirection(e.deltaY > 0 ? 'down' : 'up');
}

/// 事件翻译：音量转轮消息 → 业务事件（`next`→down、`prev`→up，再按上下文）。
export function translateVolumeWheel(message: VolumeWheelMessage): NativeEvent {
  return translateWheelDirection(message === 'next' ? 'down' : 'up');
}

/// 事件翻译：键盘（DOM `keydown`）→ 业务事件，按当前上下文。返回 null 表示该键不映射
/// 到任何业务事件（由使用方按需自行处理）。`request_navigate` 当前无目标负载（打开跳转入口）。
export function translateKeyDown(e: KeyboardEvent): NativeEvent | null {
  const ctx = getContext();
  if (ctx.mode === CONTEXT_MODAL) {
    // 模态弹窗：Esc=取消；enterConfirm 时 Enter=确认。其余键不映射（不触发底层动作）。
    if (e.key === 'Escape') return 'cancel';
    if (ctx.enterConfirm && e.key === 'Enter') return 'confirm';
    return null;
  }
  if (ctx.mode === CONTEXT_VOLUME_NAVIGATOR) {
    const vertical = ctx.side === 'left' || ctx.side === 'right';
    if (vertical) {
      if (e.key === 'ArrowUp') return 'turn_volume_up';
      if (e.key === 'ArrowDown') return 'turn_volume_down';
    } else {
      if (e.key === 'ArrowLeft') return 'turn_volume_up';
      if (e.key === 'ArrowRight') return 'turn_volume_down';
    }
    if (e.key === 'Enter') return 'confirm';
    if (e.key === 'Escape') return 'cancel';
    return null;
  }
  switch (e.key) {
    case 'ArrowRight':
      return 'turn_page_down';
    case 'ArrowLeft':
      return 'turn_page_up';
    case 'ArrowUp':
      return 'turn_volume_up';
    case 'ArrowDown':
      return 'turn_volume_down';
    case 'Escape':
      return 'back';
    case 'j':
    case 'J':
      return 'request_navigate';
    case 'a':
    case 'A':
      return 'open_auto_play';
    case 't':
    case 'T':
      return 'toggle_translation';
    default:
      return null;
  }
}