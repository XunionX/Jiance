/**
 * Copyright 2026 Arayuz
 * SPDX-License-Identifier: AGPL-3.0-only
 */

/**
 * e2e 失败诊断（自动，纯测试侧）。
 *
 * 能力：
 * - 用例失败时统一输出最有用的若干项：用例标识与错误摘要、当前页面 URL / 标题 / 视口、
 *   关键 `data-testid` 锚点的存在与文案、用例期间捕获的后端错误响应与请求失败、
 *   页面未捕获异常（`pageerror`）、后端库根 / 卷基线状态、用例窗口内的后端业务日志与
 *   vite 日志（不截断）
 * - 用例通过 / 跳过时不产生任何额外输出
 * - 向用例提供页面异常收集助手（`collectPageErrors`），供「页面无报错」断言使用
 *
 * 契约：
 * - 失败判据为用例最终状态：`testInfo.status` 与 `testInfo.expectedStatus` 不等即失败；同一用例只输出一次
 * - 日志窗口按读取偏移界定：用例开始时记录各日志文件当前字节长度，失败时只读该偏移之后的增量；
 *   偏移不小于当前长度（本用例期间无新增）时输出空窗口说明，绝不回退整文件，不解析时间戳
 *   （`workers: 1` 串行，无并发串味）
 * - 页面段在页面仍存活时抓取：页面夹具 teardown 早于内置页面销毁，失败用例在此时点抓取 URL / 标题 /
 *   锚点快照，报告时优先取快照；仅当失败晚于页面销毁（夹具 teardown 阶段才落定的失败）才降级为
 *   「页面已销毁」说明
 * - 采集零侵入：页面经 `test.ts` 覆写 `page` 夹具注册（仅用例真正使用页面时才注册），
 *   响应 / 请求失败监听只缓存元数据、不写任何输出——通过时静默由「缓存不打印」保证
 * - 输出通道为标准输出（`console.log`，前缀 `[e2e][失败诊断]`），与 `--reporter=list` 同流
 * - 诊断查询全程容错：单点失败（页面已关闭 / 后端不可达 / 日志文件缺失）降级为一行说明或跳过，
 *   绝不覆盖或掩盖原测试错误
 * - 缓存按 `TestInfo` 绑定，用例结束即回收，不跨用例串味
 */
import { existsSync, readFileSync, statSync } from 'fs';
import type { APIRequestContext, Page, Request, Response, TestInfo } from '@playwright/test';
import { apiFromRequest, listRoots, listVolumes } from './api';

/** 用例期间捕获的后端错误响应（`/api/` 且状态 ≥ 400） */
interface BackendErrorRecord {
  readonly method: string;
  readonly url: string;
  readonly status: number;
  /** 响应体摘要；响应体不可读时为空串 */
  body: string;
}

/** 用例期间捕获的请求失败（`/api/` 且未拿到响应） */
interface FailedRequestRecord {
  readonly method: string;
  readonly url: string;
  readonly failure: string;
}

interface PageState {
  readonly page: Page;
  readonly backendErrors: BackendErrorRecord[];
  readonly failedRequests: FailedRequestRecord[];
  /** 用例期间捕获的页面未捕获异常（`pageerror`）消息 */
  readonly pageErrors: string[];
  /** 页面仍存活时抓取的页面段快照；未抓取（页面已销毁或未失败）为 null */
  snapshot: string[] | null;
}

/** 用例开始时的日志读取偏移（字节长度）；失败时只读该偏移之后的增量 */
interface LogWindow {
  readonly path: string;
  readonly offset: number;
}

interface LogWindows {
  readonly backend: LogWindow;
  readonly vite: LogWindow;
}

const states = new Map<TestInfo, PageState>();
const logWindows = new Map<TestInfo, LogWindows>();

/** 已输出过诊断的用例：诊断夹具的 teardown 调用一次，只输出一次 */
const reportedTests = new WeakSet<TestInfo>();

/**
 * 后端业务日志文件：容器入口把后端进程的 stdout / stderr 重定向到此（镜像 ENV `JIANCE_BACKEND_LOG`）。
 * 文件缺失（如 ws 开发环境）即跳过。
 */
