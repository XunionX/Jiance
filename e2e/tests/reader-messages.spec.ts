/**
 * Copyright 2026 Arayuz
 * SPDX-License-Identifier: AGPL-3.0-only
 */

/**
 * 阅读器消息窗口 e2e
 *
 * 覆盖功能域：阅读器消息窗口的呈现（消息条出现与状态列取值）与路径自证——
 * 翻译进行中 / 就绪完成的转态、停止后被删除、无消息时窗口不存在、失败态呈现、
 * 一次性提示的无状态呈现
 *
 * 关键点：
 * - 窗口本体 data-testid="reader-messages"；无消息时不在 DOM 中（窗口自动隐藏）
 * - 状态暴露：单条条目 data-testid="reader-message" 的 data-status 为状态代码值
 *   （`pending` / `done` / `failed`）；状态列 data-testid="reader-message-status" 呈现对应中文文案；
 *   一次性提示没有状态——条目不出现 data-status、不渲染状态列
 * - 消息标识由服务内部生成、不承载业务语义，故一律按文案 / 条数 / 状态定位，不按标识定位
 * - 消息由翻译编排产生：容器内无模型，UI 用例经网络拦截模拟后端响应
 * - 共享卷只读打开 + 网络拦截；需要长卷的用例自造私有根（用完删根）
 */
import {
  test,
  expect,
  ensureSharedRoots,
  resolveSharedVolume,
  openVolumeInReader,
  createPrivateRoot,
  cleanupPrivateRoot,
  routeTransientFailure,
  type Page,
} from '../fixtures';

test.beforeAll(async ({ request }) => {
  await ensureSharedRoots(request);
});

const REGION_POLYGON = [
  [10, 10],
  [120, 10],
  [120, 40],
  [10, 40],
];

/** 识别接口桩响应：单个单元（含覆盖多边形、方向与整句原文）。 */
function recognitionBody(text: string): string {
  return JSON.stringify({
    units: [{ polygons: [REGION_POLYGON], direction: 'horizontal', text }],
    language: 'ja',
  });
}

