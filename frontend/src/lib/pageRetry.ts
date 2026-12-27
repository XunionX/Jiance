/**
 * Copyright 2026 Arayuz
 * SPDX-License-Identifier: AGPL-3.0-only
 */

/**
 * 取页未就绪（202）的重试等待。
 *
 * 能力：
 * - 固定间隔等待：按统一间隔等待后兑现
 * - 中止响应：等待期间收到中止信号立即以 `AbortError` 拒绝
 *
 * 契约：
 * - 等待间隔唯一来源为 `PAGE_READY_RETRY_INTERVAL_MS`
 * - 正常兑现与中止都以移除监听收尾，中止后不再兑现
 */
export const PAGE_READY_RETRY_INTERVAL_MS = 5000;

/** 等待 `PAGE_READY_RETRY_INTERVAL_MS` 毫秒后兑现；`signal` 已中止或等待中中止时立即以 `AbortError` 拒绝。 */
export function waitPageReadyRetry(signal?: AbortSignal): Promise<void> {
  if (signal?.aborted) {
    return Promise.reject(new DOMException('请求已中止', 'AbortError'));
  }
  return new Promise<void>((resolve, reject) => {
    const onAbort = () => {
      clearTimeout(timer);
      reject(new DOMException('请求已中止', 'AbortError'));
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, PAGE_READY_RETRY_INTERVAL_MS);
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}
