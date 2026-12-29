/**
 * Copyright 2026 Arayuz
 * SPDX-License-Identifier: AGPL-3.0-only
 */

/**
 * 自动播放 e2e
 *
 * 覆盖功能域：自动播放
 *
 * 关键点：
 * - 自动播放启动 / 停止 / 间隔翻页；动图页按一轮完成换页（scroll 模式）
 * - 运行状态由阅读器消息窗口承载（原左上角指示器已移除）：运行期间文案为「自动播放」的
 *   消息条为 data-status="pending"；正常停止后先转 "done"，再驻留约 5 秒才从窗口消失——
 *   断言「已停止」一律断言状态转 "done"，不断言立即消失；遇错停止（如本屏图片加载失败）
 *   该条转 "failed" 并携带原因作为详情
 * - 选择器一律用 data-testid 或按文案定位的消息条断言，禁 class*= 模糊匹配（项目 skill
 *   project-rules §1.2）；消息标识由服务内部生成、不承载业务语义，不作定位依据
 * - 动图页「换页时机」按 SmartImage 自己的调试层判定（设置 smartimage.debug）：页面内观察
 *   调试层（`[data-testid="smart-image-debug"]`）文本变化，按图片实例归集帧号 / 播放状态 /
 *   渲染坐标，用例据样本断言「该动图页完整播完一轮」——不靠轮询捕捉仅存在约 200ms 的瞬时页码。
 *   换屏冻结会把播放状态重写为 paused 并再产出一条同帧样本（属冻结事实、不属播放事实），
 *   整轮播放一律按「冻结前最后一条样本」判定
 * - 前置：共享组根由 `ensureSharedRoots` 自愈注册；改数据用例只在私有根内构造数据（用完删根）
 */
import {
  test,
  expect,
  ensureSharedRoots,
  assertNoStrayRoots,
  createPrivateRoot,
  cleanupPrivateRoot,
  cleanupAllPrivateRoots,
  resolveSharedVolume,
  assertChainEdge,
  assertNeighborIs,
  openFirstVolume,
  openVolumeInReader,
  openAnimVolume,
  openAnimVolumeScroll,
  seedProgress,
  routeTransientFailure,
  enableImageDebug,
  startImageDebugCollection,
  readImageDebugCollection,
  stopImageDebugCollection,
  labelPageNumber,
  instancesOnPage,
  framesOf,
  expectAnimationPlayedOut,
  expectBoxOnScreen,
  spanMs,
  scaleMs,
  waitForPerf,
  BASE_URL,
  type Page,
  type APIRequestContext,
  type ImageDebugInstance,
  type PerfBaseline,
} from '../fixtures';
import { buildAnimZipEntries } from '../fixtures/data/builders';

// 共享数据基线自愈：任何前序用例删光库根后，本文件用例开始前重建共享组根
test.beforeAll(async ({ request }) => {
  await ensureSharedRoots(request);
});

/** 共享动图卷 zzz_anim_multi（6 页：1.gif 静态 / 2.gif 慢动图 2 帧×500ms） */
const ANIM_MULTI_TITLE = 'zzz_anim_multi';

/**
 * 自动播放消息条（自动播放运行状态的呈现，替代原左上角指示器）。
 *
 * 按文案定位（消息标识由服务内部生成、不作定位依据）：运行期间 data-status="pending"；
 * 停止后转 "done" 并驻留约 5 秒再消失——「已停止」以状态转 "done" 断言，
 * 「未启动」以条目不存在断言。
 */
function autoPlayMessage(page: Page) {
  return page.locator('[data-testid="reader-message"]').filter({ hasText: '自动播放' });
}

/**
 * 断言该实例把本轮动画走过一遍（按「换屏冻结前最后一条样本」判定）。
 *
 * 换页时阅读器先冻结本屏，`SmartImage.freeze()` 会把播放状态重写为 paused——调试层随之再产出
 * 一条同帧的 paused 样本，随后实例卸载、调试层消失。故样本尾部会多出一条（至多几条）冻结
 * 产生的 paused；播放事实以冻结前那条为准：
 * - 冻结产生的 paused 只允许出现在尾部（其后再无播放样本）——序列中间的 paused 不被接受，
 *   仍按「整轮都在播」判失败
 * - 去掉尾部 paused 后照常核验整轮（状态全为 playing、帧号逐帧推进到本轮末帧）
 */
function expectAnimationPlayedBeforeFreeze(instance: ImageDebugInstance, label: string): void {
  const samples = instance.samples;
  let end = samples.length;
  while (end > 0 && samples[end - 1]!.state === 'paused') end -= 1;
  expect(end, `${label}：换屏冻结前应有播放样本（样本：${JSON.stringify(samples)}）`).toBeGreaterThan(0);
  const beforeFreeze: ImageDebugInstance = { ...instance, samples: samples.slice(0, end) };
  expectAnimationPlayedOut(beforeFreeze, `${label}（换屏冻结前）`);
}

/**
 * 打开共享动图卷 zzz_anim_multi（6 页：1.gif 静态 / 2.gif 慢动图 2 帧×500ms = 一轮 1000ms）
 * 并切到横向连页（scroll）模式。卷由共享动图组物化（mtime 1998-01-01，排在 zzz_anim_test
 * 之后、zzz_anim_restart 之前）。切模式后的等待按性能基线缩放（等换屏与图片加载落地）。
 */
async function openAnimMultiVolumeScroll(page: Page, perfBaseline: PerfBaseline) {
  const vol = await resolveSharedVolume(page.request, ANIM_MULTI_TITLE);
  await openVolumeInReader(page, vol.row.id, ANIM_MULTI_TITLE);
  const displaySelect = page.locator('select').first();
  await expect(displaySelect).toBeVisible({ timeout: 3000 });
  await displaySelect.selectOption('scroll');
  await waitForPerf(page, 1000, perfBaseline);
}

