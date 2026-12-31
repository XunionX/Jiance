/**
 * Copyright 2026 Arayuz
 * SPDX-License-Identifier: AGPL-3.0-only
 */

/**
 * e2e 媒体与动图助手。
 *
 * 能力：
 * - canvas 像素采样与播放层进度条几何断言
 * - 帧节拍采样与帧间隔断言（区间 / 相对基线两种模式）
 * - 按性能基线缩放的时间上限与等待（`scaleMs` / `waitForPerf`）
 * - 图片加载等待（`<img>` 就绪判定）
 * - 动图卷与静态共享卷的取用定位（卷 id 解析 / 中心槽 canvas 定位）
 *
 * 契约：
 * - 采样与断言只读取页面既有渲染结果，不修改任何数据、不注入业务数据语义
 * - 阈值与判据由各助手签名与注释固定，调用方不得改写
 * - 受机器性能影响的判据一律以 `PerfBaseline` 为参照（该基线由性能基线夹具给出）：
 *   帧节拍相对基线、时间上限按基线系数放大，不设固定绝对阈值
 * - 卷定位经 `pick.ts` / `navigation.ts` 的取数助手，不在用例内硬编码卷路径
 */
import type { Locator, Page } from '@playwright/test';
import { expect } from '@playwright/test';
import { openVolumeInReader } from './navigation';
import { resolveSharedVolume } from '../data/pick';
import type { PerfBaseline } from '../core/perf-baseline';

/** 共享动图测试卷标题（3 页：anim.gif / anim.webp / static.gif） */
const ANIM_TEST_TITLE = 'zzz_anim_test';

/** 读取动图 canvas 左上角像素（fixture 均为纯色帧：帧0 红 / 帧1 蓝） */
export async function readCanvasPixel(canvas: Locator): Promise<[number, number, number] | null> {
  return canvas.evaluate((c: HTMLCanvasElement) => {
    const ctx = c.getContext('2d');
    if (!ctx) return null;
    const d = ctx.getImageData(0, 0, 1, 1).data;
    return [d[0]!, d[1]!, d[2]!] as [number, number, number];
  });
}

/**
 * 等待图片实际加载完成并返回是否成功。
 *
 * 已加载（`complete && naturalWidth > 0`）立即返回 true；否则等待 `load`（true）或
 * `error`（false）。判定与既有用例内联探针一致。
 */
export async function waitImageLoaded(img: Locator): Promise<boolean> {
  return img.evaluate((el: HTMLImageElement) => {
    if (el.complete && el.naturalWidth > 0) return true;
    return new Promise<boolean>((resolve) => {
      el.addEventListener('load', () => resolve(true), { once: true });
      el.addEventListener('error', () => resolve(false), { once: true });
    });
  });
}

/**
 * 断言播放层进度条几何（进度条是播放层内的呈现内容，贴图片显示区域底缘、水平居中）。
 *
 * 进度轨道（`smart-image-play-progress`）经其所属图片根（`smart-image`）定位：
 * 轨道底边距图片显示区域底缘 2px（±1）；轨道水平中心对齐图片显示中心（±1）；
 * 宽 = min（60% 显示宽度，280px）（±1，比例与上限同一式）；高 4px（±0.5）；
 * 填充完全位于轨道内（同高 ±0.5、左不越轨、右不越轨）——进度即轨道内填充的展开。
 */