test.describe('阅读器消息窗口', () => {
  test('正常 - 阅读器消息窗口在翻译进行中应该显示该条为进行中', async ({ page, request }) => {
    // 识别响应由用例放行：先挂起以观察「进行中」，再放行收束用例（不留悬空路由）
    let releaseRecognition: (() => void) | null = null;
    const gate = new Promise<void>((resolve) => {
      releaseRecognition = resolve;
    });
    await page.route('**/api/recognition', async (route) => {
      await gate;
      await route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: recognitionBody('原文A'),
      });
    });
    await page.route('**/api/translation', (route) =>
      route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(['译文A']) }),
    );

    const vol = await resolveSharedVolume(request, 'test_comic_1');
    await openVolumeInReader(page, vol.row.id, vol.row.display_title);
    await page.locator('[data-testid="translate-toggle"]').click();

    // 消息条出现且状态为「进行中」（代码值 pending；状态列呈现对应文案）
    await expect(page.locator('[data-testid="reader-messages"]')).toBeVisible({ timeout: 5000 });
    await expect(page.locator('[data-testid="reader-message"]')).toHaveCount(1);
    await expect(page.locator('[data-testid="reader-message"]')).toHaveAttribute(
      'data-status',
      'pending',
    );
    await expect(page.locator('[data-testid="reader-message-status"]')).toHaveText('进行中', {
      timeout: 5000,
    });
    await expect(page.locator('[data-testid="reader-message-text"]')).toHaveText('自动翻译');

    // 放行识别：该条转「完成」（用例收束，路由不再挂起）
    releaseRecognition?.();
    await expect(page.locator('[data-testid="reader-message"]')).toHaveAttribute(
      'data-status',
      'done',
      { timeout: 5000 },
    );
  });

  test('正常 - 阅读器消息窗口在翻译完成后应该转完成并在 5 秒后消失', async ({ page, request }) => {
    await page.route('**/api/recognition', (route) =>
      route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: recognitionBody('原文A'),
      }),
    );
    await page.route('**/api/translation', (route) =>
      route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(['译文A']) }),
    );

    const vol = await resolveSharedVolume(request, 'test_comic_1');
    await openVolumeInReader(page, vol.row.id, vol.row.display_title);
    await page.locator('[data-testid="translate-toggle"]').click();

    await expect(page.locator('[data-testid="reader-message"]')).toHaveAttribute(
      'data-status',
      'done',
      { timeout: 5000 },
    );
    // 译文就绪后仍显示
    await expect(page.locator('[data-testid="translation-box"]')).toHaveText('译文A', {
      timeout: 5000,
    });

    // 停止后驻留 5 秒被删除：消息条消失、窗口随之隐藏
    await expect(page.locator('[data-testid="reader-message"]')).toHaveCount(0, { timeout: 10000 });
    await expect(page.locator('[data-testid="reader-messages"]')).toHaveCount(0);
  });

  test('异常 - 阅读器消息窗口在识别失败时应该显示该条为失败', async ({ page, request }) => {
    await page.route('**/api/recognition', (route) =>
      route.fulfill({
        status: 503,
        contentType: 'application/json',
        body: JSON.stringify({ error: '识别引擎未就绪' }),
      }),
    );

    const vol = await resolveSharedVolume(request, 'test_comic_1');
    await openVolumeInReader(page, vol.row.id, vol.row.display_title);
    await page.locator('[data-testid="translate-toggle"]').click();

    await expect(page.locator('[data-testid="reader-message"]')).toHaveCount(1, { timeout: 5000 });
    await expect(page.locator('[data-testid="reader-message"]')).toHaveAttribute(
      'data-status',
      'failed',
      { timeout: 5000 },
    );
    await expect(page.locator('[data-testid="reader-message-status"]')).toHaveText('失败', {
      timeout: 5000,
    });
  });

  test('正常 - 阅读器消息窗口在无消息时应该不存在', async ({ page, request }) => {
    const vol = await resolveSharedVolume(request, 'test_comic_1');
    await openVolumeInReader(page, vol.row.id, vol.row.display_title);

    // 阅读器已就绪（状态栏在），未产生任何消息
    await expect(page.locator('[data-testid="status-bar"]')).toBeVisible({ timeout: 5000 });
    await expect(page.locator('[data-testid="reader-messages"]')).toHaveCount(0);
  });
});

