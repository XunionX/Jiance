/**
 * Copyright 2026 Arayuz
 * SPDX-License-Identifier: AGPL-3.0-only
 */

/**
 * 换屏过程中的逐帧采样与挂载观察助手（页面内取样，供断言「过渡期」内的瞬时状态）。
 *
 * 能力：
 * - 逐帧采样：页码标签文本、中心槽渲染盒中心 x、图片对象数量与其中冻结的数量、在播 canvas 数量、
 *   中心槽播放层进度条是否在场、中心槽 canvas 左上像素
 * - 挂载观察：记录观察窗口内新插入的图片对象，以及它们挂载后是否处于冻结
 * - 采样窗口由调用方给定（只决定观察多久，不参与任何产品判定）
 *
 * 契约：
 * - 只读页面：只在页面内安装采样器 / 观察器并读 DOM，不注入业务状态、不改产品时序
 * - 观察对象是可见的 DOM 事实（`data-testid` / `data-frozen` / `data-state`），与产品内部分支无关
 * - 用法固定为「安装 → 执行动作 → 取结果」：逐帧采样与挂载观察各自有安装 / 取结果两个入口
 * - 逐帧采样取 `requestAnimationFrame` 节拍（换屏过渡期间逐帧取到中间状态，不靠轮询猜时机）；
 *   挂载观察取 `MutationObserver`（挂载即刻记录，不依赖帧节拍）
 */
import type { Page } from '@playwright/test';

/** 一帧样本 */
export interface ScrollTransitionSample {
  /** 采样时刻（页面内 `performance.now()`） */
  readonly at: number;
  /** 页码标签文本（无标签为空串） */
  readonly label: string;
  /** 阅读器内图片对象数量 */
  readonly imageCount: number;
  /** 其中处于冻结（`data-frozen="true"`）的数量 */
  readonly frozenCount: number;
  /** 其中在播（canvas `data-state="playing"`）的数量 */
  readonly playingCount: number;
  /** 中心槽播放层进度条是否在场（中心槽无已就绪动图或处于冻结时为 false） */
  readonly progressVisible: boolean;
  /** 中心槽（`scroll-center-cell`）渲染盒中心 x；无中心槽为 null */
  readonly centerX: number | null;
  /** 中心槽 canvas 左上像素；无中心槽 canvas 或读不到时为 null */
  readonly centerPixel: [number, number, number] | null;
}

/** 页面内采样器安装点（仅测试读写，产品代码不引用） */
const PROBE_KEY = '__JIANCE_E2E_SCROLL_PROBE';

export interface ProbeOptions {
  /** 最长采样窗口（ms）：到点自动停止 */
  readonly windowMs?: number;
}

/** 安装逐帧采样器（同一页面重复安装会重置上一次的样本）。 */
export async function startScrollTransitionProbe(page: Page, options: ProbeOptions = {}): Promise<void> {
  const windowMs = options.windowMs ?? 3000;
  await page.evaluate(
    ({ key, windowMs }) => {
      const samples: unknown[] = [];
      const state = { samples, stopped: false };
      (window as unknown as Record<string, unknown>)[key] = state;
      const startedAt = performance.now();

      const sample = () => {
        const label = document.querySelector('[data-testid="pager-label"]')?.textContent?.trim() ?? '';
        const root = document.querySelector('[data-testid="reader-view"]');
        const center = document.querySelector('[data-testid="scroll-center-cell"]');
        const images = root ? Array.from(root.querySelectorAll('[data-testid="smart-image"]')) : [];
        const canvases = root ? Array.from(root.querySelectorAll('canvas')) : [];
        const rect = center?.getBoundingClientRect() ?? null;
        const centerCanvas = center?.querySelector('canvas') ?? null;
        let centerPixel: [number, number, number] | null = null;
        if (centerCanvas instanceof HTMLCanvasElement) {
          const ctx = centerCanvas.getContext('2d');
          if (ctx) {
            const d = ctx.getImageData(0, 0, 1, 1).data;
            centerPixel = [d[0] ?? 0, d[1] ?? 0, d[2] ?? 0];
          }
        }
        samples.push({
          at: performance.now(),
          label,
          imageCount: images.length,
          frozenCount: images.filter((el) => el.getAttribute('data-frozen') === 'true').length,
          playingCount: canvases.filter((c) => c.getAttribute('data-state') === 'playing').length,
          progressVisible: center?.querySelector('[data-testid="smart-image-play-progress"]') !== null,
          centerX: rect ? rect.x + rect.width / 2 : null,
          centerPixel,
        });
        if (!state.stopped && performance.now() - startedAt < windowMs) requestAnimationFrame(sample);
      };
      requestAnimationFrame(sample);
    },
    { key: PROBE_KEY, windowMs },
  );
}