export async function expectRibbonShape(progress: Locator) {
  const probe = await progress.evaluate((el) => {
    const image = el.closest('[data-testid="smart-image"]');
    const fill = el.firstElementChild;
    if (!(image instanceof HTMLElement) || !(fill instanceof HTMLElement)) return null;
    const ir = image.getBoundingClientRect();
    const tr = el.getBoundingClientRect();
    const fr = fill.getBoundingClientRect();
    return {
      bottomGap: ir.bottom - tr.bottom, // ≈ 2：轨道底边距图片显示区域底缘
      centerOffset: Math.abs(tr.left + tr.width / 2 - (ir.left + ir.width / 2)), // ≈ 0：水平居中
      width: tr.width,
      expectedWidth: Math.min(ir.width * 0.6, 280), // 宽 = min(60% 显示宽度, 280px)
      height: tr.height, // = 4
      fillHeightGap: Math.abs(fr.height - tr.height), // 填充与轨道同高
      fillLeftMargin: fr.left - tr.left, // ≥ 0：填充左端不越出轨道
      fillRightMargin: tr.right - fr.right, // ≥ 0：填充右端不越出轨道
    };
  });
  expect(probe, 'smart-image-play-progress 应位于图片根内（经所属 smart-image 定位）').not.toBeNull();
  expect(Math.abs(probe!.bottomGap - 2), '进度轨道底边应距图片显示区域底缘 2px（±1）').toBeLessThanOrEqual(1);
  expect(probe!.centerOffset, '进度轨道水平中心应对齐图片显示中心（±1）').toBeLessThanOrEqual(1);
  expect(Math.abs(probe!.width - probe!.expectedWidth), '进度轨道宽应为 min(60% 显示宽度, 280px)（±1）').toBeLessThanOrEqual(1);
  expect(Math.abs(probe!.height - 4), '进度轨道高应为 4px（±0.5）').toBeLessThanOrEqual(0.5);
  expect(probe!.fillHeightGap, '进度填充应与轨道同高（±0.5）').toBeLessThanOrEqual(0.5);
  expect(probe!.fillLeftMargin, '进度填充左端不应越出轨道左端').toBeGreaterThanOrEqual(-1);
  expect(probe!.fillRightMargin, '进度填充右端不应越出轨道右端').toBeGreaterThanOrEqual(-1);
}

/** 采样播放层进度条填充宽度（内联 style.width 百分比）n 次，间隔 100ms；
    依赖填充内联 width 为纯百分比字符串（非 calc / transform 等其它形式） */
export async function sampleRibbonWidths(progress: Locator, n: number): Promise<number[]> {
  const samples: number[] = [];
  for (let i = 0; i < n; i++) {
    samples.push(
      await progress.evaluate((el) =>
        parseFloat((el.firstElementChild as HTMLElement | null)?.style.width || '0'),
      ),
    );
    await progress.page().waitForTimeout(100);
  }
  return samples;
}

/** 预热缓冲：等待播放节拍稳定后再开始采样——页面内 5ms 轮询 canvas 左上角像素，
 *  直到出现 ≥2 次颜色变化（至少一轮推进）且最近一次间隔 ≥50ms（节拍恢复帧时长）。
 *  首帧解码耗时波动期帧间隔可能短于帧时长（播放契约的自然行为，不丢帧不乱序），
 *  预热期观察到的间隔波动不计入采样断言；超时兜底 5s（节拍未稳定 = 环境过慢，断言失败）。 */
export async function waitForStablePlayback(canvas: Locator, timeoutMs = 5000): Promise<void> {
  const result = await canvas.evaluate(async (c: HTMLCanvasElement, ms: number) => {
    const ctx = c.getContext('2d');
    if (!ctx) return { ok: false, reason: 'canvas 无 2d 上下文' };
    let lastKey = '';
    let lastT = 0;
    let changes = 0;
    let stable = false;
    const t0 = performance.now();
    await new Promise<void>((resolve) => {
      const iv = setInterval(() => {
        const t = performance.now() - t0;
        const d = ctx.getImageData(0, 0, 1, 1).data;
        const key = `${d[0]},${d[1]},${d[2]}`;
        if (key !== lastKey) {
          if (lastKey !== '') {
            changes += 1;
            if (changes >= 2 && t - lastT >= 50) stable = true;
            lastT = t;
          } else {
            lastT = t;
          }
          lastKey = key;
        }
        if (stable || t >= ms) {
          clearInterval(iv);
          resolve();
        }
      }, 5);
    });
    return {
      ok: stable,
      reason: stable
        ? ''
        : changes >= 2
          ? `最近帧间隔持续 <50ms（${ms}ms 内节拍未恢复帧时长）`
          : `预热期未见 ≥2 次帧推进（实际 ${changes} 次）`,
    };
  }, timeoutMs);
  expect(result.ok, `预热缓冲：播放节拍应在采样前稳定——${result.reason}`).toBe(true);
}