test.describe('一次性提示', () => {
  test.beforeAll(async ({ request }) => {
    await ensureSharedRoots(request);
  });

  /** 按文案定位消息条（消息标识由服务内部生成、不作定位依据）。 */
  function noticeEntry(page: Page, text: string) {
    return page.locator('[data-testid="reader-message"]').filter({ hasText: text });
  }

  /**
   * 正常 - 一次性提示应该只呈现文本且不带状态列
   * 场景：打开共享卷停在首页，按上一页（首页边界）→ 阅读器消息窗口产生一次性提示「已到首页」
   * 预期：该条只呈现内容列——不出现 data-status 属性、不渲染状态列、无详情按钮；
   *       驻留结束后该条被移除（不留无状态残留条目）
   * 覆盖：无过程与结果的提示以「申请 → 以文本结束」入队为无状态条目
   */
  test('正常 - 一次性提示应该只呈现文本且不带状态列', async ({ page, request }) => {
    const vol = await resolveSharedVolume(request, 'test_comic_1');
    await openVolumeInReader(page, vol.row.id, vol.row.display_title);

    await page.keyboard.press('ArrowLeft');

    const entry = noticeEntry(page, '已到首页');
    await expect(entry.locator('[data-testid="reader-message-text"]')).toHaveText('已到首页', {
      timeout: 3000,
    });

    // 无进度状态：条目不带 data-status，行内无状态列、无详情按钮（只呈现内容）
    expect(await entry.getAttribute('data-status')).toBeNull();
    await expect(entry.getByTestId('reader-message-status')).toHaveCount(0);
    await expect(entry.getByTestId('reader-message-detail-btn')).toHaveCount(0);

    // 驻留结束即移除
    await expect(entry).toHaveCount(0, { timeout: 9000 });
  });

  /**
   * 异常 - 一次性提示与进行中的任务消息并存时应该各自呈现正确
   * 场景：翻译识别响应挂起使「自动翻译」条目停在「进行中」，此时在首页按上一页产生边界一次性提示
   * 预期：两条并存——一次性提示无数据状态（不渲染状态列），自动翻译条仍为进行中并呈现状态列；
   *       无状态条目不会让任务条目失去状态
   * 覆盖：同一列表里无状态条目与任务条目各自按自身状态呈现
   */
  test('异常 - 一次性提示与进行中的任务消息并存时应该各自呈现正确', async ({ page, request }) => {
    // 识别响应由用例放行：先挂起以维持「进行中」，再放行收束用例（不留悬空路由）
    let releaseRecognition: (() => void) | null = null;
    const gate = new Promise<void>((resolve) => {
      releaseRecognition = resolve;
    });
    await page.route('**/api/recognition', async (route) => {
      await gate;
      await route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: recognitionBody('原文A'),
      });
    });
    await page.route('**/api/translation', (route) =>
      route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(['译文A']) }),
    );

    const vol = await resolveSharedVolume(request, 'test_comic_1');
    await openVolumeInReader(page, vol.row.id, vol.row.display_title);
    await page.locator('[data-testid="translate-toggle"]').click();

    const taskEntry = noticeEntry(page, '自动翻译');
    await expect(taskEntry).toHaveAttribute('data-status', 'pending', { timeout: 5000 });

    // 首页按上一页 → 边界一次性提示，与进行中的翻译条目并存
    await page.keyboard.press('ArrowLeft');
    const notice = noticeEntry(page, '已到首页');
    await expect(notice.locator('[data-testid="reader-message-text"]')).toHaveText('已到首页', {
      timeout: 3000,
    });

    await expect(page.locator('[data-testid="reader-message"]')).toHaveCount(2);
    expect(await notice.getAttribute('data-status')).toBeNull();
    await expect(notice.getByTestId('reader-message-status')).toHaveCount(0);
    await expect(taskEntry.getByTestId('reader-message-status')).toHaveText('进行中');

    // 放行识别：任务条目按其自身收尾，一次性提示不受影响
    releaseRecognition?.();
  });
});

