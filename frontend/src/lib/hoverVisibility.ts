/**
 * Copyright 2026 Arayuz
 * SPDX-License-Identifier: AGPL-3.0-only
 */

/**
 * 悬停面板显隐与全局单一活跃面板协调。
 *
 * 能力：
 * - 入口与浮层的指针进出控制浮层显隐，另提供立即显示与立即隐藏操作
 * - 进出延迟定时与延迟内取消
 * - 任意时刻最多一个悬停面板可见：新面板显示时立即隐藏当前活跃面板
 *
 * 契约：
 * - 仅响应鼠标指针，其他指针类型的事件忽略
 * - 进入入口延迟到点后显示（延迟不为正时立即显示）；离开入口或浮层延迟到点后隐藏
 * - 延迟内重新进入入口或浮层取消待隐藏；卸载时清除全部未到期定时器并释放活跃占位
 * - 必须在 HoverPanelProvider 内使用，缺失时抛出错误
 */
import {
  createContext,
  createElement,
  useCallback,
  useContext,
  useEffect,
  useRef,
  useState,
} from 'react';

export interface HoverVisibilityOptions {
  openDelayMs?: number;
  closeDelayMs?: number;
}

export interface HoverVisibilityResult {
  visible: boolean;
  show: () => void;
  hide: () => void;
  anchorProps: {
    onPointerEnter: (event: React.PointerEvent) => void;
    onPointerLeave: (event: React.PointerEvent) => void;
  };
  panelProps: {
    onPointerEnter: (event: React.PointerEvent) => void;
    onPointerLeave: (event: React.PointerEvent) => void;
  };
}

interface HoverPanelCoordinator {
  claim: (owner: symbol, dismiss: () => void) => void;
  release: (owner: symbol) => void;
}

const HoverPanelContext = createContext<HoverPanelCoordinator | null>(null);

/**
 * 悬停面板的全局单一活跃协调器：同一时刻只允许一个悬停面板可见，后来者优先。
 *
 * 新面板占位时立即隐藏当前活跃面板；释放只清除自己占用的槽位。
 */
export function HoverPanelProvider({ children }: { children: React.ReactNode }): React.ReactElement {
  const activeRef = useRef<{ owner: symbol; dismiss: () => void } | null>(null);
  const [coordinator] = useState<HoverPanelCoordinator>(() => ({
    claim(owner, dismiss) {
      const active = activeRef.current;
      if (active !== null && active.owner !== owner) {
        active.dismiss();
      }
      activeRef.current = { owner, dismiss };
    },
    release(owner) {
      if (activeRef.current?.owner === owner) activeRef.current = null;
    },
  }));
  return createElement(HoverPanelContext.Provider, { value: coordinator }, children);
}

/**
 * 控制浮层的悬停显隐状态。
 *
 * 进出延迟默认均为 300 毫秒，进入延迟不为正时移入立即显示；`anchorProps` 绑定入口，
 * `panelProps` 绑定浮层，`show` / `hide` 立即显示 / 隐藏并占用 / 释放活跃占位。
 */
export function useHoverVisibility({
  openDelayMs = 300,
  closeDelayMs = 300,
}: HoverVisibilityOptions = {}): HoverVisibilityResult {
  const coordinator = useContext(HoverPanelContext);
  if (coordinator === null) {
    throw new Error('useHoverVisibility 必须在 HoverPanelProvider 内使用');
  }
  const [owner] = useState(() => Symbol('hover-panel'));
  const [visible, setVisible] = useState(false);
  const visibleRef = useRef(false);
  const openTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const closeTimer = useRef<ReturnType<typeof setTimeout> | null>(null);

  const clearOpen = useCallback(() => {
    if (openTimer.current !== null) {
      clearTimeout(openTimer.current);
      openTimer.current = null;
    }
  }, []);

  const clearClose = useCallback(() => {
    if (closeTimer.current !== null) {
      clearTimeout(closeTimer.current);
      closeTimer.current = null;
    }
  }, []);

  const hide = useCallback(() => {
    clearOpen();
    clearClose();
    visibleRef.current = false;
    setVisible(false);
    coordinator.release(owner);
  }, [clearOpen, clearClose, coordinator, owner]);

  const makeVisible = useCallback(() => {
    coordinator.claim(owner, hide);
    visibleRef.current = true;
    setVisible(true);
  }, [coordinator, owner, hide]);

  const show = useCallback(() => {
    clearOpen();
    clearClose();
    makeVisible();
  }, [clearOpen, clearClose, makeVisible]);

  const onAnchorEnter = useCallback(
    (event: React.PointerEvent) => {
      if (event.pointerType !== 'mouse') return;
      clearClose();
      if (visibleRef.current || openTimer.current !== null) return;
      if (openDelayMs <= 0) {
        makeVisible();
        return;
      }
      openTimer.current = setTimeout(() => {
        openTimer.current = null;
        makeVisible();
      }, openDelayMs);
    },
    [clearClose, openDelayMs, makeVisible],
  );

  const onAnchorLeave = useCallback(
    (event: React.PointerEvent) => {
      if (event.pointerType !== 'mouse') return;
      clearOpen();
      if (!visibleRef.current) return;
      clearClose();
      closeTimer.current = setTimeout(() => {
        closeTimer.current = null;
        hide();
      }, closeDelayMs);
    },
    [clearOpen, clearClose, closeDelayMs, hide],
  );

  const onPanelEnter = useCallback(
    (event: React.PointerEvent) => {
      if (event.pointerType !== 'mouse') return;
      clearOpen();
      clearClose();
    },
    [clearOpen, clearClose],
  );

  const onPanelLeave = useCallback(
    (event: React.PointerEvent) => {
      if (event.pointerType !== 'mouse') return;
      if (!visibleRef.current) return;
      clearClose();
      closeTimer.current = setTimeout(() => {
        closeTimer.current = null;
        hide();
      }, closeDelayMs);
    },
    [clearClose, closeDelayMs, hide],
  );

  useEffect(() => {
    return () => {
      clearOpen();
      clearClose();
      coordinator.release(owner);
    };
  }, [clearOpen, clearClose, coordinator, owner]);

  return {
    visible,
    show,
    hide,
    anchorProps: { onPointerEnter: onAnchorEnter, onPointerLeave: onAnchorLeave },
    panelProps: { onPointerEnter: onPanelEnter, onPointerLeave: onPanelLeave },
  };
}