/** 页面内 5ms 轮询 canvas 左上角像素，记录颜色变化时刻序列（t 相对采样开始） */
export async function samplePixelChanges(canvas: Locator, durationMs: number): Promise<Array<{ t: number; key: string }>> {
  const result = await canvas.evaluate(async (c: HTMLCanvasElement, ms: number) => {
    const ctx = c.getContext('2d');
    if (!ctx) return { events: [], error: 'no ctx' };
    const events: Array<{ t: number; key: string }> = [];
    let lastKey = '';
    const t0 = performance.now();
    await new Promise<void>((resolve) => {
      const iv = setInterval(() => {
        const t = performance.now() - t0;
        const d = ctx.getImageData(0, 0, 1, 1).data;
        const key = `${d[0]},${d[1]},${d[2]}`;
        if (key !== lastKey) {
          events.push({ t, key });
          lastKey = key;
        }
        if (t >= ms) {
          clearInterval(iv);
          resolve();
        }
      }, 5);
    });
    return { events, error: '' };
  }, durationMs);
  expect(result.error).toBe('');
  return result.events;
}

/** 帧间隔统计断言（区间模式）：跳过首个间隔（采样起点与播放节拍相位不对齐，首个
 *  间隔为不完整周期，不参与节拍断言），断言其余完整间隔数量 ≥minCount 且全部落在
 *  [minMs, maxMs]（maxMs 为 null 时仅断言下限） */
export function expectFrameIntervalsRange(
  events: Array<{ t: number; key: string }>,
  minMs: number,
  maxMs: number | null,
  minCount: number,
  label: string,
) {
  const intervals: number[] = [];
  for (let i = 2; i < events.length; i++) intervals.push(events[i]!.t - events[i - 1]!.t);
  expect(intervals.length, `${label}：采样应捕获 ≥${minCount} 个完整帧间隔，实际 ${intervals.length}`).toBeGreaterThanOrEqual(minCount);
  for (const iv of intervals) {
    expect(iv, `${label}：帧间隔应${maxMs === null ? `≥${minMs}ms` : `落在 [${minMs},${maxMs}]ms`}，实际 ${iv}ms`).toBeGreaterThanOrEqual(minMs);
    if (maxMs !== null) expect(iv).toBeLessThanOrEqual(maxMs);
  }
}

/** 相对基线判据的容差：平均节拍允许相对基线均值的漂移比例（含并发负载下的节拍抖动余量） */
const MEAN_DRIFT_RATIO = 0.25;

/** 相对基线判据的容差：最长单发间隔相对基线中位节拍的倍数上限 */
const MAX_INTERVAL_FACTOR = 3;

/** 帧间隔统计量（毫秒）：count 完整间隔数、mean 平均节拍、median 中位节拍、max 最长单发 */
interface FrameIntervalStats {
  count: number;
  mean: number;
  median: number;
  max: number;
}

/** 汇总颜色变化事件序列的完整帧间隔统计（跳过首个不完整周期）；
 *  无完整间隔时返回全零（由断言侧给出失败信息） */
function frameIntervalStats(events: Array<{ t: number; key: string }>): FrameIntervalStats {
  const intervals: number[] = [];
  for (let i = 2; i < events.length; i++) intervals.push(events[i]!.t - events[i - 1]!.t);
  if (intervals.length === 0) return { count: 0, mean: 0, median: 0, max: 0 };
  const sorted = [...intervals].sort((a, b) => a - b);
  return {
    count: intervals.length,
    mean: intervals.reduce((sum, iv) => sum + iv, 0) / intervals.length,
    median: sorted[Math.floor(sorted.length / 2)]!,
    max: sorted[sorted.length - 1]!,
  };
}

/** 按性能基线缩放标称时间上限：标称值 × 统一系数（向上取整）。
 *  只用于受机器性能影响的上限与固定缓冲——几何 / 数据 / 计数类断言不适用。 */