const BACKEND_LOG_PATH = process.env.JIANCE_BACKEND_LOG || '/tmp/jiance-backend.log';

/**
 * vite preview 日志文件：容器入口把 vite 进程的 stdout / stderr 重定向到此（镜像 ENV `JIANCE_VITE_LOG`）。
 * 文件缺失（如 ws 开发环境）即跳过。
 */
const VITE_LOG_PATH = process.env.JIANCE_VITE_LOG || '/tmp/jiance-vite.log';

/**
 * 关键锚点：失败时探测其存在与文案。
 *
 * 选取覆盖「画廊 / 阅读器 / 扫描 / 监控 / 状态栏 / 播放层 / 能力门」的高信号锚点；
 * 未出现的锚点同样打印（数量 0），便于判断页面停在哪一步。
 */
const KEY_TESTIDS: readonly string[] = [
  'gallery-grid',
  'volume-card',
  'card-preview',
  'preview-label',
  'volume-failed-badge',
  'volume-unavailable-tip',
  'reader-view',
  'reader-title',
  'reader-info-popup',
  'reader-info-kind',
  'reader-info-pages',
  'volume-navigator',
  'monitor-bar',
  'scan-mode-label',
  'scan-stats',
  'status-bar',
  'smart-image-play-progress',
  'reader-messages',
  'reader-message',
  'reader-message-status',
  'capability-gate',
  'toast',
];

const BODY_LIMIT = 400;
const TEXT_LIMIT = 120;
const ERROR_LIMIT = 3000;
const RECORD_LIMIT = 10;

function truncate(value: string, limit: number): string {
  const oneLine = value.replace(/\s+/g, ' ').trim();
  return oneLine.length > limit ? `${oneLine.slice(0, limit)}…` : oneLine;
}