test.describe('AutoPlay', () => {
  test.beforeAll(async ({ request }) => {
    await ensureSharedRoots(request);
  });

  // 收尾：本 describe 的动图 / 末卷用例自造私有根（用例内已清理），此处兜底清理并校验无残留
  test.afterAll(async ({ request }) => {
    await cleanupAllPrivateRoots(request);
    await assertNoStrayRoots(request);
  });

  /**
   * 正常 - 按 A 键打开自动播放面板并配置启动
   * 场景：阅读器中按 A 键，面板出现，填间隔、点开始，面板消失、运行状态条目出现
   */
  test('正常 - 按 A 键应打开自动播放面板并启动', async ({ page }) => {
    await openFirstVolume(page);

    await page.keyboard.press('a');
    await expect(page.locator('[data-testid="auto-play-panel"]')).toBeVisible({ timeout: 3000 });
    await expect(page.locator('[data-testid="auto-play-backdrop"]')).toBeVisible();

    const input = page.locator('[data-testid="auto-play-panel"] input[type="number"]');
    await input.fill('1');

    await page.locator('[data-testid="auto-play-start"]').click();
    await expect(page.locator('[data-testid="auto-play-panel"]')).not.toBeVisible();
    await expect(autoPlayMessage(page)).toHaveAttribute('data-status', 'pending', { timeout: 3000 });
  });

  /**
   * 正常 - 速度输入框激活时全选一次且连续输入不被干涉
   * 场景：按 A 打开自动播放面板（间隔值被全选），逐键输入"2""5"，Enter 启动
   * 预期：首次按键替换全选内容（"2"），后续按键累积（"25"）——激活时全选恰好一次、
   *       输入过程不再被全选干涉；Enter 确认经 ref 读到最新值 25（>0）启动播放
   * 覆盖：速度输入框激活全选一次 + 输入过程 effect 不重跑 + confirm 读最新回调
   */
  test('正常 - 速度输入框激活时全选一次且连续输入不被干涉', async ({ page }) => {
    await openFirstVolume(page);

    await page.keyboard.press('a');
    await expect(page.locator('[data-testid="auto-play-panel"]')).toBeVisible({ timeout: 3000 });

    const input = page.locator('[data-testid="auto-play-panel"] input[type="number"]');
    // 激活全选断言依赖初始值 ≠ 首键（面板打开时从持久化设置播种间隔）
    const initial = await input.inputValue();
    expect(initial).not.toBe('2');

    // 首次按键替换全选内容（激活时全选恰好一次；若未全选将追加成 "32" 等）
    await input.pressSequentially('2');
    await expect(input).toHaveValue('2');

    // 后续按键累积（输入过程不再被全选干涉；若再次全选 "5" 将替换成 "5"）
    await input.pressSequentially('5');
    await expect(input).toHaveValue('25');

    // Enter 启动：confirm 经 ref 读到最新输入值 25（>0）→ 播放启动
    await input.press('Enter');
    await expect(page.locator('[data-testid="auto-play-panel"]')).not.toBeVisible();
    await expect(autoPlayMessage(page)).toHaveAttribute('data-status', 'pending', { timeout: 3000 });

    // 停止自动播放
    await page.keyboard.press('a');
  });

  /**
   * 异常 - 速度输入框输入 0 按 Enter 应不启动
   * 场景：按 A 打开面板，逐键输入"0"，Enter 确认
   * 预期：parseFloat("0")=0 不满足 >0 → 面板保持打开、播放不启动
   * 覆盖：handleStart 非法值（≤0）分支不启动 + 面板不关闭（输入值被 confirm 读到）
   */
  test('异常 - 速度输入框输入 0 按 Enter 应不启动', async ({ page }) => {
    await openFirstVolume(page);

    await page.keyboard.press('a');
    await expect(page.locator('[data-testid="auto-play-panel"]')).toBeVisible({ timeout: 3000 });

    const input = page.locator('[data-testid="auto-play-panel"] input[type="number"]');
    const initial = await input.inputValue();
    expect(initial).not.toBe('0');

    await input.pressSequentially('0');
    await expect(input).toHaveValue('0');

    await input.press('Enter');

    // 面板保持打开、播放未启动（无运行状态消息条目）
    await expect(page.locator('[data-testid="auto-play-panel"]')).toBeVisible();
    await expect(autoPlayMessage(page)).toHaveCount(0);

    await page.keyboard.press('Escape');
  });

  /**
   * 正常 - 自动播放运行时应在消息窗口显示自动播放条目
   * 场景：启动自动播放后，阅读器消息窗口出现常驻「自动播放」条目（状态进行中）
   */
  test('正常 - 自动播放运行时应在消息窗口显示自动播放条目', async ({ page }) => {
    await openFirstVolume(page);

    await page.keyboard.press('a');
    await expect(page.locator('[data-testid="auto-play-panel"]')).toBeVisible({ timeout: 3000 });
    const input = page.locator('[data-testid="auto-play-panel"] input[type="number"]');
    await input.fill('5');
    await page.locator('[data-testid="auto-play-start"]').click();

    await expect(autoPlayMessage(page)).toHaveAttribute('data-status', 'pending', { timeout: 3000 });
    await expect(autoPlayMessage(page).locator('[data-testid="reader-message-text"]')).toHaveText(
      '自动播放',
    );
  });

  /**
   * 异常 - 键盘输入停止自动播放
   * 场景：自动播放中按 ArrowRight，播放停止，运行状态条目转停止态
   */
  test('异常 - 自动播放中按键盘应停止播放', async ({ page }) => {
    await openFirstVolume(page);

    await page.keyboard.press('a');
    await expect(page.locator('[data-testid="auto-play-panel"]')).toBeVisible({ timeout: 3000 });
    const input = page.locator('[data-testid="auto-play-panel"] input[type="number"]');
    await input.fill('5');
    await page.locator('[data-testid="auto-play-start"]').click();

    await expect(autoPlayMessage(page)).toHaveAttribute('data-status', 'pending', { timeout: 3000 });

    await page.keyboard.press('ArrowRight');
    await expect(autoPlayMessage(page)).toHaveAttribute('data-status', 'done', { timeout: 2000 });
  });

  /**
   * 异常 - 鼠标点击页面停止自动播放
   * 场景：自动播放中点击阅读区，播放停止，运行状态条目转停止态
   */
  test('异常 - 自动播放中点击页面应停止播放', async ({ page }) => {
    await openFirstVolume(page);

    await page.keyboard.press('a');
    await expect(page.locator('[data-testid="auto-play-panel"]')).toBeVisible({ timeout: 3000 });
    const input = page.locator('[data-testid="auto-play-panel"] input[type="number"]');
    await input.fill('5');
    await page.locator('[data-testid="auto-play-start"]').click();

    await expect(autoPlayMessage(page)).toHaveAttribute('data-status', 'pending', { timeout: 3000 });

    await page.mouse.click(400, 300);
    await expect(autoPlayMessage(page)).toHaveAttribute('data-status', 'done', { timeout: 2000 });
  });

  /**
   * 正常 - 自动翻页应等待页面加载完成后再翻页
   * 场景：关闭自动换卷、间隔 1 秒，第 2 页图片响应瞬态延迟 2 秒放行；点击开始后第 2 页请求
   *       发出即进入第 2 页（新一屏立即建立），响应未返回期间页码保持第 2 页、不得提前进入
   *       第 3 页；响应返回并经过间隔后页码前进到第 3 页（末页不换卷）
   * 覆盖：自动播放「每轮请求之后先等本屏图片全部加载完成，再等用户间隔，然后才进入下一轮
   *       翻页」（docs/自动播放.md 运行循环 / 等一拍）
   */
  test('正常 - 自动翻页应等待页面加载完成后再翻页', async ({ page, perfBaseline }) => {
    // 打开阅读器
    await page.goto('/');
    await page.waitForLoadState('networkidle');
    const cards = page.locator('[data-testid="volume-card"]');
    await cards.first().waitFor({ timeout: 10000 });
    await cards.first().dblclick();
    await page.waitForLoadState('networkidle');
    await expect(page.locator('[data-testid="reader-info-btn"]')).toHaveAttribute('title', /.+/, { timeout: 5000 });
    await expect(page.locator('[data-testid="pager-label"]')).toBeVisible({ timeout: 3000 });

    // 获取当前页码（应为第1页）
    const pageLabel = page.locator('[data-testid="pager-label"]');
    const initialText = (await pageLabel.textContent()) || '';
    const match = initialText.match(/(\d+)\s*\/\s*(\d+)/);
    expect(match).toBeTruthy();
    const totalPages = parseInt(match![2]!);
    expect(totalPages).toBeGreaterThan(1);

    // 第 2 页（URL 页索引 1）响应延迟 2 秒放行，构造「图片加载完成前」窗口
    const restoreRoute = await routeTransientFailure(page, '**/api/volumes/*/pages/1*', { delayMs: 2000 });
    try {
      // 启动前挂好第 2 页请求 / 响应等待：响应到达时置标志，供延迟窗口内检查
      const page2Request = page.waitForRequest((req) =>
        /\/api\/volumes\/\d+\/pages\/1$/.test(new URL(req.url()).pathname),
      );
      let page2Responded = false;
      const page2Response = page.waitForResponse(
        (resp) =>
          /\/api\/volumes\/\d+\/pages\/1$/.test(new URL(resp.url()).pathname) &&
          resp.status() === 200,
      );
      void page2Response.then(
        () => {
          page2Responded = true;
        },
        () => {},
      );

      // 打开自动播放面板：间隔 1 秒、取消自动换卷（全程停留首卷）
      await page.keyboard.press('a');
      await expect(page.locator('[data-testid="auto-play-panel"]')).toBeVisible({ timeout: 3000 });
      const input = page.locator('[data-testid="auto-play-panel"] input[type="number"]');
      await input.fill('1');
      await page.locator('[data-testid="auto-play-panel"] input[type="checkbox"]').uncheck();
      await page.locator('[data-testid="auto-play-start"]').click();

      // 等待运行状态条目出现（进行中）
      await expect(autoPlayMessage(page)).toHaveAttribute('data-status', 'pending', { timeout: 3000 });

      // 第 2 页请求发出后，新一屏立即建立：页码进入第 2 页
      await page2Request;
      await expect
        .poll(
          async () => {
            const text = (await pageLabel.innerText()) || '';
            const m = text.match(/(\d+)\s*\//);
            return m ? parseInt(m[1]!) : NaN;
          },
          {
            timeout: scaleMs(3000, perfBaseline),
            intervals: [20],
            message: '第 2 页请求发出后，页码应进入第 2 页',
          },
        )
        .toBe(2);

      // 延迟窗口（第 2 页图片响应尚未返回）：页码必须保持第 2 页，不得提前进入第 3 页
      let prematureFlip = false;
      await expect
        .poll(
          async () => {
            if (page2Responded) return true;
            const text = (await pageLabel.innerText()) || '';
            const m = text.match(/(\d+)\s*\//);
            if (!m || parseInt(m[1]!) !== 2) prematureFlip = true;
            return false;
          },
          {
            timeout: scaleMs(6000, perfBaseline),
            intervals: [20],
            message: '第 2 页图片响应返回前，页码应保持第 2 页',
          },
        )
        .toBe(true);
      expect(page2Responded, '第 2 页图片响应应已返回').toBe(true);
      expect(prematureFlip, '第 2 页图片响应未返回前，页码不得提前进入第 3 页').toBe(false);

      // 响应返回并经过间隔后：页码前进到第 3 页（末页不换卷，自动播放随后正常结束）
      await page2Response;
      await expect
        .poll(
          async () => {
            const text = (await pageLabel.innerText()) || '';
            const m = text.match(/(\d+)\s*\//);
            return m ? parseInt(m[1]!) : NaN;
          },
          {
            timeout: scaleMs(8000, perfBaseline),
            intervals: [20],
            message: '第 2 页图片加载完成并经过间隔后，页码应进入第 3 页',
          },
        )
        .toBe(3);

      // 停止自动播放
      await page.keyboard.press('a');
    } finally {
      await restoreRoute();
    }
  });

  /**
   * 异常 - 自动翻页时图片加载失败停止播放
   * 场景：注入瞬态路由拦截图片请求返回 500 错误
   * 预期：自动播放按「遇错停止」收尾——运行状态条转 failed（带原因），播放不再继续
   * 覆盖：图片加载失败（`loadState === 'failed'`）→ 遇错停止路径（`stop(reason)` → `failed(原因)`）
   */
  test('异常 - 自动翻页时图片加载失败应停止播放', async ({ page, perfBaseline }) => {
    // 打开阅读器
    await page.goto('/');
    await page.waitForLoadState('networkidle');
    const cards = page.locator('[data-testid="volume-card"]');
    await cards.first().waitFor({ timeout: 10000 });
    await cards.first().dblclick();
    await page.waitForLoadState('networkidle');
    await expect(page.locator('[data-testid="reader-info-btn"]')).toHaveAttribute('title', /.+/, { timeout: 5000 });
    await expect(page.locator('[data-testid="pager-label"]')).toBeVisible({ timeout: 3000 });

    // 拦截图片请求返回 500 错误
    const restoreRoute = await routeTransientFailure(page, '**/api/volumes/*/pages/*', { status: 500, body: 'error' });

    // 打开自动播放面板并启动
    await page.keyboard.press('a');
    await expect(page.locator('[data-testid="auto-play-panel"]')).toBeVisible({ timeout: 3000 });
    const input = page.locator('[data-testid="auto-play-panel"] input[type="number"]');
    await input.fill('2');
    await page.locator('[data-testid="auto-play-start"]').click();

    // 运行状态条目应出现（启动时进入进行中）
    await expect(autoPlayMessage(page)).toHaveAttribute('data-status', 'pending', { timeout: 3000 });

    // 等待翻页触发和图片加载错误处理（缓冲按性能基线缩放）
    await waitForPerf(page, 3000, perfBaseline);

    // 图片加载失败后，自动播放遇错停止：运行状态条转 failed 并携带原因作为详情
    const autoplayEntry = autoPlayMessage(page);
    await expect(autoplayEntry).toHaveAttribute('data-status', 'failed', { timeout: 3000 });
    const detailBtn = autoplayEntry.getByTestId('reader-message-detail-btn');
    await expect(detailBtn).toHaveCount(1);
    await detailBtn.click();
    await expect(page.getByTestId('reader-message-detail')).toContainText('页面加载失败', {
      timeout: 3000,
    });
    await page.keyboard.press('Escape');

    // 恢复路由拦截
    await restoreRoute();
  });

  /**
   * 正常 - 自动换卷后从新卷第一页继续播放
   * 场景：第一卷翻到末页后自动换卷到第二卷（无历史进度），验证从第二卷第一页开始继续播放
   * 覆盖：末页由自动播放按「当前卷信息 + 上次返回的 pageRange」自行判定后直接调 nextVolume()
   *       （不再先请求页）、方法返回新卷当前屏事实 + 卷信息并继续
   */
  test('正常 - 自动换卷后从新卷第一页继续播放', async ({ request, page }) => {
    // 获取前两卷信息
    const volRes = await request.post(`${BASE_URL}/api/volumes`, { data: {} });
    const volJson = await volRes.json();
    expect(volJson.items.length).toBeGreaterThan(1);
    const items = volJson.items as Array<{ id: number; display_title: string; page_count: number }>;
    const volA = items[0];
    const volB = items[1];

    // 打开第一卷
    await page.goto(`/read/${volA.id}`);
    await page.waitForLoadState('networkidle');
    await expect(page.locator('[data-testid="reader-info-btn"]')).toHaveAttribute('title', volA.display_title, { timeout: 5000 });

    // 跳转到末页
    const pageLabel = page.locator('[data-testid="pager-label"]');
    await expect(pageLabel).toBeVisible({ timeout: 3000 });
    await pageLabel.click();
    const jumpInput = page.locator('[data-testid="pager-input"]');
    await jumpInput.fill(String(volA.page_count));
    await jumpInput.press('Enter');
    await expect(pageLabel).toHaveText(new RegExp(`${volA.page_count}\\s*/\\s*${volA.page_count}`), { timeout: 3000 });

    // 启动自动播放（勾选换卷，短间隔 0.5 秒）
    await page.keyboard.press('a');
    await expect(page.locator('[data-testid="auto-play-panel"]')).toBeVisible({ timeout: 3000 });
    const intervalInput = page.locator('[data-testid="auto-play-panel"] input[type="number"]');
    await intervalInput.fill('0.5');
    await page.locator('[data-testid="auto-play-start"]').click();
    await expect(autoPlayMessage(page)).toHaveAttribute('data-status', 'pending', { timeout: 3000 });

    // 等待换卷到第二卷（页面切换 + 图片加载）
    await expect(page.locator('[data-testid="reader-info-btn"]')).toHaveAttribute('title', volB.display_title, { timeout: 15000 });

    // 验证页码为第二卷第1页
    const text = (await pageLabel.textContent()) || '';
    const match = text.match(/(\d+)\s*\/\s*(\d+)/);
    expect(match).toBeTruthy();
    expect(parseInt(match![1]!)).toBe(1);
    expect(parseInt(match![2]!)).toBe(volB.page_count);

    // 确认自动播放仍在继续（运行状态条目仍为进行中）
    await expect(autoPlayMessage(page)).toHaveAttribute('data-status', 'pending', { timeout: 3000 });

    // 停止自动播放
    await page.keyboard.press('a');
  });

  /**
   * 正常 - 自动换卷后从历史页开始播放
   * 场景：第二卷有历史进度（之前阅读过），第一卷翻到末页后自动换卷到第二卷
   * 覆盖：换卷后 openVolume 从 localStorage 恢复进度
   */
  test('正常 - 自动换卷后从历史页开始播放', async ({ request, page }) => {
    // 获取前两卷信息
    const volRes = await request.post(`${BASE_URL}/api/volumes`, { data: {} });
    const volJson = await volRes.json();
    expect(volJson.items.length).toBeGreaterThan(1);
    const items = volJson.items as Array<{ id: number; display_title: string; page_count: number }>;
    const volA = items[0];
    const volB = items[1];
    expect(volB.page_count).toBeGreaterThan(2);

    // 预先设置第二卷的历史进度（第2页）
    await page.goto('/');
    await page.waitForLoadState('networkidle');
    await seedProgress(page, {
      [volB.id]: {
        lastPage: 1,
        title: volB.display_title,
        totalPages: volB.page_count,
        lastViewedAt: Date.now(),
      },
    });

    // 打开第一卷
    await page.goto(`/read/${volA.id}`);
    await page.waitForLoadState('networkidle');
    await expect(page.locator('[data-testid="reader-info-btn"]')).toHaveAttribute('title', volA.display_title, { timeout: 5000 });

    // 跳转到末页
    const pageLabel = page.locator('[data-testid="pager-label"]');
    await expect(pageLabel).toBeVisible({ timeout: 3000 });
    await pageLabel.click();
    const jumpInput = page.locator('[data-testid="pager-input"]');
    await jumpInput.fill(String(volA.page_count));
    await jumpInput.press('Enter');
    await expect(pageLabel).toHaveText(new RegExp(`${volA.page_count}\\s*/\\s*${volA.page_count}`), { timeout: 3000 });

    // 启动自动播放（勾选换卷，短间隔 0.5 秒）
    await page.keyboard.press('a');
    await expect(page.locator('[data-testid="auto-play-panel"]')).toBeVisible({ timeout: 3000 });
    const intervalInput = page.locator('[data-testid="auto-play-panel"] input[type="number"]');
    await intervalInput.fill('0.5');
    await page.locator('[data-testid="auto-play-start"]').click();
    await expect(autoPlayMessage(page)).toHaveAttribute('data-status', 'pending', { timeout: 3000 });

    // 等待换卷到第二卷
    await expect(page.locator('[data-testid="reader-info-btn"]')).toHaveAttribute('title', volB.display_title, { timeout: 15000 });

    // 验证页码为历史页（第2页）
    const text = (await pageLabel.textContent()) || '';
    const match = text.match(/(\d+)\s*\/\s*(\d+)/);
    expect(match).toBeTruthy();
    expect(parseInt(match![1]!)).toBe(2);

    // 停止自动播放
    await page.keyboard.press('a');
  });

  /**
   * 异常 - 自动换卷到最后一卷无下一卷时停止并提示
   * 场景：打开私有末卷（2 页，私有尾带 mtime 排在全部共享卷之后），启动自动翻页（勾选换卷，
   *       间隔 0.5s），从第 1 页自动翻到末页后尝试换卷。
   * 覆盖：下一卷取数无结果（无下一卷）→ 一次性提示「已到最后一卷」+「下一卷」动作不动作
   *       （当前卷未变）→ 自动播放正常停止；「无下一卷」以私有末卷经真实 API 自证链尾
   *       （不用 route 伪造邻居、不依赖列表位置）
   */
  test('异常 - 自动换卷到最后一卷无下一卷时停止并提示', async ({ request, page }) => {
    const root = await createPrivateRoot(request, 'priv-reader__autoplay-last-volume');
    root.addFolderVolume('last', { pages: 2 });
    await root.sync();
    const vol = await root.resolveVolume('last');
    await assertChainEdge(request, vol.id, 'next', '私有末卷');

    await openVolumeInReader(page, vol.id, vol.display_title);

    // 启动自动播放（勾选换卷，短间隔 0.5 秒）：第 1 页 → 末页 → 尝试换卷
    await page.keyboard.press('a');
    await expect(page.locator('[data-testid="auto-play-panel"]')).toBeVisible({ timeout: 3000 });
    const intervalInput = page.locator('[data-testid="auto-play-panel"] input[type="number"]');
    await intervalInput.fill('0.5');
    await page.locator('[data-testid="auto-play-start"]').click();
    await expect(autoPlayMessage(page)).toHaveAttribute('data-status', 'pending', { timeout: 3000 });

    // 翻到末页后尝试换卷：无下一卷 → 阅读器消息窗口的一次性提示（由切卷链路产生）
    const lastVolumeEdge = page
      .locator('[data-testid="reader-message"]')
      .filter({ hasText: '已到最后一卷' });
    await expect(lastVolumeEdge.locator('[data-testid="reader-message-text"]')).toHaveText(
      '已到最后一卷',
      { timeout: 15000 },
    );
    // 唯一性：自动播放不再自行产生该提示，与手动链路同为一条
    await expect(lastVolumeEdge).toHaveCount(1);

    // 自动播放已停止：运行状态条目转 done
    await expect(autoPlayMessage(page)).toHaveAttribute('data-status', 'done', { timeout: 3000 });

    await cleanupPrivateRoot(request, root);
  });

  /**
   * 异常 - 自动换卷时新卷打开失败 应该停止播放并由运行消息携带失败原因
   * 场景：test_comic_1 末页自动换卷（邻接关系 test_comic_1→test_comic_2 经特征表自证），
   *       路由拦截让「新卷的卷信息接口」返回 500，新卷打开失败
   * 预期：打开卷只抛错、不自行写消息——自动播放按「遇错停止」收尾，「自动播放」条目为 failed，
   *       失败原因（打开失败的错误原因）作为该条详情；窗口中没有独立的「打开卷失败」条目
   * 覆盖：切卷取得下一卷 → 导航 → 新卷打开失败 →「下一卷」动作抛错（原因 = 卷打开失败）
   *       → 自动播放遇错停止（失败原因随运行消息交出）
   */
  test('异常 - 自动换卷时新卷打开失败 应该停止播放并由运行消息携带失败原因', async ({ request, page }) => {
    const volA = await resolveSharedVolume(request, 'test_comic_1');
    const volB = await resolveSharedVolume(request, 'test_comic_2');
    await assertNeighborIs(request, volA.row.id, 'next', volB.row.id, '共享链 test_comic_1→test_comic_2');

    // 仅让「新卷的卷信息接口」（GET /api/volumes/<新卷 id>）返回 500（瞬态故障注入，不改数据语义）
    await page.route('**/api/volumes/*', async (route) => {
      const matched = /\/api\/volumes\/(\d+)$/.exec(new URL(route.request().url()).pathname);
      if (route.request().method() === 'GET' && matched && Number(matched[1]) === volB.row.id) {
        await route.fulfill({
          status: 500,
          contentType: 'application/json',
          body: JSON.stringify({ error: '卷打开失败' }),
        });
        return;
      }
      await route.continue();
    });

    await openVolumeInReader(page, volA.row.id, volA.row.display_title);

    // 跳到末页（自动播放随即在末页发出换卷事件）
    const pageLabel = page.locator('[data-testid="pager-label"]');
    await expect(pageLabel).toBeVisible({ timeout: 3000 });
    await pageLabel.click();
    const jumpInput = page.locator('[data-testid="pager-input"]');
    await jumpInput.fill(String(volA.row.page_count));
    await jumpInput.press('Enter');
    await expect(pageLabel).toHaveText(
      new RegExp(`${volA.row.page_count}\\s*/\\s*${volA.row.page_count}`),
      { timeout: 3000 },
    );

    await page.keyboard.press('a');
    await expect(page.locator('[data-testid="auto-play-panel"]')).toBeVisible({ timeout: 3000 });
    await page.locator('[data-testid="auto-play-panel"] input[type="number"]').fill('0.5');
    await page.locator('[data-testid="auto-play-start"]').click();
    await expect(autoPlayMessage(page)).toHaveAttribute('data-status', 'pending', { timeout: 3000 });

    // 新卷打开失败：只经「下一卷」动作抛错带出 → 自动播放遇错停止，运行状态条转 failed 并携带原因作为详情
    const autoplayEntry = autoPlayMessage(page);
    await expect(autoplayEntry).toHaveCount(1);
    await expect(autoplayEntry).toHaveAttribute('data-status', 'failed', { timeout: 15000 });
    // 打开卷不再自行写消息：窗口中没有独立的「打开卷失败」条目
    await expect(
      page.locator('[data-testid="reader-message"]').filter({ hasText: '打开卷失败' }),
    ).toHaveCount(0);
    const detailBtn = autoplayEntry.getByTestId('reader-message-detail-btn');
    await expect(detailBtn).toHaveCount(1);
    await detailBtn.click();
    await expect(page.getByTestId('reader-message-detail')).toContainText('卷打开失败', {
      timeout: 3000,
    });
    await page.keyboard.press('Escape');
  });

  /**
   * 正常 - 自动换卷后新卷只有1页时继续换卷
   * 场景：造私有链 A（3 页）→ B（1 页）→ C（2 页），私有尾带 mtime 逐卷递减，链位经真实
   *       API 自证；从 A 末页自动换卷到 B（仅 1 页），B 继续换卷到 C
   * 覆盖：末页换卷路径，1页卷自动继续换卷
   */
  test('正常 - 自动换卷后新卷只有1页时继续换卷', async ({ request, page }) => {
    const root = await createPrivateRoot(request, 'priv-reader__autoplay-one-page');
    root.addFolderVolume('a', { pages: 3 });
    root.addFolderVolume('b', { pages: 1 });
    root.addFolderVolume('c', { pages: 2 });
    await root.sync();
    const volA = await root.resolveVolume('a');
    const volB = await root.resolveVolume('b');
    const volC = await root.resolveVolume('c');
    // 私有尾带 mtime 逐卷递减：链序 A → B → C，经真实 API 自证
    await assertNeighborIs(request, volA.id, 'next', volB.id, '私有链 A→B');
    await assertNeighborIs(request, volB.id, 'next', volC.id, '私有链 B→C');
    await assertChainEdge(request, volC.id, 'next', '私有链尾 C');

    // 打开第一卷
    await page.goto(`/read/${volA.id}`);
    await page.waitForLoadState('networkidle');
    await expect(page.locator('[data-testid="reader-info-btn"]')).toHaveAttribute('title', volA.display_title, { timeout: 5000 });

    // 跳转到末页
    const pageLabel = page.locator('[data-testid="pager-label"]');
    await expect(pageLabel).toBeVisible({ timeout: 3000 });
    await pageLabel.click();
    const jumpInput = page.locator('[data-testid="pager-input"]');
    await jumpInput.fill(String(volA.page_count));
    await jumpInput.press('Enter');
    await expect(pageLabel).toHaveText(new RegExp(`${volA.page_count}\\s*/\\s*${volA.page_count}`), { timeout: 3000 });

    // 启动自动播放（勾选换卷，短间隔 0.5 秒）
    await page.keyboard.press('a');
    await expect(page.locator('[data-testid="auto-play-panel"]')).toBeVisible({ timeout: 3000 });
    const intervalInput = page.locator('[data-testid="auto-play-panel"] input[type="number"]');
    await intervalInput.fill('0.5');
    await page.locator('[data-testid="auto-play-start"]').click();
    await expect(autoPlayMessage(page)).toHaveAttribute('data-status', 'pending', { timeout: 3000 });

    // 等待第一次换卷到第二卷
    await expect(page.locator('[data-testid="reader-info-btn"]')).toHaveAttribute('title', volB.display_title, { timeout: 15000 });

    // 确认自动播放仍在继续
    await expect(autoPlayMessage(page)).toHaveAttribute('data-status', 'pending', { timeout: 3000 });

    // 等待第二次换卷到第三卷（volB 只有 1 页，换卷后应自动继续换卷到下一卷）
    await expect(page.locator('[data-testid="reader-info-btn"]')).toHaveAttribute('title', volC.display_title, { timeout: 15000 });

    // 验证页码为第三卷第1页
    const text = (await pageLabel.textContent()) || '';
    const match = text.match(/(\d+)\s*\/\s*(\d+)/);
    expect(match).toBeTruthy();
    expect(parseInt(match![1]!)).toBe(1);
    expect(parseInt(match![2]!)).toBe(volC.page_count);

    // 确认自动播放仍在继续
    await expect(autoPlayMessage(page)).toHaveAttribute('data-status', 'pending', { timeout: 3000 });

    // 停止自动播放
    await page.keyboard.press('a');

    await cleanupPrivateRoot(request, root);
  });

  /**
   * 正常 - 自动换卷后从第一页翻到第二页
   * 场景：第一卷翻到末页后换卷到第二卷，验证换卷后从第一页正常翻到第二页
   * 覆盖：换卷后的翻页时序正确（等待页面就绪 + x秒后才翻页）
   */
  test('正常 - 自动换卷后从第一页翻到第二页', async ({ request, page }) => {
    // 获取前两卷信息
    const volRes = await request.post(`${BASE_URL}/api/volumes`, { data: {} });
    const volJson = await volRes.json();
    expect(volJson.items.length).toBeGreaterThan(1);
    const items = volJson.items as Array<{ id: number; display_title: string; page_count: number }>;
    const [volA, volB] = items;
    expect(volB.page_count).toBeGreaterThan(1);

    // 打开第一卷
    await page.goto(`/read/${volA.id}`);
    await page.waitForLoadState('networkidle');
    await expect(page.locator('[data-testid="reader-info-btn"]')).toHaveAttribute('title', volA.display_title, { timeout: 5000 });

    // 跳转到末页
    const pageLabel = page.locator('[data-testid="pager-label"]');
    await expect(pageLabel).toBeVisible({ timeout: 3000 });
    await pageLabel.click();
    const jumpInput = page.locator('[data-testid="pager-input"]');
    await jumpInput.fill(String(volA.page_count));
    await jumpInput.press('Enter');
    await expect(pageLabel).toHaveText(new RegExp(`${volA.page_count}\\s*/\\s*${volA.page_count}`), { timeout: 3000 });

    // 启动自动播放（勾选换卷，短间隔 0.5 秒）
    await page.keyboard.press('a');
    await expect(page.locator('[data-testid="auto-play-panel"]')).toBeVisible({ timeout: 3000 });
    const intervalInput = page.locator('[data-testid="auto-play-panel"] input[type="number"]');
    await intervalInput.fill('0.5');
    await page.locator('[data-testid="auto-play-start"]').click();
    await expect(autoPlayMessage(page)).toHaveAttribute('data-status', 'pending', { timeout: 3000 });

    // 等待换卷到第二卷
    await expect(page.locator('[data-testid="reader-info-btn"]')).toHaveAttribute('title', volB.display_title, { timeout: 15000 });

    // 验证页码为第二卷第1页
    const text = (await pageLabel.textContent()) || '';
    const match = text.match(/(\d+)\s*\/\s*(\d+)/);
    expect(match).toBeTruthy();
    expect(parseInt(match![1]!)).toBe(1);
    expect(parseInt(match![2]!)).toBe(volB.page_count);

    // 确认自动播放仍在继续
    await expect(autoPlayMessage(page)).toHaveAttribute('data-status', 'pending', { timeout: 3000 });

    // 等待翻页到第二页（0.5秒间隔 + 加载时间）
    await expect(pageLabel).toHaveText(/2\s*\/\s*\d+/, { timeout: 10000 });

    // 确认自动播放仍在继续
    await expect(autoPlayMessage(page)).toHaveAttribute('data-status', 'pending', { timeout: 3000 });

    // 停止自动播放
    await page.keyboard.press('a');
  });

  /**
   * 造私有动图末卷（3 页 anim.gif / anim.webp / static.gif）并自证其为链尾（无下一卷）。
   *
   * 私有尾带 mtime 排在全部共享卷之后，故该卷是当前库的最后一卷——「末页无下一卷」语义
   * 由真实 API 自证，不再依赖共享动图组是否处于链尾（批 3 物化 zzz_anim_multi 后 zzz_anim_test
   * 已有后继）。返回私有根句柄与其卷行。
   */
  async function createPrivateAnimTailVolume(request: APIRequestContext, rootName: string) {
    const root = await createPrivateRoot(request, rootName);
    // 条目名带根名前缀：避免与共享动图卷同内容被指纹去重折叠
    root.addZipVolume('anim', { entries: buildAnimZipEntries(root.name) });
    await root.sync();
    const vol = await root.resolveVolume('anim');
    await assertChainEdge(request, vol.id, 'next', `私有动图末卷 ${rootName}`);
    return { root, vol };
  }

  /**
   * 正常 - 单页模式自动播放遇动图页 应该在动图播放完一轮后换页（而非等待间隔）
   * 场景：动图卷 single 模式（第 1 页 anim.gif 动图 2 帧×100ms = 一轮 200ms），自动播放
   *       间隔 1s（远大于动图一轮，关闭自动换卷）。启动即翻到第 2 页（anim.webp 动图），动图
   *       播放完一轮（200ms）即换页到第 3 页——而非等待 1s 用户间隔。
   * 判定（调试层样本）：第 2 页实例的帧样本逐帧推进到本轮末帧、换屏冻结前状态都是 playing
   *       （冻结本身会再写一条同帧的 paused 样本，播放事实按冻结前最后一条判定），渲染盒在
   *       视口内水平居中；样本只存在于该实例挂载且在播期间，且页码在其后远小于用户间隔的
   *       时间（实测 < 800ms，一轮约 200ms）就前进到第 3 页 → 换页由动图一轮驱动而非间隔
   *       （上限按本次运行的性能基线放大，参考机为 800ms / 900ms）
   * 覆盖：SmartImage 以对象对外暴露图形种类与加载状态并可等待「本图一轮播完」→
   *       单页模式只交出本页 1 个对象 → 自动播放等图片加载成功后等该对象报播放完毕（即翻页）
   */
  test('正常 - 单页模式自动播放遇动图页 应该在动图播放完一轮后换页（而非等待间隔）', async ({ page, perfBaseline }) => {
    await enableImageDebug(page);
    await openAnimVolume(page);
    await startImageDebugCollection(page);

    await page.keyboard.press('a');
    await expect(page.locator('[data-testid="auto-play-panel"]')).toBeVisible({ timeout: 3000 });
    // 关闭自动换卷：末页回到「按用户间隔后正常停止」，末页状态稳定（换卷会立即进入下一卷）
    await page.locator('[data-testid="auto-play-panel"] input[type="checkbox"]').uncheck();
    const input = page.locator('[data-testid="auto-play-panel"] input[type="number"]');
    await input.fill('1');
    await page.locator('[data-testid="auto-play-start"]').click();
    await expect(autoPlayMessage(page)).toHaveAttribute('data-status', 'pending', { timeout: 3000 });

    // 第 2 页（anim.webp 动图）已在播：调试层样本里出现该实例的播放帧
    await expect
      .poll(
        async () => {
          const instances = await readImageDebugCollection(page);
          return instancesOnPage(instances, 2).reduce((frames, instance) => frames + framesOf(instance).length, 0);
        },
        {
          timeout: 5000,
          intervals: [20],
          message: '第 2 页（anim.webp）应在调试层样本里出现播放帧',
        },
      )
      .toBeGreaterThan(0);
    const playbackStartedAt = Date.now();

    // 一轮播完即换页：页码远早于用户间隔（1s）就前进到第 3 页
    await expect(page.locator('[data-testid="pager-label"]')).toHaveText(/3\s*\/\s*3/, {
      timeout: 5000,
    });
    const flipDelay = Date.now() - playbackStartedAt;
    expect(
      flipDelay,
      `第 2 页应在动图一轮（约 200ms）后换页，而非等用户间隔 1s；实测 ${flipDelay}ms（上限 ${scaleMs(800, perfBaseline)}ms，含性能基线系数）`,
    ).toBeLessThan(scaleMs(800, perfBaseline));

    // 换页后复核第 2 页实例的全部样本（含封冻前最后一刻）：帧序 + 渲染坐标 + 样本跨度
    const page2 = instancesOnPage(await readImageDebugCollection(page), 2);
    expect(page2, '第 2 页（anim.webp）应有 1 个调试层实例').toHaveLength(1);
    expectAnimationPlayedBeforeFreeze(page2[0]!, '第 2 页（anim.webp）');
    expectBoxOnScreen(framesOf(page2[0]!)[0]!, page.viewportSize()!, '第 2 页（anim.webp）');

    // 而非等待用户间隔（1s）：第 2 页从起播到卸载的样本跨度 ≈ 一轮（2×100ms），远小于间隔
    const span = spanMs(page2[0]!);
    expect(
      span,
      `第 2 页应在动图一轮（约 200ms）后换页，而非等用户间隔 1s；第 2 页样本跨度 ${span}ms（上限 ${scaleMs(900, perfBaseline)}ms，含性能基线系数）`,
    ).toBeLessThan(scaleMs(900, perfBaseline));

    // 末页（不换卷）按用户间隔后正常停止：页码稳定停在第 3 页
    await expect(autoPlayMessage(page)).toHaveAttribute('data-status', 'done', { timeout: 4000 });
    await expect(page.locator('[data-testid="pager-label"]')).toHaveText(/3\s*\/\s*3/);

    await stopImageDebugCollection(page);
  });

  /**
   * 正常 - 自动播放动图页之后进入静态页 应该恢复按用户间隔换页
   * 场景：私有动图末卷（3 页 anim.gif / anim.webp / static.gif）single 模式自动播放（间隔 1.5s）：
   *       动图页（anim.gif/anim.webp）各等一轮（200ms）快速翻页到第 3 页（static.gif 静态页）；
   *       静态页恢复按用户间隔——本屏对象列表为 1 张非动图（等了 1.5s 间隔才走下一步）
   *       → 末页无下一卷 → 自动停止。
   * 判定（调试层样本）：第 2 页实例的样本逐帧推进到本轮末帧、换屏冻结前状态都是 playing
   *       （冻结本身会再写一条同帧的 paused 样本，播放事实按冻结前最后一条判定）、渲染盒居中，
   *       页码在其后（远小于 1.5s）才前进；第 3 页出现到自动播放停止的时间差 ≥ 用户间隔
   *       （1.5s）——静态页不走动图策略；「远小于间隔」的上限按本次运行的性能基线放大
   * 覆盖：动图（本屏 1 个对象且为动图 → 等它报播放完毕 → 立即下一步）→ 静态（对象非动图 → 按间隔）
   *       路径切换；末页停止以私有末卷自证无下一卷（共享动图组在批 3 后已非链尾，不能依赖其链位）
   */
  test('正常 - 自动播放动图页之后进入静态页 应该恢复按用户间隔换页', async ({ request, page, perfBaseline }) => {
    const { root, vol } = await createPrivateAnimTailVolume(request, 'priv-reader__autoplay-anim-static');
    await enableImageDebug(page);
    await openVolumeInReader(page, vol.id, vol.display_title);
    await startImageDebugCollection(page);

    await page.keyboard.press('a');
    await expect(page.locator('[data-testid="auto-play-panel"]')).toBeVisible({ timeout: 3000 });
    const input = page.locator('[data-testid="auto-play-panel"] input[type="number"]');
    await input.fill('1.5');
    await page.locator('[data-testid="auto-play-start"]').click();
    await expect(autoPlayMessage(page)).toHaveAttribute('data-status', 'pending', { timeout: 3000 });

    // 动图页（anim.webp）已在播：调试层样本里出现该实例的播放帧
    await expect
      .poll(
        async () => {
          const instances = await readImageDebugCollection(page);
          return instancesOnPage(instances, 2).reduce((frames, instance) => frames + framesOf(instance).length, 0);
        },
        {
          timeout: 5000,
          intervals: [20],
          message: '第 2 页（anim.webp）应在调试层样本里出现播放帧',
        },
      )
      .toBeGreaterThan(0);
    const playbackStartedAt = Date.now();

    // 一轮播完即换页：页码远早于用户间隔（1.5s）就前进到第 3 页（static.gif 静态页）
    const label = page.locator('[data-testid="pager-label"]');
    await expect
      .poll(async () => (await label.innerText()).trim(), { timeout: 5000, intervals: [20] })
      .toMatch(/3\s*\/\s*3/);
    const staticPageAt = Date.now();
    const flipDelay = staticPageAt - playbackStartedAt;
    expect(
      flipDelay,
      `第 2 页应在动图一轮（约 200ms）后换页，而非等用户间隔 1.5s；实测 ${flipDelay}ms（上限 ${scaleMs(1200, perfBaseline)}ms，含性能基线系数）`,
    ).toBeLessThan(scaleMs(1200, perfBaseline));

    // 换页后复核第 2 页实例的全部样本（含封冻前最后一刻）
    const page2 = instancesOnPage(await readImageDebugCollection(page), 2);
    expect(page2, '第 2 页（anim.webp）应有 1 个调试层实例').toHaveLength(1);
    expectAnimationPlayedBeforeFreeze(page2[0]!, '第 2 页（anim.webp）');
    expectBoxOnScreen(framesOf(page2[0]!)[0]!, page.viewportSize()!, '第 2 页（anim.webp）');
    const animSpan = spanMs(page2[0]!);
    expect(
      animSpan,
      `第 2 页应在动图一轮（约 200ms）后换页，而非等用户间隔 1.5s；样本跨度 ${animSpan}ms（上限 ${scaleMs(900, perfBaseline)}ms，含性能基线系数）`,
    ).toBeLessThan(scaleMs(900, perfBaseline));

    // 静态页恢复按用户间隔：第 3 页出现到自动播放停止（末页无下一卷）≈ 用户间隔 1.5s
    await expect
      .poll(() => autoPlayMessage(page).getAttribute('data-status'), { timeout: 6000, intervals: [20] })
      .toBe('done');
    const staticWaited = Date.now() - staticPageAt;
    expect(
      staticWaited,
      `静态页应按用户间隔（1.5s）后才走下一步，实际 ${staticWaited}ms（为 0 附近说明静态页被误按动图策略处理）`,
    ).toBeGreaterThanOrEqual(1300);

    await expect(label).toHaveText(/3\s*\/\s*3/);
    await stopImageDebugCollection(page);
    await cleanupPrivateRoot(request, root);
  });

  /**
   * 异常 - 自动播放等待动图播放期间停止 应该不再换页
   * 场景：慢动图卷 zzz_anim_multi（第 2 页 2 帧×500ms = 一轮 1000ms）single 模式自动播放
   *       （间隔 5s）：启动即翻到第 2 页（动图，等待一轮播完再换页）→ 动图播放期间点击页面停止
   *       （pointerdown → stopAutoPlay，代次递增）→ 后续等待随即退出，不再请求下一步。
   * 判定（调试层样本）：停止前第 2 页实例已有 playing 帧样本（确实处在等一轮期间）；
   *       停止后等远超一轮的时长，采集里不再出现其它页的样本（未换页），页码仍为第 2 页
   * 覆盖：等待动图播完一轮期间停止后不再换页（停止后本轮等待退出，不触发下一步）
   */
  test('异常 - 自动播放等待动图播放期间停止 应该不再换页', async ({ request, page }) => {
    await enableImageDebug(page);
    const vol = await resolveSharedVolume(request, ANIM_MULTI_TITLE);
    await openVolumeInReader(page, vol.row.id, ANIM_MULTI_TITLE);
    await startImageDebugCollection(page);

    await page.keyboard.press('a');
    await expect(page.locator('[data-testid="auto-play-panel"]')).toBeVisible({ timeout: 3000 });
    const input = page.locator('[data-testid="auto-play-panel"] input[type="number"]');
    await input.fill('5');
    await page.locator('[data-testid="auto-play-start"]').click();
    await expect(autoPlayMessage(page)).toHaveAttribute('data-status', 'pending', { timeout: 3000 });

    // 第 2 页动图已在播放（调试层样本里出现该实例的帧）：此刻自动播放正在等它播完一轮
    await expect
      .poll(
        async () => {
          const instances = await readImageDebugCollection(page);
          return instancesOnPage(instances, 2).reduce((frames, instance) => frames + framesOf(instance).length, 0);
        },
        {
          timeout: 5000,
          intervals: [20],
          message: '第 2 页（慢动图）应在调试层样本里出现播放帧',
        },
      )
      .toBeGreaterThan(0);
    await expect(autoPlayMessage(page)).toHaveAttribute('data-status', 'pending');

    // 动图播放期间点击页面停止自动播放（pointerdown 全局监听 → stopAutoPlay）
    await page.mouse.click(400, 300);
    await expect(autoPlayMessage(page)).toHaveAttribute('data-status', 'done', { timeout: 2000 });

    // 停止后不再换页：等远超动图一轮（1000ms）的时长，采集里不再出现其它页，页码仍为第 2 页
    await page.waitForTimeout(1500);
    const labels = (await readImageDebugCollection(page)).flatMap((instance) =>
      instance.samples.map((sample) => sample.label),
    );
    expect(
      labels.filter((label) => labelPageNumber(label) !== 2),
      '停止后不应再换页（采集里出现了其它页的调试层样本）',
    ).toHaveLength(0);
    await expect(page.locator('[data-testid="pager-label"]')).toHaveText(/2\s*\/\s*6/);

    await stopImageDebugCollection(page);
  });

  /**
   * 正常 - 多页模式（双页 / 行填充）自动播放应该按用户等待时间翻页
   * 场景：关闭自动换卷（避免末页换卷干扰计时），等待时间 2s：
   *       ① 双页模式（共享动图卷 zzz_anim_multi，6 页 = 3 跨页，首跨含动图）——启动即翻一屏，
   *          下一屏按用户等待时间（≥1.8s）而非立即；
   *       ② 行填充模式（窄视口使一屏 3 页，4 页卷）——启动即翻到末屏，再按用户等待时间后正常停止
   * 预期：两种多页模式一律等用户等待时间（本屏含动图也不立即）；运行期间条目为 pending
   * 覆盖：本屏交出多个图片对象（双页 / 行填充）时一律按用户等待时间，与单页动图的「立即」形成对照
   */
  test('正常 - 多页模式（双页/行填充）自动播放应该按用户等待时间翻页', async ({ request, page }) => {
    // ---- ① 双页模式：含动图的跨页也按等待时间 ----
    const animVol = await resolveSharedVolume(request, ANIM_MULTI_TITLE);
    await openVolumeInReader(page, animVol.row.id, ANIM_MULTI_TITLE);
    await page.locator('select').first().selectOption('double');
    await expect(page.locator('select').first()).toHaveValue('double');

    await page.keyboard.press('a');
    await expect(page.locator('[data-testid="auto-play-panel"]')).toBeVisible({ timeout: 3000 });
    await page.locator('[data-testid="auto-play-panel"] input[type="checkbox"]').uncheck();
    await page.locator('[data-testid="auto-play-panel"] input[type="number"]').fill('2');
    await page.locator('[data-testid="auto-play-start"]').click();
    await expect(autoPlayMessage(page)).toHaveAttribute('data-status', 'pending', { timeout: 3000 });

    const pageLabel = page.locator('[data-testid="pager-label"]');
    // 两次翻屏都用 50ms 采样：断言的是等待时间本身，不被断言轮询粒度放大误差
    await expect
      .poll(async () => (await pageLabel.innerText()).trim(), { timeout: 15000, intervals: [50] })
      .toMatch(/3-4\s*\/\s*6/); // 启动即翻一屏
    const spreadStart = Date.now();
    await expect
      .poll(async () => (await pageLabel.innerText()).trim(), { timeout: 15000, intervals: [50] })
      .toMatch(/5-6\s*\/\s*6/); // 下一屏按等待时间
    const spreadWaited = Date.now() - spreadStart;
    expect(
      spreadWaited,
      `双页模式（本屏多个对象）应按用户等待时间翻屏（≥1.8s；本屏含动图也不立即），实际 ${spreadWaited}ms`,
    ).toBeGreaterThanOrEqual(1800);
    await expect(autoPlayMessage(page)).toHaveAttribute('data-status', 'pending', { timeout: 3000 });

    // ---- ② 行填充模式：按等待时间后正常停止 ----
    const staticVol = await resolveSharedVolume(request, 'test_comic_2');
    await page.setViewportSize({ width: 220, height: 800 });
    await openVolumeInReader(page, staticVol.row.id, staticVol.row.display_title);
    await page.locator('select').first().selectOption('row_fill');

    await page.keyboard.press('a');
    await expect(page.locator('[data-testid="auto-play-panel"]')).toBeVisible({ timeout: 3000 });
    await page.locator('[data-testid="auto-play-panel"] input[type="checkbox"]').uncheck();
    await page.locator('[data-testid="auto-play-panel"] input[type="number"]').fill('2');
    await page.locator('[data-testid="auto-play-start"]').click();
    await expect(autoPlayMessage(page)).toHaveAttribute('data-status', 'pending', { timeout: 3000 });

    const rowLabel = page.locator('[data-testid="pager-label"]');
    await expect
      .poll(async () => (await rowLabel.innerText()).trim(), { timeout: 8000, intervals: [50] })
      .toMatch(/4\s*\/\s*4/); // 启动即翻到末屏（窄视口一屏 3 页）
    const stopStart = Date.now();
    await expect
      .poll(() => autoPlayMessage(page).getAttribute('data-status'), { timeout: 8000, intervals: [50] })
      .toBe('done');
    const stopWaited = Date.now() - stopStart;
    expect(
      stopWaited,
      `行填充模式（本屏多个对象）到末页后应按用户等待时间再停止（≥1.8s），实际 ${stopWaited}ms`,
    ).toBeGreaterThanOrEqual(1800);
    await page.setViewportSize({ width: 1280, height: 800 });
  });

  /**
   * 异常 - 双页模式/行填充模式自动播放遇动图 应该仍按用户间隔换页（范围外回归）
   * 场景：双页模式（私有动图末卷：第 1 跨页含 anim.gif + anim.webp，原生 <img> 播放）自动播放
   *       （间隔 1s）：启动即翻到末跨页 3/3，运行状态按间隔（1s）停留后自动停止——而非
   *       动图一轮 200ms 立即停止/换页；行填充模式（私有 4 页正常末卷，本屏多个对象
   *       同路径等价回归；动图卷 3 页一屏无法推进自动播放）：窄视口使每行仅 1 页（一屏 3 页、
   *       第 4 页留作后续），自动播放启动即翻到末页（4/4）后按间隔（1s）停留再自动停止。
   * 覆盖：DoubleMode/RowFillMode 交出本屏多个图片对象 → 一律按用户等待时间
   *       （本屏含动图也不立即，动图策略范围外回归）；
   *       两种末页停止均以私有末卷自证无下一卷（共享动图组在批 3 后已非链尾）
   */
  test('异常 - 双页模式/行填充模式自动播放遇动图 应该仍按用户间隔换页（范围外回归）', async ({ request, page }) => {
    // ---- 双页模式：私有动图末卷（第 1 跨页 = anim.gif + anim.webp，原生 <img> 浏览器自动播放）----
    const anim = await createPrivateAnimTailVolume(request, 'priv-reader__autoplay-double-anim');
    await openVolumeInReader(page, anim.vol.id, anim.vol.display_title);
    const displaySelect = page.locator('select').first();
    await displaySelect.selectOption('double');
    await expect(displaySelect).toHaveValue('double');

    await page.keyboard.press('a');
    await expect(page.locator('[data-testid="auto-play-panel"]')).toBeVisible({ timeout: 3000 });
    const input = page.locator('[data-testid="auto-play-panel"] input[type="number"]');
    await input.fill('1');
    await page.locator('[data-testid="auto-play-start"]').click();
    await expect(autoPlayMessage(page)).toHaveAttribute('data-status', 'pending', { timeout: 3000 });

    // 启动即翻到末跨页（3/3，双页 2 页一翻）
    await expect(page.locator('[data-testid="pager-label"]')).toHaveText(/3\s*\/\s*3/, { timeout: 5000 });
    // 按间隔：3/3 后 300ms（远小于 1s 间隔）运行状态仍为进行中（未因动图提前停止/换页）
    await page.waitForTimeout(300);
    await expect(autoPlayMessage(page)).toHaveAttribute('data-status', 'pending');
    // 间隔（1s）结束 → 末页无下一卷 → 自动停止（已自证链尾）
    await expect(autoPlayMessage(page)).toHaveAttribute('data-status', 'done', { timeout: 2500 });

    // 回收私有动图末卷，避免其参与后续私有行填充卷的链位
    await page.goto('/');
    await cleanupPrivateRoot(request, anim.root);

    // ---- 行填充模式：私有 4 页正常末卷（动图卷 3 页一屏无法推进，本屏多个对象同路径等价回归）----
    const rowRoot = await createPrivateRoot(request, 'priv-reader__autoplay-rowfill');
    rowRoot.addFolderVolume('rowfill', { pages: 4 });
    await rowRoot.sync();
    const rowVol = await rowRoot.resolveVolume('rowfill');
    await assertChainEdge(request, rowVol.id, 'next', '私有行填充末卷');

    // 行填充一屏放不下：默认 1280×800 视口 rows=3 下 4 页会一屏全显示（nextPage 恒 null 无法推进）。
    // 收窄视口至 220×800 使每行仅 1 页（rows=[[0],[1],[2]]，第 4 页留作自动播放后续页）。
    await page.setViewportSize({ width: 220, height: 800 });
    await page.goto(`/read/${rowVol.id}`);
    await page.waitForLoadState('networkidle');
    await expect(page.locator('[data-testid="reader-info-btn"]')).toHaveAttribute('title', rowVol.display_title, { timeout: 5000 });
    await page.locator('select').first().selectOption('row_fill');
    // 等布局 + 图片加载完成：窄视口每行 1 页 → 一屏 3 页（1-3 / 4），第 4 页留作后续
    const label = page.locator('[data-testid="pager-label"]');
    await expect(label).toHaveText(/1-3\s*\/\s*4/, { timeout: 8000 });

    await page.keyboard.press('a');
    await expect(page.locator('[data-testid="auto-play-panel"]')).toBeVisible({ timeout: 3000 });
    const rowInput = page.locator('[data-testid="auto-play-panel"] input[type="number"]');
    await rowInput.fill('1');
    await page.locator('[data-testid="auto-play-start"]').click();
    await expect(autoPlayMessage(page)).toHaveAttribute('data-status', 'pending', { timeout: 3000 });

    // 首次翻页（启动即翻，不等间隔）→ 翻到第 4 页（4 / 4，末页）
    await expect(label).toHaveText(/4\s*\/\s*4/, { timeout: 5000 });
    // 按间隔：到末页后 400ms（远小于 1s 间隔）运行状态仍为进行中、页码未变
    // （错误接入动图策略会在一轮 200ms 内连续翻页/停止）
    await page.waitForTimeout(400);
    await expect(label).toHaveText(/4\s*\/\s*4/);
    await expect(autoPlayMessage(page)).toHaveAttribute('data-status', 'pending');
    // 间隔（1s）结束 → 末页无下一卷 → 自动停止（已自证链尾）
    await expect(autoPlayMessage(page)).toHaveAttribute('data-status', 'done', { timeout: 2500 });

    await cleanupPrivateRoot(request, rowRoot);
  });
});

test.describe('自动播放动图页换页时机（scroll 模式）', () => {
  test.beforeAll(async ({ request }) => {
    await ensureSharedRoots(request);
  });

  /**
   * 正常 - 横向连页模式自动播放遇动图页 应该在中心槽动图播放完一轮后换页
   * 场景：动图卷 scroll 模式（中心槽 = anim.gif 动图 2 帧×100ms = 一轮 200ms，默认条带
   *       过渡 200ms）自动播放（间隔 1s，远大于动图一轮 + 过渡）：启动即翻到第 2 页
   *       （中心槽 anim.webp），过渡结束中心槽播放，动图一轮（200ms）播放完 → 立即换页
   *       到第 3 页——而非等待 1s 用户间隔（上限 900ms 按本次运行的性能基线放大）。
   * 覆盖：ScrollMode 只交出中心页这 1 个图片对象（侧槽 / 预取图不进列表）→ 自动播放等图片
   *       加载成功、再等该对象报「播放完毕」（过渡期它已就绪但未起播，过渡结束新中心页 resume()
   *       后第一个回绕点才兑现）→ 立即请求下一步
   */
  test('正常 - 横向连页模式自动播放遇动图页 应该在中心槽动图播放完一轮后换页', async ({ page, perfBaseline }) => {
    await openAnimVolumeScroll(page); // 默认条带过渡 200ms

    await page.keyboard.press('a');
    await expect(page.locator('[data-testid="auto-play-panel"]')).toBeVisible({ timeout: 3000 });
    const input = page.locator('[data-testid="auto-play-panel"] input[type="number"]');
    await input.fill('1');
    await page.locator('[data-testid="auto-play-start"]').click();
    await expect(autoPlayMessage(page)).toHaveAttribute('data-status', 'pending', { timeout: 3000 });

    // 启动即翻到第 2 页（中心槽 anim.webp 动图；自动播放等该对象报播放完毕后立即请求下一步）
    await expect(page.locator('[data-testid="pager-label"]')).toHaveText(/2\s*\/\s*3/, { timeout: 5000 });
    const t2 = Date.now();
    // 中心槽动图一轮（200ms）+ 条带过渡（200ms）后立即换页：900ms 内翻到第 3 页（远小于 1s 间隔；
    // 上限按本次运行的性能基线放大）
    await expect(page.locator('[data-testid="pager-label"]')).toHaveText(/3\s*\/\s*3/, { timeout: 900 });
    expect(Date.now() - t2).toBeLessThan(scaleMs(900, perfBaseline));

    await page.keyboard.press('a');
  });

  /**
   * 正常 - scroll 自动播放动图页时侧槽晚加载（过渡期后）仍等完整一轮换页（不连跳回归）
   * 场景：zzz_anim_multi 卷（共享动图组物化，6 页；页 2 = 慢动图 2 帧×500ms = 一轮 1000ms）
   *       scroll 模式自动播放：
   *       启动即翻到第 2 页（动图中心槽，条带过渡 200ms 后开始播放）；窗口移动产生
   *       新挂载侧槽（页 6），经瞬态路由延迟 600ms 加载——晚于过渡期（200ms）且
   *       早于动画一轮完成（1000ms）。侧页加载完成只更新尺寸缓存，不触发播放指令
   * 预期：换页由「等中心动图报播放完毕」唯一驱动——中心动图完整播放一轮（帧0 短显 +
   *       帧1 500ms ≈ 550ms）+ 过渡期（200ms）≈ 750ms 后换页；侧槽 onLoad（600ms）
   *       触发提前换页的行为被下界排除
   * 覆盖：SmartImage 以对象暴露图形种类 / 加载状态并提供「等一轮播完」→
   *       ScrollMode 只交出中心页对象，播放指令与侧页加载互不影响；用户间隔填 5s
   *       （远大于一轮）排除按间隔换页干扰
   */
  test('正常 - scroll 自动播放动图页时侧槽晚加载仍等完整一轮换页（不连跳回归）', async ({ page, perfBaseline }) => {
    await openAnimMultiVolumeScroll(page, perfBaseline);

    // 新挂载侧槽（页 6，URL /pages/5）延迟 600ms：晚于过渡期 200ms、早于动画一轮 1000ms
    const restoreRoute = await routeTransientFailure(page, '**/pages/5*', { delayMs: 600 });

    await page.keyboard.press('a');
    await expect(page.locator('[data-testid="auto-play-panel"]')).toBeVisible({ timeout: 3000 });
    const input = page.locator('[data-testid="auto-play-panel"] input[type="number"]');
    await input.fill('5');
    await page.locator('[data-testid="auto-play-start"]').click();
    await expect(autoPlayMessage(page)).toHaveAttribute('data-status', 'pending', { timeout: 3000 });

    // 启动即翻到第 2 页（慢动图中心槽；自动播放等该对象报播放完毕后立即请求下一步）
    await expect(page.locator('[data-testid="pager-label"]')).toHaveText(/2\s*\/\s*6/, { timeout: 5000 });
    const t0 = Date.now();
    // 等完整一轮（≈550ms 播放）+ 过渡期（200ms）≈ 750ms 后才换页；
    // 侧槽 onLoad（600ms）触发的提前换页被 700ms 下界排除
    await expect(page.locator('[data-testid="pager-label"]')).toHaveText(/3\s*\/\s*6/, { timeout: 5000 });
    const stayed = Date.now() - t0;
    expect(
      stayed,
      `侧槽晚加载仍应等完整一轮才换页（≥700ms = 完整一轮+过渡期；侧槽 onLoad 提前换页 ≈600ms），实际停留 ${stayed}ms`,
    ).toBeGreaterThanOrEqual(700);

    await page.keyboard.press('a');
    await restoreRoute();
  });
});