export function scaleMs(nominalMs: number, baseline: PerfBaseline): number {
  return Math.ceil(nominalMs * baseline.factor);
}

/** 按性能基线缩放的等待：等解码完成 / 等节拍稳定这类性能相关缓冲用它，
 *  语义固定的防抖与用户交互间隔保持原值。 */
export async function waitForPerf(page: Page, nominalMs: number, baseline: PerfBaseline): Promise<void> {
  await page.waitForTimeout(scaleMs(nominalMs, baseline));
}

/** 帧间隔稳定性断言（相对基线模式）：以本次运行的性能基线（参考动图测得的稳态节拍）为参照，
 *  断言完整帧间隔数量 ≥minCount、平均节拍相对基线均值的漂移 ≤25%、最长单发间隔
 *  ≤基线中位节拍 ×3；帧序交替由调用方自行断言。
 *  判据不含固定绝对阈值：基线与目标窗口在同一机器上测得，机器变慢时基线同步变慢，断言只关心
 *  目标窗口节拍相对基线是否退化，与机器性能差异解耦。
 *  依据：播放节拍走绝对时间线（nextFrameAt 按帧时长累加），单帧 decode 偏慢或定时器调度迟到会
 *  压缩其后一个间隔追平——节拍均值不变、帧序不乱不丢帧，故单发间隔允许放大到基线中位节拍的
 *  数倍；反之真停摆（无帧推进）使完整间隔数量不足或单发间隔远超基线，仍会判失败。
 *  调用方契约：先经 waitForStablePlayback 等播放节拍稳定，再采目标窗口，
 *  最后以 (基线, 目标 events) 调用本断言。 */
export function expectFrameIntervalsStable(
  baseline: PerfBaseline,
  events: Array<{ t: number; key: string }>,
  minCount: number,
  label: string,
) {
  const target = frameIntervalStats(events);
  expect(
    target.count,
    `${label}：采样应捕获 ≥${minCount} 个完整帧间隔，实际 ${target.count}`,
  ).toBeGreaterThanOrEqual(minCount);
  const drift = Math.abs(target.mean - baseline.renderMean) / baseline.renderMean;
  expect(
    drift,
    `${label}：平均节拍相对基线漂移应 ≤${MEAN_DRIFT_RATIO * 100}%——目标均值 ${target.mean.toFixed(1)}ms / 基线均值 ${baseline.renderMean.toFixed(1)}ms / 基线中位数 ${baseline.renderMedian.toFixed(1)}ms，实际漂移 ${(drift * 100).toFixed(1)}%`,
  ).toBeLessThanOrEqual(MEAN_DRIFT_RATIO);
  expect(
    target.max,
    `${label}：最长单发间隔应 ≤基线中位节拍 ×${MAX_INTERVAL_FACTOR}——目标最长 ${target.max.toFixed(1)}ms / 上限 ${(baseline.renderMedian * MAX_INTERVAL_FACTOR).toFixed(1)}ms / 目标均值 ${target.mean.toFixed(1)}ms / 基线均值 ${baseline.renderMean.toFixed(1)}ms / 基线中位数 ${baseline.renderMedian.toFixed(1)}ms`,
  ).toBeLessThanOrEqual(baseline.renderMedian * MAX_INTERVAL_FACTOR);
}

/** 打开一个正常静态共享卷（基础组 sample-folder，PNG 页） */
export async function openNormalVolume(page: Page): Promise<void> {
  const vol = await resolveSharedVolume(page.request, 'sample-folder');
  await openVolumeInReader(page, vol.row.id, vol.spec.title);
}

/** 解析共享动图测试卷 id（经取数助手，不依赖页面内查询） */
export async function getAnimVolumeId(page: Page): Promise<number> {
  return (await resolveSharedVolume(page.request, ANIM_TEST_TITLE)).row.id;
}

/** 读取页面当前中心槽动图 canvas（恢复进度打开后中心槽 = 恢复目标页） */
export function centerAnimatedCanvas(page: Page): Locator {
  return page.locator(
    '[data-testid="scroll-center-cell"] [data-testid="smart-image"][data-kind="animated"] canvas',
  );
}