test.describe('行填充布局计算消息', () => {
  test.beforeAll(async ({ request }) => {
    await ensureSharedRoots(request);
  });

  /**
   * 正常 - 行填充布局计算在不同 base 页与方向下应该各自成条
   * 场景：私有长卷 + 窄视口（每行 1 页）+ 批量取页统一延迟，使「进行中」可观察；
   *       进入行填充（base 0 / 向后）→ 跳页到中段（base 29 / 向后）→ 向前翻页（base 29 / 向前）
   * 预期：不同 base 页与不同方向各自成条且可同时存在，文案能区分页与方向；
   *       每条由「进行中」转「完成」，先前的条目不因新计算而消失
   * 覆盖：布局计算消息按「卷 + base 页 + 方向」各持一个消息对象
   */
  test('正常 - 行填充布局计算在不同 base 页与方向下应该各自成条', async ({ page, request }) => {
    // 长卷（用完删根）：只有跨出已取页块才能保证每次布局都发起批量取页、被延迟观察
    const priv = await createPrivateRoot(request, 'priv-reader-messages__rowfill-base');
    try {
      priv.addFolderVolume('rowfill-base', { pages: 60 });
      await priv.sync();
      const vol = await priv.resolveVolume('rowfill-base');
      // 批量取页统一延迟 800ms：让「进行中」可被稳定观察（瞬态延迟注入，不改数据语义）
      const restore = await routeTransientFailure(page, '**/api/volumes/*/pages*', { delayMs: 800 });

      // 窄视口：每行 1 页（一屏 3 页），base 页可继续推进
      await page.setViewportSize({ width: 220, height: 800 });
      await openVolumeInReader(page, vol.id, 'rowfill-base');
      await expect(page.locator('[data-testid="reader-messages"]')).toHaveCount(0);

      // 消息条按文案定位（消息标识由服务内部生成、不作定位依据）
      const entry = (messageText: string) =>
        page.locator('[data-testid="reader-message"]').filter({ hasText: messageText });
      const firstForward = entry('计算布局 第 1 页（向后）');
      const jumpForward = entry('计算布局 第 30 页（向后）');
      const jumpBackward = entry('计算布局 第 30 页（向前）');

      // 进入行填充：base 0 / 向后
      await page.locator('select').first().selectOption('row_fill');
      await expect(firstForward).toHaveAttribute('data-status', 'pending', { timeout: 5000 });
      await expect(firstForward.locator('[data-testid="reader-message-text"]')).toHaveText(
        '计算布局 第 1 页（向后）',
      );
      await expect(firstForward).toHaveAttribute('data-status', 'done', { timeout: 10000 });
      // 等本屏范围按行填充落地（换屏在写进度）再发起跳页：忙时到达的触发会被丢弃
      const pagerLabel = page.locator('[data-testid="pager-label"]');
      await expect(pagerLabel).toHaveText(/^\d+\s*-\s*\d+\s*\/\s*\d+$/, { timeout: 10000 });
      const firstScreenLabel = (await pagerLabel.innerText()).trim();

      // 另一 base 页：跳页到中段 → base 29 / 向后（进行中），与 base 0 那条并存
      await pagerLabel.click();
      const pagerInput = page.locator('[data-testid="pager-input"]');
      await pagerInput.fill('30');
      await pagerInput.press('Enter');
      await expect(jumpForward).toHaveAttribute('data-status', 'pending', { timeout: 5000 });
      await expect(jumpForward.locator('[data-testid="reader-message-text"]')).toHaveText(
        '计算布局 第 30 页（向后）',
      );
      await expect(firstForward).toHaveCount(1);
      await expect(jumpForward).toHaveCount(1);
      await expect(jumpForward).toHaveAttribute('data-status', 'done', { timeout: 10000 });
      // 同理：等这一次换屏的页范围落地，避免下一次按键在换屏在途时被丢弃
      await expect
        .poll(async () => (await pagerLabel.innerText()).trim(), { timeout: 10000 })
        .not.toBe(firstScreenLabel);

      // 同 base 页、另一方向：向前翻页 → base 29 / 向前（进行中），与 base 29 / 向后 并存
      await page.keyboard.press('ArrowLeft');
      await expect(jumpBackward).toHaveAttribute('data-status', 'pending', { timeout: 5000 });
      await expect(jumpBackward.locator('[data-testid="reader-message-text"]')).toHaveText(
        '计算布局 第 30 页（向前）',
      );
      await expect(jumpForward).toHaveCount(1);
      await expect(jumpBackward).toHaveCount(1);

      await restore();
    } finally {
      await cleanupPrivateRoot(request, priv);
    }
  });

  /**
   * 异常 - 行填充布局计算失败时该条应该呈现失败
   * 场景：路由拦截批量取页返回 500 后进入行填充模式
   * 预期：该条 data-status="failed"（不是 done），状态列为「失败」
   * 覆盖：批量取页请求异常（行填充建屏取页失败）→ 该条转失败态（不显示成完成）
   */
  test('异常 - 行填充布局计算失败时该条应该呈现失败', async ({ page, request }) => {
    const vol = await resolveSharedVolume(request, 'test_comic_2');
    const restore = await routeTransientFailure(page, '**/api/volumes/*/pages*', {
      status: 500,
      body: 'batch failed',
    });

    await openVolumeInReader(page, vol.row.id, vol.row.display_title);
    await page.locator('select').first().selectOption('row_fill');

    const entry = page
      .locator('[data-testid="reader-message"]')
      .filter({ hasText: '计算布局 第 1 页（向后）' });
    await expect(entry).toHaveAttribute('data-status', 'failed', { timeout: 10000 });
    await expect(entry.locator('[data-testid="reader-message-status"]')).toHaveText('失败');
    await expect(entry).not.toHaveAttribute('data-status', 'done');

    await restore();
  });

  /**
   * 正常 - 行填充布局计算中切换显示模式应该整个切换被丢弃且计算完成后可正常切换
   * 场景：批量取页延迟 2000ms 制造「计算中」，随即切到单页模式；该条随布局完成转「完成」后
   *       再切一次单页模式
   * 预期：计算中的那次切换整个被丢弃——模式值仍是 row_fill、页面仍是行填充的按行页面（不跳转、
   *       不产生消息）；该条随布局完成转「完成」，驻留结束后窗口整体隐藏（无永久进行中残留）；
   *       计算完成后再切单页模式照常生效
   * 覆盖：换屏在途时到达的切显示模式被丢弃（不排队、不补做、不写模式值、不跳转、不产生消息）
   *       + 消息不自留进行中
   */
  test('正常 - 行填充布局计算中切换显示模式应该整个切换被丢弃且计算完成后可正常切换', async ({ page, request }) => {
    const vol = await resolveSharedVolume(request, 'test_comic_2');
    const restore = await routeTransientFailure(page, '**/api/volumes/*/pages*', { delayMs: 2000 });

    await openVolumeInReader(page, vol.row.id, vol.row.display_title);
    await page.locator('select').first().selectOption('row_fill');

    const entry = page
      .locator('[data-testid="reader-message"]')
      .filter({ hasText: '计算布局 第 1 页（向后）' });
    await expect(entry).toHaveAttribute('data-status', 'pending', { timeout: 5000 });

    // 计算中切到其它显示模式：本次切换整个被丢弃，该条仍随布局完成转停止态
    await page.locator('select').first().selectOption('single');
    await expect(entry).toHaveAttribute('data-status', 'done', { timeout: 10000 });

    await restore();

    // 切换被丢弃：模式值仍是行填充，页面仍是行填充的按行页面（没有进入单页模式、没有跳转）
    await expect(page.locator('select').first()).toHaveValue('row_fill', { timeout: 10000 });
    await expect(page.locator('[data-testid="row-fill-page"]').first()).toBeVisible({ timeout: 5000 });

    // 无永久进行中残留：该条驻留结束后窗口整体隐藏
    await expect(page.locator('[data-testid="reader-messages"]')).toHaveCount(0, { timeout: 12000 });

    // 计算完成后切换照常生效：单页模式接管本屏
    await page.locator('select').first().selectOption('single');
    await expect(page.locator('select').first()).toHaveValue('single', { timeout: 10000 });
    await expect(page.locator('[data-testid="row-fill-page"]')).toHaveCount(0, { timeout: 10000 });
    await expect(page.locator('[data-testid="smart-image"]')).toHaveCount(1, { timeout: 10000 });
  });
});

