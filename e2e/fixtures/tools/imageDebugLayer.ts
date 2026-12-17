/**
 * Copyright 2026 Arayuz
 * SPDX-License-Identifier: AGPL-3.0-only
 */

/**
 * SmartImage 调试层采集助手（读图片组件自己的调试层 DOM，不另设调试输出）。
 *
 * 能力：
 * - 开启动图调试信息开关（设置项 `smartimage.debug`，与调试层同一开关）
 * - 把调试层文本按行解析为「标签 → 值」（身份 / 状态 / 尺寸 / 字节行与动图指标、进度行同一口径）
 * - 在页面内观察调试层（`[data-testid="smart-image-debug"]`）的文本变化，按图片实例归集
 *   帧号 / 总帧数 / 播放状态 / 渲染盒，并记下每次采集时的页码标签
 * - 实例随换页卸载时收尾该实例的采集（记下卸载时刻，已采集样本保留）
 * - 判定某实例是否完整播完一轮（帧号回绕）、渲染盒是否在视口内居中、样本时间跨度
 *
 * 契约：
 * - 只读页面（调试层文本、页码标签、渲染盒），只写设置里的这一项开关；不注入业务数据、
 *   不改产品时序
 * - 调试层在「调试开启 + 图片已加载 + 未冻结」时渲染（静态图与动图同一判定）；采集只取含
 *   帧号与播放状态的行，静态图没有这两行、不产生样本，故样本只覆盖动图实例在播期间；
 *   实例卸载后不再有新样本
 * - 采集器装在页面内（`window` 上的测试专用键），产品代码不引用；**页面导航会重建文档、
 *   采集器随之失效**，故须在进入阅读器之后再安装，安装前已挂载的实例同样登记
 * - 停止采集时断开观察器，同一页面重复安装会重置上一次的样本
 * - 页码标签的首个数字是「本屏展示页首端 + 1」：样本按它归属到页，跨模式同一口径
 */
import type { Page } from '@playwright/test';
import { expect } from '@playwright/test';
import { seedSettings } from './state';

/** 采集器在页面内的安装点（仅测试读写，产品代码不引用） */
const COLLECTOR_KEY = '__JIANCE_E2E_IMAGE_DEBUG';

/** 渲染盒水平居中的容差（占视口宽度的比例） */
const CENTER_TOLERANCE_RATIO = 0.1;

/** 一次调试层采样（调试层每渲染一帧、播放状态每次变化都会重写文本） */
export interface ImageDebugSample {
  /** 采样时刻（页面内 `performance.now()`，同一次页面加载内可比） */
  readonly at: number;
  /** 本样本对应帧号（0 起） */
  readonly frame: number;
  /** 动图总帧数 */
  readonly frameCount: number;
  /** 采样时的播放状态 */
  readonly state: 'playing' | 'paused';
  /** 采样时的页码标签文本（形如 `2 / 3` 或 `1-4 / 6`） */
  readonly label: string;
  /** 渲染盒（视口坐标系，CSS 像素） */
  readonly box: { readonly x: number; readonly y: number; readonly width: number; readonly height: number };
}

/** 一个图片实例在挂载期间采集到的样本 */
export interface ImageDebugInstance {
  /** 实例挂载时刻（页面内 `performance.now()`） */
  readonly at: number;
  /** 实例卸载时刻；仍在挂载为 null */
  readonly endedAt: number | null;
  readonly samples: ImageDebugSample[];
}

/** 视口尺寸（居中判定用） */
export interface DebugViewport {
  readonly width: number;
  readonly height: number;
}

/** 调试层文本的一行：行标签与值（如 `frame` / `1/2`） */
export interface ImageDebugLine {
  readonly label: string;
  readonly value: string;
}

/**
 * 把调试层文本解析为行：按出现顺序返回，标签取首个冒号前的内容。
 *
 * 既有五行动（decode / interval / frame / duration / state）的标签与取值格式不变；
 * 身份 / 状态 / 尺寸 / 字节行与追加的 progress 行同一口径解析。
 */
export function parseImageDebugLines(text: string): ImageDebugLine[] {
  const lines: ImageDebugLine[] = [];
  for (const raw of text.split('\n')) {
    const line = raw.trim();
    if (line === '') continue;
    const colon = line.indexOf(':');
    if (colon < 0) continue;
    lines.push({ label: line.slice(0, colon).trim(), value: line.slice(colon + 1).trim() });
  }
  return lines;
}

/** 取某标签在调试层文本行中的值；不存在为 null（同标签多行取首个）。 */
export function imageDebugLineValue(lines: readonly ImageDebugLine[], label: string): string | null {
  return lines.find((line) => line.label === label)?.value ?? null;
}

/**
 * 开启动图调试信息（设置项 `smartimage.debug`）。
 *
 * 写入设置持久化快照后由调用方的下一次导航生效（应用启动时读快照）；关闭状态是默认值，
 * 不需要恢复。
 */
export async function enableImageDebug(page: Page): Promise<void> {
  await page.goto('/');
  await page.waitForLoadState('networkidle');
  await seedSettings(page, { 'smartimage.debug': 'true' }, { merge: true });
}

