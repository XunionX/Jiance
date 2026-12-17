/**
 * Copyright 2026 Arayuz
 * SPDX-License-Identifier: AGPL-3.0-only
 */

/**
 * 阅读器卷导航浮窗：以选中卡片为中心的滑窗卷列表，浏览相邻卷并跳转。
 *
 * 导航请求经 `onNavigate` 交由调用方处理；失败卷（failed）拦截跳转并提示。
 */
import { useState, useCallback, useRef, useEffect, useLayoutEffect } from 'react';
import { api, TRANSPARENT_IMG } from '@/api/client';
import { getNeighbors } from '@/components/Gallery/service';
import { CONTEXT_VOLUME_NAVIGATOR, onNativeEvent, pushContext } from '@/lib/native';
import styles from './VolumeNavigator.module.css';
import type { VolumeInfo } from '@/api/types';
import type { NavigatorSide } from '@/stores/frontendSettings';

/** 卷导航浮窗的对外契约（由调用方传入）。 */
interface VolumeNavigatorProps {
  /** 当前卷 ID，用于初始加载定位（around）与选中项查找 */
  volumeId: number;
  /** 浮窗出现的侧边 */
  side: NavigatorSide;
  /** 关闭回调；explicitlyClosed=true 表示显式关闭（如 Esc），避免鼠标边缘立即重新打开 */
  onClose: (explicitlyClosed?: boolean) => void;
  /** 导航回调；targetId 为要跳转的卷 ID */
  onNavigate: (targetId: number) => void;
}

// 浮窗行为常量：每次预加载条数、卡片尺寸/间距（用于计算容量 capacity）、鼠标离开自动关闭延迟。
const NAVIGATOR_PAGE_SIZE = 15;
const CARD_W = 120;
const CARD_H = 160;
const CARD_GAP = 8;
const CLOSE_DELAY_MS = 300;

/**
 * 滑窗切片算法：以选中项 selectedIdx 为中心取 cap 个槽位，
 * 越界槽位为不可见占位（blank）。
 */
function computeSlots(
  items: VolumeInfo[],
  selectedIdx: number,
  cap: number,
): Array<{ item: VolumeInfo | null; cacheIdx: number; isBlank: boolean }> {
  const half = Math.floor(cap / 2);
  const slots: Array<{ item: VolumeInfo | null; cacheIdx: number; isBlank: boolean }> = [];
  for (let off = 0; off < cap; off++) {
    const ci = selectedIdx - half + off;
    if (ci >= 0 && ci < items.length) {
      slots.push({ item: items[ci]!, cacheIdx: ci, isBlank: false });
    } else {
      slots.push({ item: null, cacheIdx: ci, isBlank: true });
    }
  }
  return slots;
}

