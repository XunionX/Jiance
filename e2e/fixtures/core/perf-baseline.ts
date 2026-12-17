/**
 * Copyright 2026 Arayuz
 * SPDX-License-Identifier: AGPL-3.0-only
 */

/**
 * e2e 性能基线（整套运行只测一次）。
 *
 * 能力：
 * - 渲染基线：以真实页面播放共享参考动图，测稳态帧节拍（均值 / 中位数）
 * - CPU 基线：以固定迭代的纯计算循环测本机算力
 * - 系数折算：把两项基线折算为渲染系数 / CPU 系数 / 统一系数，供受机器性能影响的
 *   时间上限与帧节拍判据共用
 *
 * 契约：
 * - 基线是测试环境初始化时的预执行行为：首次取用（`workers: 1` 下任一用例首次使用
 *   `perfBaseline` 夹具）即用独立 context 打开应用 → 共享参考动图卷自动播放 → 等节拍
 *   稳定后采样 2s 得稳态帧间隔统计 → 同一页面跑固定迭代循环得 CPU 耗时；结果在模块内
 *   缓存，整套运行只初始化一次
 * - 参考帧时长取 `registry.ts` 对参考卷的声明，参考耗时由本机实测中位数确定（见
 *   `CPU_REFERENCE_MS`）
 * - 系数下限为 1：比参考机更快的机器不收紧任何上限——基线只需要吸收变慢
 * - 初始化失败或采样不足即抛错，不回退到 1：基线是判据的一部分，缺失必须显式失败
 * - 只读：独立 context 打开共享卷，不修改任何数据、不注入业务语义
 */
import type { Browser, Locator, Page } from '@playwright/test';
import { BASE_URL, apiFromBaseUrl, listAllVolumes, type VolumeRow } from './api';
import { volumeByTitle, volumeDiskPath, type VolumeSpec } from '../data/registry';

/**
 * 性能基线：受机器性能影响的判据共用的相对系数与原始统计。
 */
export interface PerfBaseline {
  /** 渲染系数 = 基线稳态帧间隔均值 / 参考帧时长（下限 1） */
  readonly renderFactor: number;
  /** CPU 系数 = 基准循环耗时 / 参考耗时（下限 1） */
  readonly cpuFactor: number;
  /** 统一系数 = max(渲染系数, CPU 系数)：等待上限与判据容差一律按它缩放 */
  readonly factor: number;
  /** 基线稳态帧间隔均值（毫秒） */
  readonly renderMean: number;
  /** 基线稳态帧间隔中位数（毫秒） */
  readonly renderMedian: number;
  /** 基准循环耗时（毫秒，多轮取中位数） */
  readonly cpuMs: number;
}

/** 参考卷：共享动图卷 zzz_anim_test（第 1 页 anim.gif，帧时长由特征表声明） */
const BASELINE_VOLUME_TITLE = 'zzz_anim_test';

/** 渲染采样窗口（毫秒）：至少覆盖参考帧时长的十几个周期，足以代表稳态节拍 */
const RENDER_SAMPLE_MS = 2000;

/** 采样窗口至少要捕获的完整帧间隔数（不足即视为没采到稳态节拍） */
const BASELINE_MIN_INTERVALS = 5;

/** 预热 + 采样的总兜底上限（毫秒）：到点仍未采够即判初始化失败 */
const SAMPLE_TIMEOUT_MS = 20000;

/** 预热判据：最近一个间隔回到参考帧时长的该比例以上，即认为节拍已稳定 */
const WARMUP_INTERVAL_RATIO = 0.5;

/** 基准循环的测量迭代数（固定迭代 = 固定工作量，耗时只反映机器速度） */
const CPU_BENCH_ITERATIONS = 60_000_000;

/** 基准循环的预热迭代数（先跑一轮触发 JIT 优化，避免把解释执行耗时算进基线） */
const CPU_BENCH_WARMUP_ITERATIONS = 6_000_000;

/** 基准循环的重复轮数（取中位数，吸收单轮调度抖动） */
const CPU_BENCH_RUNS = 3;

