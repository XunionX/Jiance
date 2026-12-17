/**
 * Copyright 2026 Arayuz
 * SPDX-License-Identifier: AGPL-3.0-only
 */

/// 统一事件注册表：各输入来源（鼠标、桌面壳音量转轮、键盘、未来更多媒体键/手势等）的
/// 原始消息，经「事件翻译」统一成这里的业务动作后，由「事件消费」分发给使用方。
/// 新增输入来源时只需在翻译层补映射；新增业务动作时在此扩展枚举，使用方消费逻辑不变。
/// 界面入口也可直接发射业务动作，消费方同样不区分来源。
///
/// 本表是消息系统唯一的协议声明——键即事件名，值即负载类型（undefined = 纯命令）。
/// 新增事件 = 在 NativeEventPayloads 里加一行；`NativeEvent` 联合自动派生，
/// 无需维护第二份名单。

/// 事件负载表：无负载事件为 undefined；`request_navigate` 携带跳转目标。
export interface NativeEventPayloads {
  turn_page_up: undefined; // 翻页上（上一页）
  turn_page_down: undefined; // 翻页下（下一页）
  turn_volume_up: undefined; // 翻卷上（上一卷）
  turn_volume_down: undefined; // 翻卷下（下一卷）
  confirm: undefined; // 确认
  cancel: undefined; // 取消
  back: undefined; // 返回
  request_navigate: { target: string | number }; // 请求跳转
  open_auto_play: undefined; // 打开自动播放面板
  toggle_translation: undefined; // 切换自动翻译开关
}

export type NativeEvent = keyof NativeEventPayloads;
