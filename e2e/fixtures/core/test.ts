/**
 * Copyright 2026 Arayuz
 * SPDX-License-Identifier: AGPL-3.0-only
 */

/**
 * e2e 测试基座。
 *
 * 能力：
 * - 测试基座导出：`test`（含自动夹具 `sharedDataGuard` 与 `failureDiagnostics`、worker 级夹具
 *   `perfBaseline`）与 `expect`，经 `index.ts` 统一转发
 * - 自动夹具 `sharedDataGuard`：用例开始捕获共享组数据快照，用例结束后校验共享组数据与库根集合
 * - 自动夹具 `failureDiagnostics`：用例失败时输出诊断信息（用例名 / 页面 URL / 关键 `data-testid` 锚点 /
 *   后端错误响应 / 用例窗口内的后端与 vite 日志等），通过时零额外输出（实现见 `diagnostics.ts`）
 * - worker 级夹具 `perfBaseline`：本次运行的性能基线（渲染系数 / CPU 系数），首次取用即初始化
 *   （见 `perf-baseline.ts`）
 *
 * 契约：
 * - 前校验（用例开始）：只捕获共享组根快照与库根集合，不判罚
 * - 后校验（用例结束）：清单对照（共享文件存在性 / 大小 / 内容摘要 / mtime、清单外新增条目、
 *   共享组根注册集合）+ 窗口差分（用例期间目录 mtime 变化与条目增删）+ 注册根集合差集
 *   ——不得出现用例期间新增且未清理的根
 * - 违例即抛错判当前用例失败，错误信息指明被改动对象；清单缺失同样判错（不静默跳过）
 * - 校验只读：不修改任何数据，全部经真实 API 与文件系统快照
 * - 失败诊断零侵入：`page` 覆写只注册页面与监听（用例未用页面则不注册），全部输出集中在诊断模块，
 *   通过时静默、各 spec 断言不受影响
 * - 失败诊断在 `failureDiagnostics` 夹具的 teardown 输出（晚于其余 test 夹具，覆盖夹具 teardown 阶段
 *   才落定的失败）；页面段由 `page` 夹具在页面销毁前抓取快照，诊断缓存由诊断夹具统一回收
 * - `perfBaseline` 是 worker 级夹具：`workers: 1` 下整套运行只初始化一次，用例按需取用，不使用时零开销
 */
import { test as base, expect } from '@playwright/test';
import { apiFromRequest, listRoots } from './api';
import {
  captureLogOffsets,
  capturePageState,
  cleanupDiagnostics,
  registerPage,
  reportFailureDiagnostics,
} from './diagnostics';
import { measurePerfBaseline, type PerfBaseline } from './perf-baseline';
import { captureSharedSnapshot, verifySharedIntegrity } from '../data/integrity';

export const test = base.extend<
  { sharedDataGuard: void; failureDiagnostics: void },
  { perfBaseline: PerfBaseline }
>({
  perfBaseline: [
    async ({ browser }, use) => {
      await use(await measurePerfBaseline(browser));
    },
    { scope: 'worker' },
  ],
  page: async ({ page }, use, testInfo) => {
    registerPage(testInfo, page);
    await use(page);
    // 页面夹具 teardown 早于内置页面销毁：失败用例在此时抓取页面段快照（URL / 标题 / 锚点），
    // 供诊断夹具 teardown 报告；通过用例零开销，抓取异常不覆盖原测试错误。
    try {
      await capturePageState(testInfo);
    } catch {
      /* 快照抓取失败时报告降级为实时探测 / 「页面已销毁」说明 */
    }
  },
  // 诊断夹具：声明在 sharedDataGuard 之前 → 其 teardown 晚于 sharedDataGuard，能读到夹具 teardown
  // 阶段才落定的失败；诊断缓存也在此回收。
  failureDiagnostics: [
    async ({ request }, use, testInfo) => {
      captureLogOffsets(testInfo);
      await use();
      try {
        await reportFailureDiagnostics(testInfo, request);
      } catch (error) {
        console.log(`[e2e][失败诊断] 诊断收集失败：${error instanceof Error ? error.message : String(error)}`);
      } finally {
        cleanupDiagnostics(testInfo);
      }
    },
    { auto: true },
  ],
  sharedDataGuard: [
    async ({ request }, use, testInfo) => {
      const api = apiFromRequest(request);
      const rootsBefore = new Set((await listRoots(api)).map((r) => r.path));
      const snapshotBefore = captureSharedSnapshot();

      await use();

      await verifySharedIntegrity(api, `用例结束（${testInfo.title}）`, snapshotBefore);
      const rootsAfter = await listRoots(api);
      const stray = rootsAfter.filter((r) => !rootsBefore.has(r.path));
      if (stray.length > 0) {
        throw new Error(
          `用例结束：存在用例期间新增且未清理的库根\n- ${stray
            .map((r) => `${r.path}（id=${r.id}）`)
            .join('\n- ')}`,
        );
      }
    },
    { auto: true },
  ],
});

export { expect };
export type { Page, Locator, APIRequestContext, TestInfo } from '@playwright/test';