/**
 * CPU 基准的参考耗时（毫秒）。
 *
 * 来源与取值理由：在开发机（本仓库 e2e 的日常开发环境，Chromium 单页面）以本模块同一循环、
 * 同一迭代数重复实测 5 轮，`cpuMs` 分别为 91.6 / 91.8 / 91.9 / 92.3 / 92.9，中位数 91.9，
 * 取整为 92。迭代数按「参考机上约百毫秒」选定，使测量量级远大于单次调用噪声、又远小于用例
 * 超时。系数 = 实测耗时 / 该参考值，故参考机自身系数为 1，更慢的机器按比例放大上限。
 */
const CPU_REFERENCE_MS = 92;

/** 帧间隔统计（毫秒）：均值与中位数（基线判据只用这两个量） */
interface IntervalStats {
  readonly mean: number;
  readonly median: number;
}

/** 页面内渲染采样结果：稳态帧间隔序列与预热状态 */
interface RenderProbe {
  readonly intervals: number[];
  readonly warmed: boolean;
  readonly changes: number;
}

/** 模块内缓存：同一 worker 进程内只初始化一次（`workers: 1` 即整套运行一次） */
let cached: Promise<PerfBaseline> | null = null;

/**
 * 取本次运行的性能基线：首次调用触发初始化，其后复用缓存结果。
 *
 * 初始化抛错时不缓存失败结果（调用方拿到同一错误即显式失败）。
 */
export function measurePerfBaseline(browser: Browser): Promise<PerfBaseline> {
  if (!cached) {
    cached = initializeBaseline(browser).catch((error: unknown) => {
      cached = null;
      throw error;
    });
  }
  return cached;
}

/** 汇总间隔序列的均值与中位数（序列非空由调用方保证） */
function summarize(intervals: readonly number[]): IntervalStats {
  const sorted = [...intervals].sort((a, b) => a - b);
  return {
    mean: intervals.reduce((sum, iv) => sum + iv, 0) / intervals.length,
    median: sorted[Math.floor(sorted.length / 2)]!,
  };
}

/** 解析参考卷的入库行（按特征表声明的磁盘路径比对，防同名卷串根） */
async function resolveBaselineVolume(spec: VolumeSpec): Promise<VolumeRow> {
  const expected = volumeDiskPath(spec);
  const rows = await listAllVolumes(apiFromBaseUrl(BASE_URL));
  const row = rows.find((r) => r.source_path === expected);
  if (!row) throw new Error(`性能基线：参考卷「${spec.title}」未入库（期望路径 ${expected}）`);
  return row;
}

/**
 * 页面内采样：5ms 轮询 canvas 左上角像素。
 *
 * 先预热到节拍稳定（出现 ≥2 次帧推进且最近一个间隔回到参考帧时长量级），稳定后开始
 * 记录帧变化时刻，采满 `RENDER_SAMPLE_MS` 返回。间隔序列丢弃首个不完整周期（采样起点
 * 与播放节拍相位不对齐）。
 */
async function sampleRenderIntervals(canvas: Locator, frameMs: number): Promise<RenderProbe> {
  return canvas.evaluate(
    async (c: HTMLCanvasElement, opts) => {
      const ctx = c.getContext('2d');
      if (!ctx) return { intervals: [], warmed: false, changes: 0 };
      const stamps: number[] = [];
      const t0 = performance.now();
      let lastKey = '';
      let lastT = 0;
      let changes = 0;
      let warmed = false;
      await new Promise<void>((resolve) => {
        const iv = setInterval(() => {
          const t = performance.now() - t0;
          const d = ctx.getImageData(0, 0, 1, 1).data;
          const key = `${d[0]},${d[1]},${d[2]}`;
          if (key !== lastKey) {
            if (lastKey !== '') {
              changes += 1;
              if (!warmed) {
                warmed = changes >= 2 && t - lastT >= opts.frameMs * opts.warmupRatio;
              } else {
                stamps.push(t);
              }
            }
            lastT = t;
            lastKey = key;
          }
          const windowDone = warmed && stamps.length >= 2 && t - stamps[0]! >= opts.sampleMs;
          if (windowDone || t >= opts.timeoutMs) {
            clearInterval(iv);
            resolve();
          }
        }, 5);
      });
      const intervals = stamps.slice(1).map((t, i) => t - stamps[i]!);
      return { intervals, warmed, changes };
    },
    {
      frameMs,
      warmupRatio: WARMUP_INTERVAL_RATIO,
      sampleMs: RENDER_SAMPLE_MS,
      timeoutMs: SAMPLE_TIMEOUT_MS,
    },
  );
}