/**
 * 开始采集调试层样本（同一页面重复安装会重置上一次的样本）。
 *
 * 观察页面上全部调试层：文本每变一次采一条样本，按所属图片实例（最近的
 * `[data-testid="smart-image"]`）归集；实例根从 DOM 移除时收尾该实例（记下卸载时刻）。
 */
export async function startImageDebugCollection(page: Page): Promise<void> {
  await page.evaluate((key) => {
    interface Sample {
      at: number;
      frame: number;
      frameCount: number;
      state: 'playing' | 'paused';
      label: string;
      box: { x: number; y: number; width: number; height: number };
    }
    interface Instance {
      at: number;
      endedAt: number | null;
      samples: Sample[];
    }

    const instances: Instance[] = [];
    const byRoot = new Map<Element, Instance>();
    (window as unknown as Record<string, unknown>)[key] = { instances };

    /** 取节点所属的图片实例根 */
    const rootOf = (node: Node | null): Element | null => {
      const el = node instanceof Element ? node : (node?.parentElement ?? null);
      return el === null ? null : el.closest('[data-testid="smart-image"]');
    };
    /** 取节点所属的调试层 */
    const overlayOf = (node: Node | null): Element | null => {
      const el = node instanceof Element ? node : (node?.parentElement ?? null);
      return el === null ? null : el.closest('[data-testid="smart-image-debug"]');
    };

    const register = (root: Element): Instance => {
      const existing = byRoot.get(root);
      if (existing !== undefined) return existing;
      const instance: Instance = { at: performance.now(), endedAt: null, samples: [] };
      byRoot.set(root, instance);
      instances.push(instance);
      return instance;
    };

    /** 采一条样本：调试层文本含帧号与播放状态、且已知道总帧数时才有可采事实
     *（刚挂载的空层、动画尚未加载时的帧数为 0、静态图没有帧号与播放状态行，均跳过） */
    const collect = (overlay: Element): void => {
      const root = rootOf(overlay);
      if (root === null) return;
      const instance = register(root);
      if (instance.endedAt !== null) return;
      const text = overlay.textContent ?? '';
      const frameMatch = /frame:\s*(\d+)\/(\d+)/.exec(text);
      const stateMatch = /state:\s*(playing|paused)/.exec(text);
      if (frameMatch === null || stateMatch === null) return;
      const frameCount = Number(frameMatch[2]);
      if (frameCount <= 0) return;
      const rect = root.getBoundingClientRect();
      instance.samples.push({
        at: performance.now(),
        frame: Number(frameMatch[1]),
        frameCount,
        state: stateMatch[1] as 'playing' | 'paused',
        label: document.querySelector('[data-testid="pager-label"]')?.textContent?.trim() ?? '',
        box: { x: rect.x, y: rect.y, width: rect.width, height: rect.height },
      });
    };

    const rootsIn = (node: Element): Element[] =>
      [node, ...Array.from(node.querySelectorAll('[data-testid="smart-image"]'))].filter((el) =>
        el.matches('[data-testid="smart-image"]'),
      );

    const observer = new MutationObserver((records) => {
      for (const record of records) {
        // 调试层文本被重写（每渲染一帧 / 播放状态变化）：采一条
        const overlay = overlayOf(record.target);
        if (overlay !== null) {
          collect(overlay);
          continue;
        }
        if (record.type !== 'childList') continue;
        for (const node of Array.from(record.addedNodes)) {
          if (!(node instanceof Element)) continue;
          for (const root of rootsIn(node)) register(root);
          const added = overlayOf(node);
          if (added !== null) collect(added);
        }
        for (const node of Array.from(record.removedNodes)) {
          if (!(node instanceof Element)) continue;
          for (const root of rootsIn(node)) {
            const instance = byRoot.get(root);
            if (instance !== undefined && instance.endedAt === null) instance.endedAt = performance.now();
          }
        }
      }
    });
    observer.observe(document.body, { childList: true, subtree: true, characterData: true });
    (window as unknown as Record<string, unknown>)[`${key}_disconnect`] = () => observer.disconnect();

    // 采集开始前已挂载的实例同样登记（其后的帧样本才能归集）
    for (const root of Array.from(document.querySelectorAll('[data-testid="smart-image"]'))) register(root);
  }, COLLECTOR_KEY);
}

/** 读当前已采集的实例（不断开观察器，可反复读；按挂载顺序）。 */
export async function readImageDebugCollection(page: Page): Promise<ImageDebugInstance[]> {
  return (await page.evaluate((key) => {
    const state = (window as unknown as Record<string, unknown>)[key] as
      | { instances: ImageDebugInstance[] }
      | undefined;
    return state === undefined ? [] : state.instances;
  }, COLLECTOR_KEY)) as ImageDebugInstance[];
}

