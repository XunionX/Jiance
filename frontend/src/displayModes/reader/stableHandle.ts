/**
 * Copyright 2026 Arayuz
 * SPDX-License-Identifier: AGPL-3.0-only
 */

import { useImperativeHandle, useLayoutEffect, useRef } from 'react';
import type { ForwardedRef } from 'react';

/** 造一个只转发方法调用的外壳：每次读取成员时取 `holder.current` 指向的当前实现。 */
function createForwardingShell<T extends object>(holder: { current: T | null }): T {
  return new Proxy({} as T, {
    // 方法为闭包、不依赖 this，外壳只负责把成员转发给当前实现
    get: (_target, prop) => {
      const impl = holder.current as Record<PropertyKey, unknown> | null;
      return impl === null ? undefined : impl[prop];
    },
    has: (_target, prop) => {
      const impl = holder.current;
      return impl !== null && prop in impl;
    },
  });
}

/**
 * 命令式句柄的稳定外壳。
 *
 * 能力：
 * - 句柄身份恒定：同一个组件实例从挂载到卸载只交给宿主一个句柄对象
 * - 实现更新：每次提交后把最新实现换进外壳，方法调用时读到的永远是最近一次提交的实现
 *
 * 契约：
 * - 宿主按「句柄换代 = 实例变化」解释 ref 回调：句柄身份恒定，故 ref 只在实例挂载时收到
 *   句柄、卸载时收到 null，不随渲染反复 detach / attach
 * - `create()` 每次提交后都会被调用（只允许构造方法对象，不得有副作用）
 * - 外壳只转发方法调用：句柄成员一律是方法（不接受需要实例状态的属性值）
 */
export function useStableHandle<T extends object>(ref: ForwardedRef<T>, create: () => T): void {
  const implRef = useRef<T | null>(null);
  useLayoutEffect(() => {
    implRef.current = create();
  });
  const shellRef = useRef<T | null>(null);
  useImperativeHandle(ref, () => {
    if (shellRef.current === null) shellRef.current = createForwardingShell(implRef);
    return shellRef.current;
  }, []);
}
