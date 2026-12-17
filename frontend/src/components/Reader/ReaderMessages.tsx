/**
 * Copyright 2026 Arayuz
 * SPDX-License-Identifier: AGPL-3.0-only
 */

/**
 * 阅读器消息窗口。
 *
 * 能力：
 * - 呈现消息列表：每条一行，分「消息内容」「状态」「详情按钮」三列
 * - 按需打开某条消息的详情弹窗（复用 Overlay）
 * - 无消息时整体不渲染（窗口自动隐藏）
 *
 * 契约：
 * - 条目状态可缺省：一次性提示没有状态，该行不渲染状态列，只呈现内容与详情（若有）
 * - 状态列呈现状态代码值对应的中文文案（`pending` → 进行中、`done` → 完成、`failed` → 失败）
 * - 详情按钮（第三列）仅在该条详情非空时渲染；不带详情的条目不渲染第三列内容；
 *   按钮为图标按钮（图形本身为装饰性，语义由 `title` / `aria-label` 提供），定位靠其 `data-testid`
 * - 消息按到达顺序自上而下排列（新消息在下），窗口不设最大高度
 * - 无手动关闭入口、无开关；消息的进入、状态与计时由消息服务持有，本组件只读呈现
 * - 详情弹窗：点击详情按钮打开该条详情（本组件持有「正在查看的消息标识」）；面板渲染
 *   详情内容（文本保留换行，任意呈现内容原样呈现）；弹窗打开期间暂停全部消息计时、
 *   关闭后按各自剩余时间继续
 * - 正在查看的条目被删除 / 清空、或其详情消失（同一对象重新进入进行中）时，弹窗自动关闭
 *   （不残留指向已变更条目的弹窗）
 * - 状态暴露（供 e2e 断言）：窗口本体 data-testid="reader-messages"（无消息时不在 DOM 中）；
 *   单条条目 data-testid="reader-message"，data-status = 状态代码值
 *   （`pending` / `done` / `failed`），无状态条目不出现该属性；行内子元素：消息内容列
 *   data-testid="reader-message-text"、状态列 data-testid="reader-message-status"（仅在有状态的条目上）、
 *   详情按钮 data-testid="reader-message-detail-btn"、详情内容 data-testid="reader-message-detail"
 */
import { useCallback, useEffect, useState } from 'react';
import { DetailIcon } from '@/components/icons';
import { Overlay } from '@/components/Overlay/Overlay';
import { messageService, useMessageList } from './messageService';
import type { ReaderMessageStatus } from './messageService';
import styles from './ReaderMessages.module.css';

/** 状态代码值 → 展示文案。 */
const STATUS_LABEL: Record<ReaderMessageStatus, string> = {
  pending: '进行中',
  done: '完成',
  failed: '失败',
};

export function ReaderMessages() {
  const list = useMessageList();
  // 正在查看的消息标识；null = 未打开详情弹窗
  const [viewingId, setViewingId] = useState<string | null>(null);

  // 正在查看的条目由消息列表实时派生：条目被删除 / 清空、或详情消失时详情为空，弹窗随之关闭
  const viewingMessage = viewingId === null ? null : (list.find((m) => m.id === viewingId) ?? null);
  const detail = viewingMessage?.detail ?? null;
  const detailOpen = detail !== null;

  // 详情消失（条目被删除 / 清空 / 同一对象重新进入进行中）时清掉查看目标（渲染期对齐；
  // 不在 effect 内 setState，避免级联渲染），避免该条再次携带详情时误重开
  if (viewingId !== null && detail === null) {
    setViewingId(null);
  }

  // 弹窗打开期间暂停全部消息计时，关闭（含组件卸载）时恢复；随打开状态成对执行，多次开关各自成对
  useEffect(() => {
    if (!detailOpen) return;
    messageService.pauseTimers();
    return () => messageService.resumeTimers();
  }, [detailOpen]);

  const closeDetail = useCallback(() => setViewingId(null), []);

  if (list.length === 0) return null;

  return (
    <>
      <div className={styles.window} data-testid="reader-messages">
        {list.map((message) => (
          <div
            key={message.id}
            className={styles.row}
            data-testid="reader-message"
            data-status={message.status ?? undefined}
          >
            <span className={styles.text} data-testid="reader-message-text">
              {message.text}
            </span>
            {message.status !== null && (
              <span className={styles.status} data-testid="reader-message-status">
                {STATUS_LABEL[message.status]}
              </span>
            )}
            {message.detail !== null && (
              <button
                type="button"
                className={styles.detailBtn}
                data-testid="reader-message-detail-btn"
                onClick={() => setViewingId(message.id)}
                title="消息详情"
                aria-label="消息详情"
              >
                <DetailIcon className={styles.detailIcon} />
              </button>
            )}
          </div>
        ))}
      </div>
      {/* 详情弹窗复用 Overlay；包一层重新开启指针事件的容器——本组件挂在控件行浮层容器内，
          该容器整体不接收指针事件（见 ReaderChrome .overlay），其内 Overlay 遮罩需重新开启
          才能点击（同卷信息浮窗 .infoBackdrop / .infoPopup 的做法）。容器自身不占位。 */}
      <div className={styles.detailLayer}>
        <Overlay open={detailOpen} onClose={closeDetail} title="消息详情">
          {detail !== null && (
            <div className={styles.detail} data-testid="reader-message-detail">
              {detail}
            </div>
          )}
        </Overlay>
      </div>
    </>
  );
}