/** 停止采样并取回全部样本（按时间顺序）；未安装过时返回空列表。 */
export async function stopScrollTransitionProbe(page: Page): Promise<ScrollTransitionSample[]> {
  return (await page.evaluate((key) => {
    const state = (window as unknown as Record<string, unknown>)[key] as
      | { samples: unknown[]; stopped: boolean }
      | undefined;
    if (!state) return [];
    state.stopped = true;
    return state.samples;
  }, PROBE_KEY)) as ScrollTransitionSample[];
}

/** 一次图片对象挂载的观察结果 */
export interface ImageMountSample {
  /** 挂载时刻（页面内 `performance.now()`） */
  readonly at: number;
  /** 挂载后被观察到处于冻结（装饰属性曾为 `true`） */
  readonly frozen: boolean;
}

/** 页面内图片挂载观察器的安装点（仅测试读写，产品代码不引用） */
const MOUNT_KEY = '__JIANCE_E2E_IMAGE_MOUNT';

/**
 * 安装图片挂载观察器（同一页面重复安装会重置上一次的结果）。
 *
 * 观察插入的 `[data-testid="smart-image"]` 及其 `data-frozen` 属性变化：插入后属性为 `true`、
 * 或属性随后被移除时旧值为 `true`，都记为「挂载时处于冻结」——后者覆盖「挂载与解冻落在同一批
 * 观察记录里」的情形。
 */
export async function startImageMountObserver(page: Page): Promise<void> {
  await page.evaluate((key) => {
    const mounts: Array<{ at: number; frozen: boolean }> = [];
    const entries = new Map<HTMLElement, { at: number; frozen: boolean }>();
    const state = { mounts };
    (window as unknown as Record<string, unknown>)[key] = state;

    const register = (image: HTMLElement) => {
      if (entries.has(image)) return;
      const entry = { at: performance.now(), frozen: image.getAttribute('data-frozen') === 'true' };
      entries.set(image, entry);
      mounts.push(entry);
    };

    const observer = new MutationObserver((records) => {
      for (const record of records) {
        if (record.type === 'attributes' && record.target instanceof HTMLElement) {
          const entry = entries.get(record.target);
          if (!entry) continue;
          // 属性变化时 new 值为 true → 冻结过；oldValue 为 true → 变化前已经冻结（挂载即冻结）
          if (record.target.getAttribute('data-frozen') === 'true' || record.oldValue === 'true') {
            entry.frozen = true;
          }
          continue;
        }
        for (const node of Array.from(record.addedNodes)) {
          if (!(node instanceof HTMLElement)) continue;
          const images = node.matches('[data-testid="smart-image"]')
            ? [node]
            : Array.from(node.querySelectorAll<HTMLElement>('[data-testid="smart-image"]'));
          for (const image of images) register(image);
        }
      }
    });
    observer.observe(document.body, {
      childList: true,
      subtree: true,
      attributes: true,
      attributeFilter: ['data-frozen'],
      attributeOldValue: true,
    });
    (window as unknown as Record<string, unknown>)[`${key}_disconnect`] = () => observer.disconnect();
  }, MOUNT_KEY);
}

/** 停止观察并取回全部挂载记录（按时间顺序）。 */
export async function stopImageMountObserver(page: Page): Promise<ImageMountSample[]> {
  return (await page.evaluate((key) => {
    const disconnect = (window as unknown as Record<string, unknown>)[`${key}_disconnect`] as
      | (() => void)
      | undefined;
    disconnect?.();
    const state = (window as unknown as Record<string, unknown>)[key] as
      | { mounts: ImageMountSample[] }
      | undefined;
    return state ? state.mounts : [];
  }, MOUNT_KEY)) as ImageMountSample[];
}