/** 停止采集并取回全部实例（断开观察器；已采集样本保留）。 */
export async function stopImageDebugCollection(page: Page): Promise<ImageDebugInstance[]> {
  return (await page.evaluate((key) => {
    const disconnect = (window as unknown as Record<string, unknown>)[`${key}_disconnect`] as
      | (() => void)
      | undefined;
    disconnect?.();
    const state = (window as unknown as Record<string, unknown>)[key] as
      | { instances: ImageDebugInstance[] }
      | undefined;
    return state === undefined ? [] : state.instances;
  }, COLLECTOR_KEY)) as ImageDebugInstance[];
}

/** 页码标签的首个数字（本屏展示页首端 + 1）；解析不出为 null */
export function labelPageNumber(label: string): number | null {
  const match = /^(\d+)/.exec(label.trim());
  return match === null ? null : Number(match[1]);
}

/** 取在该页作为本屏展示页首端显示期间采集过样本的实例（按挂载顺序）。 */
export function instancesOnPage(
  instances: readonly ImageDebugInstance[],
  page: number,
): ImageDebugInstance[] {
  return instances.filter((instance) =>
    instance.samples.some((sample) => labelPageNumber(sample.label) === page),
  );
}

/** 取实例的渲染帧样本：帧号较上一条推进的样本（播放状态变化重写的同一帧号不计入）。 */
export function framesOf(instance: ImageDebugInstance): ImageDebugSample[] {
  const frames: ImageDebugSample[] = [];
  for (const sample of instance.samples) {
    const previous = frames[frames.length - 1];
    if (previous !== undefined && previous.frame === sample.frame) continue;
    frames.push(sample);
  }
  return frames;
}

/**
 * 断言该实例的样本证明它把本轮动画走过一遍：全部样本的播放状态都是 `playing`、帧号逐帧推进
 * （每次 +1 并对总帧数取模，不跳帧）、末帧经过本轮末帧（帧号 = 总帧数 - 1）。
 *
 * 一轮的回绕帧（帧号回到 0）落在换页那一刻：此时实例已被冻结、调试层随冻结卸载，故回绕帧
 * 没有样本——「走到末帧」是本采集能观测到的整轮证据，换页时刻与用户等待时间的关系由调用方
 * 另按时间断言。
 */
export function expectAnimationPlayedOut(instance: ImageDebugInstance, label: string): void {
  expect(instance.samples.length, `${label}：应有调试层样本，实际没有`).toBeGreaterThan(0);
  for (const sample of instance.samples) {
    expect(sample.state, `${label}：整轮播放期间状态应为 playing（样本：${JSON.stringify(sample)}）`).toBe(
      'playing',
    );
  }
  const frames = framesOf(instance);
  expect(frames.length, `${label}：应有渲染帧样本，实际没有`).toBeGreaterThan(0);
  const frameCount = frames[0]!.frameCount;
  expect(frameCount, `${label}：总帧数应为正`).toBeGreaterThan(0);
  for (const sample of frames) {
    expect(sample.frameCount, `${label}：同一实例的总帧数应一致`).toBe(frameCount);
  }
  for (let i = 1; i < frames.length; i++) {
    const previous = frames[i - 1]!;
    const current = frames[i]!;
    expect(
      current.frame,
      `${label}：帧号应逐帧推进（${previous.frame} → ${current.frame}）`,
    ).toBe((previous.frame + 1) % frameCount);
  }
  expect(
    frames[frames.length - 1]!.frame,
    `${label}：样本应推进到本轮末帧（${frameCount - 1}）`,
  ).toBe(frameCount - 1);
}

/**
 * 断言该实例确实渲染在视口内且水平居中：渲染盒非零、完整落在视口内、水平中心与视口中心
 * 的距离不超过视口宽度的 10%。
 */
export function expectBoxOnScreen(
  sample: ImageDebugSample,
  viewport: DebugViewport,
  label: string,
): void {
  const { x, y, width, height } = sample.box;
  expect(width, `${label}：渲染宽度应为正`).toBeGreaterThan(0);
  expect(height, `${label}：渲染高度应为正`).toBeGreaterThan(0);
  expect(x, `${label}：渲染盒左边界应在视口内`).toBeGreaterThanOrEqual(0);
  expect(y, `${label}：渲染盒上边界应在视口内`).toBeGreaterThanOrEqual(0);
  expect(x + width, `${label}：渲染盒右边界应在视口内`).toBeLessThanOrEqual(viewport.width + 1);
  expect(y + height, `${label}：渲染盒下边界应在视口内`).toBeLessThanOrEqual(viewport.height + 1);
  const centerOffset = Math.abs(x + width / 2 - viewport.width / 2);
  expect(
    centerOffset,
    `${label}：渲染盒应水平居中（中心偏移 ${centerOffset.toFixed(1)}px）`,
  ).toBeLessThanOrEqual(viewport.width * CENTER_TOLERANCE_RATIO);
}

/** 实例样本的起止时间跨度（ms）；样本不足两条时为 0 */
export function spanMs(instance: ImageDebugInstance): number {
  const samples = instance.samples;
  if (samples.length < 2) return 0;
  return samples[samples.length - 1]!.at - samples[0]!.at;
}