/**
 * 页面内 CPU 基准循环：固定迭代的纯整数运算（xorshift 伪随机 + 累加），
 * 不依赖网络 / 存储 / DOM。先预热一轮触发 JIT，再重复测量取中位数。
 */
async function measureCpuMs(page: Page): Promise<number> {
  return page.evaluate(
    (opts) => {
      const loop = (iterations: number): number => {
        let x = 0x2545f491;
        let acc = 0;
        for (let i = 0; i < iterations; i += 1) {
          x ^= x << 13;
          x |= 0;
          x ^= x >>> 17;
          x ^= x << 5;
          x |= 0;
          acc = (acc + (x & 0xffff)) | 0;
        }
        return acc;
      };
      loop(opts.warmupIterations);
      const runs: number[] = [];
      for (let i = 0; i < opts.runs; i += 1) {
        const start = performance.now();
        loop(opts.iterations);
        runs.push(performance.now() - start);
      }
      runs.sort((a, b) => a - b);
      return runs[Math.floor(runs.length / 2)]!;
    },
    {
      iterations: CPU_BENCH_ITERATIONS,
      warmupIterations: CPU_BENCH_WARMUP_ITERATIONS,
      runs: CPU_BENCH_RUNS,
    },
  );
}

/** 初始化基线：独立 context 播放参考动图测渲染节拍，同一页面测 CPU 耗时 */
async function initializeBaseline(browser: Browser): Promise<PerfBaseline> {
  const spec = volumeByTitle(BASELINE_VOLUME_TITLE);
  if (!spec) throw new Error(`性能基线：特征表中不存在参考卷「${BASELINE_VOLUME_TITLE}」`);
  const frame = spec.animated?.[0];
  if (!frame) throw new Error(`性能基线：参考卷「${BASELINE_VOLUME_TITLE}」未声明动图帧时长`);
  const volume = await resolveBaselineVolume(spec);

  const context = await browser.newContext({
    baseURL: BASE_URL,
    // 与 playwright.config 的 storageState 同口径：预设新手引导已读标记，避免首访浮层
    storageState: {
      cookies: [],
      origins: [
        {
          origin: BASE_URL,
          localStorage: [{ name: 'jiance-onboarded', value: '1' }],
        },
      ],
    },
  });
  try {
    const page = await context.newPage();
    await page.goto(`/read/${volume.id}`);
    await page.waitForLoadState('networkidle');
    const canvas = page.locator(
      '[data-testid="smart-image"][data-kind="animated"] canvas[data-state="playing"]',
    );
    await canvas.waitFor({ state: 'visible', timeout: 15000 });

    const render = await sampleRenderIntervals(canvas, frame.frameDelayMs);
    if (!render.warmed) {
      throw new Error(
        `性能基线：播放节拍未稳定——${
          render.changes >= 2
            ? `最近帧间隔持续 <${(frame.frameDelayMs * WARMUP_INTERVAL_RATIO).toFixed(0)}ms（${SAMPLE_TIMEOUT_MS}ms 内节拍未回到帧时长）`
            : `预热期未见 ≥2 次帧推进（实际 ${render.changes} 次）`
        }`,
      );
    }
    if (render.intervals.length < BASELINE_MIN_INTERVALS) {
      throw new Error(
        `性能基线：渲染采样不足——应捕获 ≥${BASELINE_MIN_INTERVALS} 个完整帧间隔（${RENDER_SAMPLE_MS}ms 窗口），实际 ${render.intervals.length}`,
      );
    }
    const stats = summarize(render.intervals);
    if (!(stats.mean > 0) || !(stats.median > 0)) {
      throw new Error(`性能基线：渲染节拍统计无效（均值 ${stats.mean} / 中位数 ${stats.median}）`);
    }

    const cpuMs = await measureCpuMs(page);
    if (!(cpuMs > 0)) throw new Error(`性能基线：CPU 基准耗时无效（${cpuMs}ms）`);

    const renderFactor = Math.max(1, stats.mean / frame.frameDelayMs);
    const cpuFactor = Math.max(1, cpuMs / CPU_REFERENCE_MS);
    return {
      renderFactor,
      cpuFactor,
      factor: Math.max(renderFactor, cpuFactor),
      renderMean: stats.mean,
      renderMedian: stats.median,
      cpuMs,
    };
  } finally {
    await context.close();
  }
}