export function VolumeNavigator({ volumeId, side, onClose, onNavigate }: VolumeNavigatorProps) {
    const [cachedItems, setCachedItems] = useState<VolumeInfo[]>([]);
    const [selectedIdx, setSelectedIdx] = useState(-1);
    const [hasPrev, setHasPrev] = useState(false);
    const [hasNext, setHasNext] = useState(false);
    const [loading, setLoading] = useState(true);
    const [capacity, setCapacity] = useState(0);
    const containerRef = useRef<HTMLDivElement>(null);
    const closeTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
    const mountedRef = useRef(true);
    const loadingMoreRef = useRef(false);

    // 失败卷（failed=true）导航拦截提示
    const [tipVisible, setTipVisible] = useState(false);
    const tipTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

    // Refs 保存最新状态供异步回调使用
    const cachedItemsRef = useRef<VolumeInfo[]>(cachedItems);
    const selectedIdxRef = useRef(selectedIdx);
    const hasPrevRef = useRef(hasPrev);
    const hasNextRef = useRef(hasNext);
    const capacityRef = useRef(capacity);

    useEffect(() => { cachedItemsRef.current = cachedItems; }, [cachedItems]);
    useEffect(() => { selectedIdxRef.current = selectedIdx; }, [selectedIdx]);
    useEffect(() => { hasPrevRef.current = hasPrev; }, [hasPrev]);
    useEffect(() => { hasNextRef.current = hasNext; }, [hasNext]);
    useEffect(() => { capacityRef.current = capacity; }, [capacity]);

    useEffect(() => {
      mountedRef.current = true; // StrictMode remount 时重置
      return () => {
        mountedRef.current = false;
      };
    }, []);

    useEffect(() => {
      return () => {
        if (closeTimerRef.current) clearTimeout(closeTimerRef.current);
        if (tipTimerRef.current) clearTimeout(tipTimerRef.current);
      };
    }, []);

    // 请求导航：失败卷（failed=true）阻止跳转并显示轻提示
    const requestNavigate = useCallback((targetId: number) => {
      const item = cachedItemsRef.current.find((v) => v.id === targetId);
      if (item?.failed) {
        setTipVisible(true);
        if (tipTimerRef.current) clearTimeout(tipTimerRef.current);
        tipTimerRef.current = setTimeout(() => setTipVisible(false), 2000);
        return;
      }
      onNavigate(targetId);
    }, [onNavigate]);

    // capacity 计算
    useLayoutEffect(() => {
      const el = containerRef.current;
      if (!el) return;

      const updateCapacity = () => {
        if (side === 'left' || side === 'right') {
          const avail = el.clientHeight - 32;
          const cap = Math.max(1, Math.floor(avail / (CARD_H + CARD_GAP)));
          setCapacity(cap % 2 === 0 ? cap - 1 : cap);
        } else {
          const avail = el.clientWidth - 32;
          const cap = Math.max(1, Math.floor(avail / (CARD_W + CARD_GAP)));
          setCapacity(cap % 2 === 0 ? cap - 1 : cap);
        }
      };

      updateCapacity();

      const ro = new ResizeObserver(updateCapacity);
      ro.observe(el);
      return () => ro.disconnect();
    }, [side]);

    // mount 加载初始数据
    useEffect(() => {
      if (capacity <= 0) return;
      let cancelled = false;

      (async () => {
        setLoading(true);
        try {
          const count = capacity + 2 * NAVIGATOR_PAGE_SIZE;
          const res = await getNeighbors(volumeId, { count, direction: 'around' });
          if (!mountedRef.current || cancelled) return;
          setCachedItems(res.items);
          setHasPrev(res.has_prev);
          setHasNext(res.has_next);
          const idx = res.items.findIndex((v) => v.id === volumeId);
          setSelectedIdx(idx >= 0 ? idx : 0);
        } catch {
          if (!mountedRef.current || cancelled) return;
        } finally {
          if (mountedRef.current && !cancelled) {
            setLoading(false);
          }
        }
      })();

      return () => { cancelled = true; };
    }, [volumeId, capacity]);

    // 预加载
    const checkPreload = useCallback(async () => {
      if (loadingMoreRef.current) return;
      const items = cachedItemsRef.current;
      const idx = selectedIdxRef.current;
      const cap = capacityRef.current;
      if (cap <= 0 || items.length === 0 || idx < 0) return;

      const windowStart = idx - Math.floor(cap / 2);
      const windowEnd = idx + Math.floor(cap / 2);
      const needsPrev = windowStart <= 1 && hasPrevRef.current;
      const needsNext = windowEnd >= items.length - 2 && hasNextRef.current;

      if (!needsPrev && !needsNext) return;

      loadingMoreRef.current = true;
      try {
        if (needsPrev && items.length > 0) {
          const firstItem = items[0];
          if (firstItem) {
            const res = await getNeighbors(firstItem.id, {
              count: NAVIGATOR_PAGE_SIZE,
              direction: 'prev',
            });
            if (!mountedRef.current) return;
            if (res.items.length > 0) {
              const existingIds = new Set(items.map(i => i.id));
              const newItems = res.items.filter(item => !existingIds.has(item.id));
              if (newItems.length === 0) return;
              setCachedItems((prev) => [...newItems, ...prev]);
              setSelectedIdx((prev) => prev + newItems.length);
            }
            setHasPrev(res.has_prev);
            setHasNext(res.has_next);
          }
        }
        // 再次检查 hasNext（可能在 prev 加载后有变化）
        const itemsNow = cachedItemsRef.current;
        if (needsNext && hasNextRef.current && itemsNow.length > 0) {
          const lastItem = itemsNow[itemsNow.length - 1];
          if (lastItem) {
            const res = await getNeighbors(lastItem.id, {
              count: NAVIGATOR_PAGE_SIZE,
              direction: 'next',
            });
            if (!mountedRef.current) return;
            if (res.items.length > 0) {
              const existingIds = new Set(itemsNow.map(i => i.id));
              const newItems = res.items.filter(item => !existingIds.has(item.id));
              if (newItems.length > 0) {
                setCachedItems((prev) => [...prev, ...newItems]);
              }
            }
            setHasPrev(res.has_prev);
            setHasNext(res.has_next);
          }
        }
      } catch {
        // 忽略预加载错误
      } finally {
        loadingMoreRef.current = false;
      }
    }, []);

    useEffect(() => {
      if (selectedIdx < 0 || capacity <= 0) return;
      checkPreload();
      // eslint-disable-next-line react-hooks/exhaustive-deps
    }, [selectedIdx, capacity]);

    // 弹层为「输入上下文」：方向键/滚轮统一翻译为翻卷（移动选中项），Enter=确认、Esc=取消。
    // 卸载时自动还原上下文（栈）。
    useEffect(() => pushContext({ mode: CONTEXT_VOLUME_NAVIGATOR, side }), [side]);

    // 统一业务事件：翻卷上/下 → 移动选中项。滚轮限定在弹层元素上消费，
    // preventDefault 阻止默认滚动、stopPropagation 阻止冒泡到上层监听。
    useEffect(() => {
      const off = onNativeEvent('turn_volume_up', () => {
        if (selectedIdxRef.current > 0) {
          setSelectedIdx(selectedIdxRef.current - 1);
        }
      }, { element: containerRef.current, preventDefault: true, stopPropagation: true });
      return off;
    }, []);

    useEffect(() => {
      const off = onNativeEvent('turn_volume_down', () => {
        if (selectedIdxRef.current < cachedItemsRef.current.length - 1) {
          setSelectedIdx(selectedIdxRef.current + 1);
        }
      }, { element: containerRef.current, preventDefault: true, stopPropagation: true });
      return off;
    }, []);

    // 统一业务事件：确认（Enter）→ 打开选中卷
    useEffect(() => {
      const off = onNativeEvent('confirm', () => {
        const targetId = cachedItemsRef.current[selectedIdxRef.current]?.id;
        if (targetId !== undefined) {
          requestNavigate(targetId);
        }
      });
      return off;
    }, [requestNavigate]);

    // 统一业务事件：取消（Esc）→ 明确关闭弹层（防止鼠标边缘立即重新打开）
    useEffect(() => {
      const off = onNativeEvent('cancel', () => {
        onClose(true);
      });
      return off;
    }, [onClose]);

    // 鼠标事件
    const handleMouseLeave = useCallback(() => {
      if (closeTimerRef.current) clearTimeout(closeTimerRef.current);
      closeTimerRef.current = setTimeout(() => {
        onClose();
      }, CLOSE_DELAY_MS);
    }, [onClose]);

    const handleMouseEnter = useCallback(() => {
      if (closeTimerRef.current) {
        clearTimeout(closeTimerRef.current);
        closeTimerRef.current = null;
      }
    }, []);

    const slots = computeSlots(cachedItems, selectedIdx, capacity);

    return (
      <div
        ref={containerRef}
        className={`${styles.navigator} ${styles[side] || ''}`}
        data-testid="volume-navigator"
        onMouseLeave={handleMouseLeave}
        onMouseEnter={handleMouseEnter}
      >
        {loading ? (
          <div className={styles.loading}>加载中...</div>
        ) : (
          <div className={styles.strip}>
            {slots.map((slot, i) => (
              <div
                key={slot.isBlank ? `b-${i}` : `v-${slot.item!.id}`}
                className={`${styles.card} ${!slot.isBlank && slot.cacheIdx === selectedIdx ? styles.selected : ''} ${slot.isBlank ? styles.blank : ''}`}
                data-testid={
                  slot.isBlank
                    ? 'navigator-card-blank'
                    : slot.cacheIdx === selectedIdx
                      ? 'navigator-card-selected'
                      : 'navigator-card'
                }
                data-volume-id={slot.isBlank ? undefined : slot.item!.id}
                onClick={() => {
                  if (!slot.isBlank && slot.item) {
                    requestNavigate(slot.item.id);
                  }
                }}
              >
                {!slot.isBlank && slot.item && (
                  <>
                    <img
                      src={slot.item.failed ? TRANSPARENT_IMG : api.volumes.getThumbnailUrl(slot.item.id, 0)}
                      alt=""
                      className={styles.thumb}
                      draggable={false}
                      onError={(e) => {
                        (e.target as HTMLImageElement).src = '';
                      }}
                    />
                    {slot.item.failed && (
                      <div className={styles.failedBadge} data-testid="volume-failed-badge">
                        不可用
                      </div>
                    )}
                  </>
                )}
              </div>
            ))}
          </div>
        )}

        {tipVisible && (
          <div className={styles.unavailableTip} data-testid="volume-unavailable-tip">
            该卷不可用
          </div>
        )}
      </div>
  );
}