test.describe('消息详情弹窗', () => {
  test.beforeAll(async ({ request }) => {
    await ensureSharedRoots(request);
  });

  /** 首个布局计算消息条（按文案定位：消息标识由服务内部生成、不承载业务语义）。 */
  function layoutEntry(page: Page) {
    return page
      .locator('[data-testid="reader-message"]')
      .filter({ hasText: '计算布局 第 1 页（向后）' });
  }

  /**
   * 正常 - 消息详情按钮仅在带详情的条目上出现
   * 场景：批量取页「延迟后失败」——先出现「进行中」（无详情）阶段，再转「失败」（携带详情）阶段
   * 预期：进行中阶段不渲染详情按钮；失败阶段渲染详情按钮（按钮在行内、以行本体定位）
   * 覆盖：详情按钮出现条件（detail !== null）
   */
  test('正常 - 消息详情按钮仅在带详情的条目上出现', async ({ page, request }) => {
    const vol = await resolveSharedVolume(request, 'test_comic_2');
    const restore = await routeTransientFailure(page, '**/api/volumes/*/pages*', {
      delayMs: 2500,
      status: 500,
      body: 'batch failed',
    });

    await openVolumeInReader(page, vol.row.id, vol.row.display_title);
    await page.locator('select').first().selectOption('row_fill');

    const entry = layoutEntry(page);
    const detailBtn = entry.getByTestId('reader-message-detail-btn');

    // 进行中（detail 为 null）：不渲染详情按钮
    await expect(entry).toHaveAttribute('data-status', 'pending', { timeout: 5000 });
    await expect(detailBtn).toHaveCount(0);

    // 失败（携带详情）：渲染详情按钮（行内子元素）
    await expect(entry).toHaveAttribute('data-status', 'failed', { timeout: 10000 });
    await expect(detailBtn).toHaveCount(1);

    await restore();
  });

  /**
   * 正常 - 打开消息详情弹窗并三路关闭
   * 场景：进入行填充（批量取页返回 500）产生带详情的失败条目，点击详情按钮打开弹窗；
   *       依次经「点击弹窗之外的区域」「Esc」「面板内关闭按钮」关闭
   * 预期：弹窗内容为详情内容；三路关闭均使弹窗消失，且关闭后阅读器仍在（Esc 不触发返回画廊）
   * 覆盖：详情按钮打开弹窗 + 三路关闭
   */
  test('正常 - 打开消息详情弹窗并三路关闭', async ({ page, request }) => {
    const vol = await resolveSharedVolume(request, 'test_comic_2');
    const restore = await routeTransientFailure(page, '**/api/volumes/*/pages*', {
      status: 500,
      body: 'batch failed',
    });

    await openVolumeInReader(page, vol.row.id, vol.row.display_title);
    await page.locator('select').first().selectOption('row_fill');

    const entry = layoutEntry(page);
    const detailBtn = entry.getByTestId('reader-message-detail-btn');
    const dialogTitle = page.getByRole('heading', { name: '消息详情' });
    const dialogCloseBtn = dialogTitle.locator('..').getByRole('button');
    const statusBar = page.locator('[data-testid="status-bar"]');

    await expect(entry).toHaveAttribute('data-status', 'failed', { timeout: 10000 });
    await expect(detailBtn).toHaveCount(1);

    // 打开：内容为详情内容
    await detailBtn.click();
    await expect(dialogTitle).toBeVisible({ timeout: 3000 });
    await expect(page.locator('[data-testid="reader-message-detail"]')).toHaveText('布局计算失败');

    // 关闭方式一：点击弹窗之外的区域（遮罩）——取右半区、远离左缘（左缘会触发卷导航浮窗）
    const vp = page.viewportSize()!;
    await page.mouse.click(vp.width - 150, vp.height / 2);
    await expect(dialogTitle).toHaveCount(0, { timeout: 3000 });
    await expect(statusBar).toBeVisible();

    // 关闭方式二：Esc（阅读器仍在，不触发返回画廊）
    await detailBtn.click();
    await expect(dialogTitle).toBeVisible({ timeout: 3000 });
    await page.keyboard.press('Escape');
    await expect(dialogTitle).toHaveCount(0, { timeout: 3000 });
    await expect(statusBar).toBeVisible();

    // 关闭方式三：面板内关闭按钮
    await detailBtn.click();
    await expect(dialogTitle).toBeVisible({ timeout: 3000 });
    await dialogCloseBtn.click();
    await expect(dialogTitle).toHaveCount(0, { timeout: 3000 });
    await expect(statusBar).toBeVisible();

    await restore();
  });

  /**
   * 正常 - 打开详情弹窗期间消息计时暂停、关闭后继续
   * 场景：失败条目打开详情弹窗并保持超过驻留时长（> 5s）；随后关闭弹窗
   * 预期：打开期间该条仍在（计时冻结）；关闭后按剩余时间继续并最终消失
   * 覆盖：弹窗打开 → pauseTimers；关闭 → resumeTimers
   */
  test('正常 - 打开详情弹窗期间消息计时暂停、关闭后继续', async ({ page, request }) => {
    const vol = await resolveSharedVolume(request, 'test_comic_2');
    const restore = await routeTransientFailure(page, '**/api/volumes/*/pages*', {
      status: 500,
      body: 'batch failed',
    });

    await openVolumeInReader(page, vol.row.id, vol.row.display_title);
    await page.locator('select').first().selectOption('row_fill');

    const entry = layoutEntry(page);
    const detailBtn = entry.getByTestId('reader-message-detail-btn');
    const dialogTitle = page.getByRole('heading', { name: '消息详情' });

    await expect(entry).toHaveAttribute('data-status', 'failed', { timeout: 10000 });
    await detailBtn.click();
    await expect(dialogTitle).toBeVisible({ timeout: 3000 });

    // 打开期间保持超过驻留时长（> 5s）：该条仍在（计时冻结）
    await page.waitForTimeout(7000);
    await expect(entry).toHaveCount(1);
    await expect(dialogTitle).toBeVisible();

    // 关闭后按剩余时间继续并最终消失
    await page.keyboard.press('Escape');
    await expect(dialogTitle).toHaveCount(0, { timeout: 3000 });
    await expect(entry).toHaveCount(0, { timeout: 9000 });

    await restore();
  });

  /**
   * 异常 - 弹窗打开期间同一页再次计算布局应该另起一条且不覆盖已查看的条目
   * 场景：失败条目打开详情弹窗后，视口尺寸变化使阅读器以本屏首端重新请求布局
   *       （同一页、同一方向）
   * 预期：新请求是另一次任务 → 另起一条（先「进行中」后「失败」并携带详情），已查看的那条
   *       不被改写、详情仍在，弹窗保持打开
   * 覆盖：消息按任务成条（同一实体不合并）+ 正在查看的条目不因新任务被改写
   */
  test('异常 - 弹窗打开期间同一页再次计算布局应该另起一条且不覆盖已查看的条目', async ({ page, request }) => {
    const vol = await resolveSharedVolume(request, 'test_comic_2');
    // 延迟后失败：新一任务先以「进行中」出现，再转「失败」并携带详情
    const restore = await routeTransientFailure(page, '**/api/volumes/*/pages*', {
      delayMs: 300,
      status: 500,
      body: 'batch failed',
    });

    await openVolumeInReader(page, vol.row.id, vol.row.display_title);
    await page.locator('select').first().selectOption('row_fill');

    const layoutEntries = page
      .locator('[data-testid="reader-message"]')
      .filter({ hasText: '计算布局 第 1 页（向后）' });
    const dialogTitle = page.getByRole('heading', { name: '消息详情' });

    await expect(layoutEntries).toHaveCount(1, { timeout: 10000 });
    await expect(layoutEntries.first()).toHaveAttribute('data-status', 'failed');
    await layoutEntries.first().getByTestId('reader-message-detail-btn').click();
    await expect(dialogTitle).toBeVisible({ timeout: 3000 });

    // 视口变化 → 阅读器以本屏首端重新请求布局：同一页、同一方向是另一次任务 → 另起一条
    await page.setViewportSize({ width: 1100, height: 720 });
    await expect(layoutEntries).toHaveCount(2, { timeout: 5000 });

    // 已查看的那条不被改写：详情仍在、弹窗保持打开
    await expect(dialogTitle).toBeVisible();
    await expect(page.locator('[data-testid="reader-message-detail"]')).toHaveText('布局计算失败');

    // 关闭弹窗后计时恢复：各条随驻留结束消失（无残留）
    await page.keyboard.press('Escape');
    await expect(dialogTitle).toHaveCount(0, { timeout: 3000 });
    await expect(layoutEntries).toHaveCount(0, { timeout: 12000 });
    await expect(page.locator('[data-testid="status-bar"]')).toBeVisible();

    await restore();
  });
});

