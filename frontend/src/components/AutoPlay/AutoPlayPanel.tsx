/**
 * Copyright 2026 Arayuz
 * SPDX-License-Identifier: AGPL-3.0-only
 */

import { useEffect, useCallback, useRef, useState } from 'react';
import { CONTEXT_MODAL, CONTEXT_READER, getContext, onNativeEvent, pushContext } from '@/lib/native';
import { getLastAutoPlayOptions, useAutoPlayStore } from './service';
import styles from './AutoPlayPanel.module.css';

/// 自动播放配置面板：面板开合与两项输入（间隔、是否自动换卷）都是本组件自己的状态。
/// 打开时按自动播放服务记录的最后一组启动参数回填，点开始时经
/// `start({ interval, nextVolume })` 一次性交出。挂载期间订阅 `open_auto_play` 业务事件，
/// 事件到达即打开面板（阅读上下文被覆盖时不响应，对齐键盘消费守卫）。
/// 打开期间推入 modal 上下文，并在打开瞬间聚焦速度输入框全选一次
/// （输入过程不重跑 effect，confirm 经 ref 读取最新回调）。
export function AutoPlayPanel() {
  const [open, setOpen] = useState(false);
  const [intervalInput, setIntervalInput] = useState('');
  const [nextVolume, setNextVolume] = useState(true);
  const inputRef = useRef<HTMLInputElement>(null);

  const handleOpen = useCallback(() => {
    // 阅读上下文被覆盖（卷导航/其他弹层）时不响应，对齐键盘消费守卫
    if (getContext().mode !== CONTEXT_READER) return;
    const options = getLastAutoPlayOptions();
    setIntervalInput(String(options.interval));
    setNextVolume(options.nextVolume);
    setOpen(true);
  }, []);

  const handleStart = useCallback(() => {
    const n = parseFloat(intervalInput);
    if (!(n > 0)) return;
    useAutoPlayStore.getState().start({ interval: n, nextVolume });
    setOpen(false);
  }, [intervalInput, nextVolume]);

  const handleClose = useCallback(() => {
    setOpen(false);
  }, []);

  // 业务事件订阅随组件挂载/卸载成对安装与撤销
  useEffect(() => onNativeEvent('open_auto_play', handleOpen), [handleOpen]);

  // 最新回调经 ref 桥接（每次渲染后同步）：confirm 监听读取 ref 内的最新闭包。
  const handleStartRef = useRef(handleStart);
  useEffect(() => {
    handleStartRef.current = handleStart;
  });

  useEffect(() => {
    if (!open) return;
    const restore = pushContext({ mode: CONTEXT_MODAL, enterConfirm: true });
    const offConfirm = onNativeEvent('confirm', () => handleStartRef.current());
    const offCancel = onNativeEvent('cancel', handleClose);
    // 激活瞬间聚焦并全选一次；输入过程中 effect 不重跑（不再 focus/select/重复注册监听）。
    inputRef.current?.focus();
    inputRef.current?.select();
    return () => {
      offConfirm();
      offCancel();
      restore();
    };
  }, [open, handleClose]);

  if (!open) return null;

  return (
    <div
      className={styles.backdrop}
      onPointerDown={handleClose}
      data-testid="auto-play-backdrop"
    >
      <div
        className={styles.panel}
        onPointerDown={(e) => e.stopPropagation()}
        data-testid="auto-play-panel"
      >
        <label className={styles.label} htmlFor="auto-play-interval">
          速度
        </label>
        <input
          ref={inputRef}
          id="auto-play-interval"
          className={styles.input}
          type="number"
          step="0.01"
          min="0.01"
          value={intervalInput}
          onChange={(e) => setIntervalInput(e.target.value)}
        />
        <span className={styles.suffix}>秒</span>
        <input
          id="auto-play-next-volume"
          className={styles.checkbox}
          type="checkbox"
          checked={nextVolume}
          onChange={(e) => setNextVolume(e.target.checked)}
        />
        <label className={styles.label} htmlFor="auto-play-next-volume">
          自动换卷
        </label>
        <button
          className={styles.startButton}
          onClick={handleStart}
          data-testid="auto-play-start"
          type="button"
        >
          ▶ 开始播放
        </button>
      </div>
    </div>
  );
}