function describeError(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function isApiUrl(url: string): boolean {
  return url.includes('/api/');
}

function currentSize(path: string): number {
  try {
    return existsSync(path) ? statSync(path).size : 0;
  } catch {
    return 0;
  }
}

/**
 * 记录用例开始时的日志读取偏移（`test.ts` 的诊断夹具在用例体执行前调用）。
 *
 * 只记录字节长度，不读取内容、不产生任何输出。
 */
export function captureLogOffsets(testInfo: TestInfo): void {
  logWindows.set(testInfo, {
    backend: { path: BACKEND_LOG_PATH, offset: currentSize(BACKEND_LOG_PATH) },
    vite: { path: VITE_LOG_PATH, offset: currentSize(VITE_LOG_PATH) },
  });
}

/**
 * 注册页面：缓存响应 / 请求失败监听（仅在用例真正使用页面时由 `test.ts` 的 `page` 覆写调用）。
 *
 * 监听器只收集元数据，不产生任何输出——保证通过时零额外输出。
 */
export function registerPage(testInfo: TestInfo, page: Page): void {
  const state: PageState = { page, backendErrors: [], failedRequests: [], pageErrors: [], snapshot: null };
  states.set(testInfo, state);

  page.on('pageerror', (error: Error) => {
    state.pageErrors.push(error.message);
  });

  page.on('response', (response: Response) => {
    if (!isApiUrl(response.url())) return;
    const status = response.status();
    if (status < 400) return;
    const record: BackendErrorRecord = {
      method: response.request().method(),
      url: response.url(),
      status,
      body: '',
    };
    state.backendErrors.push(record);
    response
      .text()
      .then((text) => {
        record.body = truncate(text, BODY_LIMIT);
      })
      .catch(() => {
        /* 响应体不可读（重定向 / 已释放）时只保留状态行 */
      });
  });

  page.on('requestfailed', (request: Request) => {
    if (!isApiUrl(request.url())) return;
    state.failedRequests.push({
      method: request.method(),
      url: request.url(),
      failure: truncate(request.failure()?.errorText ?? '未知原因', TEXT_LIMIT),
    });
  });
}

/** 回收诊断缓存与日志窗口（用例结束调用，避免跨用例串味）。 */
export function cleanupDiagnostics(testInfo: TestInfo): void {
  states.delete(testInfo);
  logWindows.delete(testInfo);
}

/**
 * 收集页面未捕获异常（`pageerror`）供用例断言「页面无报错」。
 *
 * 返回随页面异常实时增长的数组（监听器在调用时注册）；用例在断言点读取该数组即可。
 * 与诊断夹具的页面错误缓存各自独立——本助手服务用例断言，诊断缓存服务失败输出。
 */
export function collectPageErrors(page: Page): string[] {
  const errors: string[] = [];
  page.on('pageerror', (error: Error) => {
    errors.push(error.message);
  });
  return errors;
}

/**
 * 在页面仍存活时抓取页面段快照（`test.ts` 的 `page` 夹具在用例体结束后、内置页面销毁前调用）。
 *
 * 仅失败用例抓取（`testInfo.status` 在夹具 teardown 阶段已可读）——通过用例零开销；已抓取过则跳过。
 * 抓取失败由调用方兜底，绝不覆盖原测试错误。
 */
export async function capturePageState(testInfo: TestInfo): Promise<void> {
  const state = states.get(testInfo);
  if (!state || state.snapshot) return;
  if (testInfo.status === testInfo.expectedStatus) return;
  state.snapshot = await describePageState(state);
}

async function describePageState(state: PageState): Promise<string[]> {
  const { page } = state;
  const lines: string[] = [];

  let closed = false;
  try {
    closed = page.isClosed();
  } catch {
    closed = true;
  }
  if (closed) {
    // 失败在页面夹具 teardown 之后才落定（如共享数据校验失败）：页面已销毁，锚点探测不可用
    lines.push('页面诊断：（页面已随夹具销毁，URL / 锚点不可读）');
    return lines;
  }

  let url = '（页面已关闭，URL 不可读）';
  try {
    url = page.url() || 'about:blank';
  } catch {
    /* 页面已关闭 */
  }
  lines.push(`页面 URL：${url}`);

  try {
    const title = await page.title();
    if (title) lines.push(`页面标题：${truncate(title, TEXT_LIMIT)}`);
  } catch {
    /* 页面已关闭 */
  }

  try {
    const viewport = page.viewportSize();
    if (viewport) lines.push(`视口：${viewport.width}×${viewport.height}`);
  } catch {
    /* 页面已关闭 */
  }

  lines.push('关键锚点（data-testid：数量 / 文案）：');
  for (const testid of KEY_TESTIDS) {
    let line: string;
    try {
      const locator = page.locator(`[data-testid="${testid}"]`);
      const count = await locator.count();
      if (count === 0) {
        line = `- ${testid}：0（不存在）`;
      } else {
        const texts = (await locator.allTextContents())
          .map((text) => truncate(text, TEXT_LIMIT))
          .filter((text) => text.length > 0)
          .slice(0, 3);
        line = `- ${testid}：${count}${texts.length > 0 ? `（${texts.join(' | ')}）` : ''}`;
      }
    } catch (error) {
      line = `- ${testid}：探测失败（${describeError(error)}）`;
    }
    lines.push(line);
  }

  return lines;
}

async function describeBackendState(request: APIRequestContext): Promise<string[]> {
  const lines: string[] = ['后端库根 / 卷：'];
  try {
    const api = apiFromRequest(request);
    const roots = await listRoots(api);
    const volumes = await listVolumes(api, { per_page: 1 });
    lines.push(
      `- 已注册库根 ${roots.length} 个：${roots.map((r) => `${r.path}（id=${r.id}）`).join('、') || '无'}`,
    );
    lines.push(`- 卷总数：${volumes.total}`);
  } catch (error) {
    lines.push(`- 查询失败：${describeError(error)}`);
  }
  return lines;
}

/**
 * 读取日志文件自用例起始偏移之后的增量内容并格式化为诊断段（容器入口重定向产物）。
 *
 * 窗口语义：`offset` 为用例开始时的字节长度。`offset < 当前长度` ⇒ 只读 offset 之后的增量；
 * `offset >= 当前长度`（本用例期间无新增、文件被轮转截断）⇒ 输出空窗口说明，绝不回退整文件。
 * 未记录起始偏移（`undefined`）时同样不读整文件。不解析时间戳、不截断行数。
 */
function describeLogWindow(label: string, window: LogWindow | undefined): string[] {
  if (!window) return [`${label}：（未记录用例起始偏移，跳过）`];
  const { path, offset } = window;
  if (!existsSync(path)) return [`${label}：（文件缺失 ${path}）`];
  let buf: Buffer;
  try {
    buf = readFileSync(path);
  } catch (error) {
    return [`${label}：（读取失败 ${describeError(error)}）`];
  }
  if (offset >= buf.length) return [`${label}：（本用例期间无新增，${path}）`];
  const lines = buf.subarray(offset).toString('utf-8').split('\n');
  while (lines.length > 0 && lines[lines.length - 1] === '') lines.pop();
  if (lines.length === 0) return [`${label}：（本用例期间无新增，${path}）`];
  return [`${label}（${path}，本用例期间共 ${lines.length} 行）：`, ...lines.map((line) => `- ${line}`)];
}

/**
 * 用例失败时输出诊断；通过 / 跳过时直接返回，不做任何输出。
 *
 * `test.ts` 在诊断夹具的 teardown 调用一次（晚于其余夹具，覆盖夹具 teardown 阶段才落定的失败）；
 * 页面段优先取页面存活时抓取的快照。失败状态取用例最终 `testInfo.status`，同一用例只输出一次。
 */
export async function reportFailureDiagnostics(
  testInfo: TestInfo,
  request: APIRequestContext,
): Promise<void> {
  if (reportedTests.has(testInfo)) return;
  // 最终状态判据：失败 = 实际状态 ≠ 预期状态（跳过的用例两者相等，不输出）
  if (testInfo.status === testInfo.expectedStatus) return;

  const lines: string[] = [];
  lines.push(`用例：${testInfo.titlePath.join(' › ')}`);
  lines.push(`文件：${testInfo.file}:${testInfo.line}`);
  lines.push(`状态：${testInfo.status}（重试 ${testInfo.retry}）`);

  lines.push('错误：');
  if (testInfo.errors.length === 0) {
    lines.push('- （无错误对象）');
  } else {
    for (const error of testInfo.errors) {
      lines.push(`- ${truncate(error.message || String(error), ERROR_LIMIT)}`);
    }
  }

  const state = states.get(testInfo);
  if (state) {
    // 优先取页面存活时抓取的快照；无快照（失败晚于页面销毁）时实时探测并降级
    lines.push(...(state.snapshot ?? (await describePageState(state))));
    if (state.backendErrors.length === 0) {
      lines.push('后端错误响应：无');
    } else {
      lines.push('后端错误响应：');
      for (const record of state.backendErrors.slice(0, RECORD_LIMIT)) {
        lines.push(
          `- ${record.method} ${record.url} → ${record.status}${record.body ? `：${record.body}` : ''}`,
        );
      }
    }
    if (state.failedRequests.length > 0) {
      lines.push('请求失败：');
      for (const record of state.failedRequests.slice(0, RECORD_LIMIT)) {
        lines.push(`- ${record.method} ${record.url} → ${record.failure}`);
      }
    }
    if (state.pageErrors.length > 0) {
      lines.push('页面错误（pageerror）：');
      for (const message of state.pageErrors.slice(0, RECORD_LIMIT)) {
        lines.push(`- ${truncate(message, ERROR_LIMIT)}`);
      }
    }
  } else {
    lines.push('页面诊断：（本用例未使用页面）');
  }

  lines.push(...(await describeBackendState(request)));
  const windows = logWindows.get(testInfo);
  lines.push(...describeLogWindow('后端日志', windows?.backend));
  lines.push(...describeLogWindow('vite 日志', windows?.vite));

  console.log(`[e2e][失败诊断]\n${lines.join('\n')}`);
  reportedTests.add(testInfo);
}
