/**
 * Copyright 2026 Arayuz
 * SPDX-License-Identifier: AGPL-3.0-only
 */

/**
 * 任务进度查看器 e2e
 *
 * 覆盖功能域：侧栏任务入口、任务浮窗悬停显隐、浮窗位置与形态、轮询开关、任务展示与排序、无持久化
 *
 * 关键点：
 * - 鼠标悬停侧栏任务按钮立即在按钮左侧显示方形浮窗（data-testid="task-viewer"），
 *   鼠标移入浮窗保持显示，鼠标移出按钮与浮窗约 300ms 后浮窗消失；浮窗隐藏时不渲染任何节点，页面 aside 唯一
 * - 无关闭按钮；不写入本地存储；按 Escape 不关闭浮窗
 * - 浮窗右边缘贴侧栏左边缘、宽高相近且纵向与任务按钮对齐；隐藏后不渲染任何节点
 * - 列表页每个任务为单行卡片：左侧百分比文本、分隔线、任务显示名字（过长省略）与右端「详细信息」箭头按钮；
 *   卡片不呈现任务标识、标签键值与失败原因，条目内不出现状态文字；进度以卡片底色填充表达，
 *   填充宽度对应进度，填充色与百分比文本色同为任务状态色
 * - 点击「详细信息」整框切换为详细页：顶部一行仅「返回」按钮（非标题），内容依次为失败原因、标签表格与详情文本；
 *   无标签呈现「无标签」、无详情呈现「无详情」；点击「返回」回到列表页
 * - 浮窗隐藏后重新悬停回到列表页；详细页随轮询实时刷新；轮询列表不含当前详细任务时回到列表页
 * - 排序进行中优先、组内按任务标识降序；查询请求体为 `{}`
 * - 空任务列表显示「暂无任务」；尚未取得首批数据时显示加载占位
 * - 浮窗消失后停止发出任务查询请求，重新悬停恢复
 * - 任务查询返回 500 时浮窗不崩溃、保留上次数据或加载占位、无页面错误
 * - 同一时刻只显示一个悬停面板：任务浮窗显示期间键盘打开扫描菜单，任务浮窗立即消失
 * - 用例只读：任务列表响应经 page.route 拦截并在用例内恢复，不改动全局任务数据
 */
import {
  test,
  expect,
  collectPageErrors,
  routeTransientFailure,
} from '../fixtures';

const TASK_QUERY_URL = '**/api/tasks/query';

const VIEWER = 'task-viewer';
const ITEM = 'task-viewer-item';

const FIXED_TASKS = [
  {
    task_id: 'task-0001',
    task_type: 'compression_cache_move',
    display_name: '迁移压缩缓存',
    status: 'succeeded',
    progress: 1,
    failure_reason: null,
    retry_ineffective: false,
    tags: {},
    details: null,
  },
  {
    task_id: 'task-0002',
    task_type: 'unknown_kind',
    display_name: 'unknown_kind',
    status: 'failed',
    progress: 1,
    failure_reason: '压缩包损坏',
    retry_ineffective: true,
    tags: { volume_id: '7' },
    details: { code: 'corrupt' },
  },
  {
    task_id: 'task-0003',
    task_type: 'decompression',
    display_name: '解压',
    status: 'running',
    progress: 0.455,
    failure_reason: null,
    retry_ineffective: false,
    tags: { volume_id: '42' },
    details: null,
  },
  {
    task_id: 'task-0004',
    task_type: 'decompression',
    display_name: '解压',
    status: 'created',
    progress: 0,
    failure_reason: null,
    retry_ineffective: false,
    tags: {},
    details: null,
  },
  {
    task_id: 'task-0005',
    task_type: 'decompression',
    display_name: '解压',
    status: 'pending',
    progress: 0.2,
    failure_reason: null,
    retry_ineffective: false,
    tags: {},
    details: null,
  },
  {
    task_id: 'task-0006',
    task_type: 'decompression',
    display_name: '解压',
    status: 'running',
    progress: 0.1,
    failure_reason: null,
    retry_ineffective: false,
    tags: {},
    details: null,
  },
];

/** 拦截任务列表查询并返回固定响应。 */
async function stubTasks(
  page: import('@playwright/test').Page,
  body: unknown,
): Promise<{
  handler: (route: import('@playwright/test').Route) => Promise<void>;
  bodies: string[];
}> {
  const bodies: string[] = [];
  const handler = async (route: import('@playwright/test').Route) => {
    bodies.push(route.request().postData() ?? '');
    await route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify(body),
    });
  };
  await page.route(TASK_QUERY_URL, handler);
  return { handler, bodies };
}

/** 悬停任务入口按钮并等待浮窗显示。 */
async function openViewer(page: import('@playwright/test').Page): Promise<void> {
  await page.locator('button[title="任务"]').hover();
  await expect(page.getByTestId(VIEWER)).toBeVisible();
}

/** 将鼠标分步移出按钮与浮窗并等待浮窗消失。 */
async function dismissViewer(page: import('@playwright/test').Page): Promise<void> {
  await page.mouse.move(600, 650, { steps: 5 });
  await page.mouse.move(1200, 650, { steps: 5 });
  await expect(page.getByTestId(VIEWER)).toHaveCount(0);
}

/** 读取条目进度填充的百分比宽度与已计算背景色。 */
async function progressFillOf(
  item: import('@playwright/test').Locator,
): Promise<{ width: string; color: string }> {
  return item.evaluate((el) => {
    const fill = Array.from(el.querySelectorAll<HTMLElement>('*')).find(
      (node) => node.style.width !== '',
    );
    if (!fill) throw new Error('未找到进度填充元素');
    return { width: fill.style.width, color: getComputedStyle(fill).backgroundColor };
  });
}

test.describe('任务进度查看器', () => {
  /**
   * 正常 - 悬停侧栏任务按钮应该显示浮窗，移入浮窗保持，移出按钮与浮窗后消失
   * 覆盖：docs/任务系统.md 的打开方式与入口
   */
  test('正常 - 悬停侧栏任务按钮应该显示浮窗，移入浮窗保持，移出后消失', async ({ page }) => {
    const { handler } = await stubTasks(page, []);
    try {
      await page.goto('/');
      await page.waitForLoadState('networkidle');

      // 浮窗隐藏时不渲染任何节点，页面 aside 唯一（侧栏）
      await expect(page.getByTestId(VIEWER)).toHaveCount(0);
      await expect(page.locator('aside')).toHaveCount(1);

      // 悬停入口按钮显示浮窗，浮窗内无标题栏
      await openViewer(page);
      await expect(page.getByTestId(VIEWER)).toBeVisible();
      await expect(page.getByTestId(VIEWER).getByText('任务', { exact: true })).toHaveCount(0);
      await expect(page.locator('aside')).toHaveCount(1);

      // 鼠标移入浮窗保持显示（超过隐藏延迟仍可见）
      await page.getByTestId(VIEWER).hover();
      await page.waitForTimeout(600);
      await expect(page.getByTestId(VIEWER)).toBeVisible();

      // 鼠标移出按钮与浮窗后浮窗消失，不渲染节点
      await dismissViewer(page);
      await expect(page.locator('aside')).toHaveCount(1);
    } finally {
      await page.unroute(TASK_QUERY_URL, handler);
    }
  });

  /**
   * 正常 - 悬停显示的浮窗应该没有关闭按钮、不写本地存储且按 Escape 不关闭
   * 覆盖：docs/任务系统.md 的打开方式与入口（除悬停外不设关闭按钮与其他关闭交互）
   */
  test('正常 - 悬停浮窗应该无关闭按钮、无本地存储且按 Escape 不关闭', async ({ page }) => {
    const { handler } = await stubTasks(page, []);
    try {
      await page.goto('/');
      await page.waitForLoadState('networkidle');
      await openViewer(page);

      // 无关闭按钮
      await expect(page.locator('button[title="关闭任务查看器"]')).toHaveCount(0);

      // 不写入本地存储
      expect(await page.evaluate(() => localStorage.getItem('jiance-task-viewer'))).toBeNull();

      // 按 Escape 不关闭浮窗（鼠标仍在入口按钮与浮窗上）
      await page.keyboard.press('Escape');
      await page.waitForTimeout(500);
      await expect(page.getByTestId(VIEWER)).toBeVisible();
    } finally {
      await page.unroute(TASK_QUERY_URL, handler);
    }
  });

  /**
   * 正常 - 悬停显示的浮窗应该右边缘贴侧栏左边缘并位于侧栏左侧，移出后不渲染节点且 aside 唯一
   * 覆盖：docs/任务系统.md 的打开方式与入口（按钮左侧弹出方形浮窗）
   */
  test('正常 - 悬停显示的浮窗应该位于侧栏左侧并与任务按钮对齐，移出后不渲染节点', async ({ page }) => {
    await page.setViewportSize({ width: 1280, height: 720 });
    const { handler } = await stubTasks(page, []);
    try {
      await page.goto('/');
      await page.waitForLoadState('networkidle');

      await expect(page.getByTestId(VIEWER)).toHaveCount(0);
      await expect(page.locator('aside')).toHaveCount(1);

      await openViewer(page);
      await expect(page.locator('aside')).toHaveCount(1);

      const geometry = await page.evaluate(() => {
        const aside = document.querySelector('aside')!;
        const taskButton = document.querySelector('button[title="任务"]')!;
        const viewer = document.querySelector('[data-testid="task-viewer"]')!;
        const asideRect = aside.getBoundingClientRect();
        const buttonRect = taskButton.getBoundingClientRect();
        const viewerRect = viewer.getBoundingClientRect();
        const rect = (r: DOMRect) => ({ x: r.x, y: r.y, left: r.left, right: r.right, width: r.width, height: r.height });
        return {
          aside: rect(asideRect),
          button: rect(buttonRect),
          viewer: rect(viewerRect),
          viewerZ: getComputedStyle(viewer).zIndex,
          asideZ: getComputedStyle(aside).zIndex,
        };
      });

      // 浮窗右边缘贴侧栏左边缘，位于侧栏左侧
      expect(Math.abs(geometry.viewer.right - geometry.aside.left)).toBeLessThanOrEqual(1);
      expect(geometry.viewer.left).toBeLessThan(geometry.aside.left);
      // 方形（宽高相近）
      expect(Math.abs(geometry.viewer.width - geometry.viewer.height)).toBeLessThanOrEqual(2);
      // 纵向与侧栏任务按钮对齐
      expect(Math.abs(geometry.viewer.y - geometry.button.y)).toBeLessThanOrEqual(1);
      // 层级不高于侧栏
      expect(Number(geometry.viewerZ)).toBeLessThanOrEqual(Number(geometry.asideZ));

      await dismissViewer(page);
      await expect(page.locator('aside')).toHaveCount(1);
    } finally {
      await page.unroute(TASK_QUERY_URL, handler);
    }
  });

  /**
   * 正常 - 任务条目应该呈现单行进度填充卡片且以颜色区分状态，不出现状态文字
   * 覆盖：docs/任务系统.md 的条目内容与详细页（列表页单行卡片：百分比、分隔线与显示名字、「详细信息」按钮，进度以卡片底色填充表达）
   */
  test('正常 - 任务条目应该呈现单行进度填充卡片且以颜色区分状态，不出现状态文字', async ({ page }) => {
    const { handler } = await stubTasks(page, FIXED_TASKS);
    try {
      await page.goto('/');
      await page.waitForLoadState('networkidle');
      await openViewer(page);

      const items = page.getByTestId(ITEM);
      await expect(items).toHaveCount(6);

      // 条目内不出现状态文字（状态只由进度填充与百分比文本颜色体现），也不出现「卷 N」译文
      const viewerText = await page.getByTestId(VIEWER).innerText();
      expect(viewerText).not.toMatch(/已创建|等待中|进行中|成功|失败/);
      expect(viewerText).not.toMatch(/卷 \d/);

      // 卡片不呈现任务标识、标签键值与失败原因
      expect(viewerText).not.toContain('volume_id');
      expect(viewerText).not.toContain('压缩包损坏');
      expect(viewerText).not.toMatch(/task-\d/);

      // 排序后顺序：0006(running) → 0003(running) → 0005(pending) → 0004(created) → 0002(failed) → 0001(succeeded)
      // 每张卡片为单行：百分比文本、分隔线、显示名字与箭头「详细信息」按钮
      const expectedOrder = [
        ['running', '解压', '10%'],
        ['running', '解压', '46%'],
        ['pending', '解压', '20%'],
        ['created', '解压', '0%'],
        ['failed', 'unknown_kind', '100%'],
        ['succeeded', '迁移压缩缓存', '100%'],
      ] as const;
      for (const [index, [status, displayName, percent]] of expectedOrder.entries()) {
        const item = items.nth(index);
        await expect(item).toHaveAttribute('data-status', status);
        await expect(item).not.toContainText('decompression');
        await expect(item).not.toContainText('compression_cache_move');

        // 百分比文本、显示名字与箭头详细信息按钮
        await expect(item.getByText(percent, { exact: true })).toBeVisible();
        const nameText = item.getByText(displayName, { exact: true });
        await expect(nameText).toBeVisible();
        await expect(nameText).not.toContainText(/task-\d/);
        const detailButton = item.getByRole('button', { name: '详细信息' });
        await expect(detailButton).toHaveCount(1);
        await expect(detailButton).toBeEnabled();
        await expect(detailButton).toHaveAttribute('title', '详细信息');

        // 名字单行省略
        const nameStyle = await nameText.evaluate((el) => {
          const style = getComputedStyle(el);
          return { textOverflow: style.textOverflow, whiteSpace: style.whiteSpace };
        });
        expect(nameStyle).toEqual({ textOverflow: 'ellipsis', whiteSpace: 'nowrap' });

        // 进度填充宽度与百分比一致
        expect((await progressFillOf(item)).width).toBe(percent);
      }

      // 卡片等高
      const heights = await items.evaluateAll((els) =>
        els.map((el) => el.getBoundingClientRect().height),
      );
      expect(new Set(heights).size).toBe(1);

      // 进度填充颜色按状态区分：running / succeeded / failed / created 互不相同，created 与 pending 同色
      const itemOfStatus = (status: string) =>
        page.locator(`[data-testid="${ITEM}"][data-status="${status}"]`).first();
      const fillColorOf = async (status: string) => (await progressFillOf(itemOfStatus(status))).color;
      const percentColorOf = async (status: string) =>
        itemOfStatus(status)
          .getByText(/^\d+%$/)
          .first()
          .evaluate((el) => getComputedStyle(el).color);
      const runningFillColor = await fillColorOf('running');
      const succeededFillColor = await fillColorOf('succeeded');
      const failedFillColor = await fillColorOf('failed');
      const createdFillColor = await fillColorOf('created');
      const pendingFillColor = await fillColorOf('pending');
      expect(
        new Set([runningFillColor, succeededFillColor, failedFillColor, createdFillColor]).size,
      ).toBe(4);
      expect(pendingFillColor).toBe(createdFillColor);

      // 百分比文本颜色亦按状态区分，created 与 pending 同色
      const runningPercentColor = await percentColorOf('running');
      const succeededPercentColor = await percentColorOf('succeeded');
      const failedPercentColor = await percentColorOf('failed');
      const createdPercentColor = await percentColorOf('created');
      const pendingPercentColor = await percentColorOf('pending');
      expect(
        new Set([
          runningPercentColor,
          succeededPercentColor,
          failedPercentColor,
          createdPercentColor,
        ]).size,
      ).toBe(4);
      expect(pendingPercentColor).toBe(createdPercentColor);
    } finally {
      await page.unroute(TASK_QUERY_URL, handler);
    }
  });

  /**
   * 正常 - 任务列表应该按进行中优先且组内任务标识降序排列，查询请求体为 `{}`
   * 覆盖：docs/任务系统.md 的展示范围与排序
   */
  test('正常 - 任务列表应该按进行中优先且组内任务标识降序排列', async ({ page }) => {
    const { handler, bodies } = await stubTasks(page, FIXED_TASKS);
    try {
      await page.goto('/');
      await page.waitForLoadState('networkidle');
      await openViewer(page);

      const items = page.getByTestId(ITEM);
      await expect(items).toHaveCount(6);

      // 请求体为 `{}`（不带筛选条件，即全部任务）
      expect(bodies.length).toBeGreaterThan(0);
      expect(bodies.every((body) => body === '{}')).toBe(true);

      // 进行中排最前（0006 → 0003），其余在后并按任务标识降序（0005 → 0004 → 0002 → 0001）
      const statuses = await items.evaluateAll((els) => els.map((el) => el.getAttribute('data-status')));
      expect(statuses).toEqual(['running', 'running', 'pending', 'created', 'failed', 'succeeded']);

      // 卡片不呈现任务标识，按显示名字序列校验条目顺序（卡片文本去掉百分比前缀）
      const displayNames = await items.evaluateAll((els) =>
        els.map((el) => (el.textContent ?? '').trim().replace(/^\d+%/, '').trim()),
      );
      expect(displayNames).toEqual(['解压', '解压', '解压', '解压', 'unknown_kind', '迁移压缩缓存']);

      const viewerText = await page.getByTestId(VIEWER).innerText();
      expect(viewerText).not.toMatch(/task-\d/);
    } finally {
      await page.unroute(TASK_QUERY_URL, handler);
    }
  });

  /**
   * 正常 - 任务列表为空时浮窗应该显示暂无任务
   * 覆盖：docs/任务系统.md 的条目内容（空列表呈现暂无任务）
   */
  test('正常 - 任务列表为空时浮窗应该显示暂无任务', async ({ page }) => {
    const { handler } = await stubTasks(page, []);
    try {
      await page.goto('/');
      await page.waitForLoadState('networkidle');
      await openViewer(page);

      await expect(page.getByTestId(VIEWER)).toContainText('暂无任务');
      await expect(page.getByTestId(ITEM)).toHaveCount(0);
    } finally {
      await page.unroute(TASK_QUERY_URL, handler);
    }
  });

  /**
   * 正常 - 悬停浮窗消失后应该停止轮询，重新悬停后恢复
   * 覆盖：docs/任务系统.md 的自动刷新与失败语义（隐藏中止并停止轮询）
   */
  test('正常 - 悬停浮窗消失后应该停止轮询且重新悬停后恢复', async ({ page }) => {
    let calls = 0;
    const handler = async (route: import('@playwright/test').Route) => {
      calls += 1;
      await route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: '[]',
      });
    };
    await page.route(TASK_QUERY_URL, handler);
    try {
      await page.goto('/');
      await page.waitForLoadState('networkidle');

      // 浮窗隐藏期间不发任务查询请求
      await page.waitForTimeout(2500);
      expect(calls).toBe(0);

      // 显示后立即发出首次查询，并按 2 秒间隔进入下一轮
      await openViewer(page);
      await expect.poll(() => calls, { timeout: 2000 }).toBeGreaterThanOrEqual(1);
      await expect.poll(() => calls, { timeout: 5000 }).toBeGreaterThanOrEqual(2);

      // 鼠标移出使浮窗消失后不再发出请求
      await dismissViewer(page);
      await page.waitForTimeout(500);
      const callsAfterClose = calls;
      await page.waitForTimeout(2500);
      expect(calls).toBe(callsAfterClose);

      // 重新悬停恢复轮询
      await openViewer(page);
      await expect.poll(() => calls, { timeout: 3000 }).toBeGreaterThan(callsAfterClose);
    } finally {
      await page.unroute(TASK_QUERY_URL, handler);
    }
  });

  /**
   * 正常 - 键盘打开扫描菜单时已显示的任务浮窗应该立即隐藏
   * 场景：悬停任务按钮显示任务浮窗（鼠标保持在按钮上不离开），键盘在扫描按钮上按 ArrowDown 展开扫描菜单
   * 预期：扫描菜单可见且任务浮窗立即不渲染——同一时刻只保留新显示的悬停面板
   * 覆盖：悬停面板单一活跃（后来者优先）
   */
  test('正常 - 键盘打开扫描菜单时任务浮窗应该立即隐藏', async ({ page }) => {
    const { handler } = await stubTasks(page, []);
    try {
      await page.goto('/');
      await page.waitForLoadState('networkidle');

      // 任务浮窗显示后鼠标保持在任务按钮上（不会因移出而自动关闭）
      await openViewer(page);

      // 键盘打开扫描菜单（不移动鼠标）：新面板显示时旧的活跃面板立即隐藏
      await page.locator('#sidebar-scan').focus();
      await page.keyboard.press('ArrowDown');

      await expect(page.getByRole('menu', { name: '扫描模式' })).toBeVisible();
      await expect(page.getByTestId(VIEWER)).toHaveCount(0);
    } finally {
      await page.unroute(TASK_QUERY_URL, handler);
    }
  });

  /**
   * 异常 - 任务查询在取得数据后失败时浮窗应该保留上次数据且不报错
   * 覆盖：docs/任务系统.md 的自动刷新与失败语义（失败静默保留上次数据并继续轮询）
   */
  test('异常 - 任务查询在取得数据后失败时浮窗应该保留上次数据且不报错', async ({ page }) => {
    const errors = collectPageErrors(page);
    let failing = false;
    const handler = async (route: import('@playwright/test').Route) => {
      if (failing) {
        await route.fulfill({
          status: 500,
          contentType: 'application/json',
          body: '{"error":"task query failed"}',
        });
        return;
      }
      await route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify(FIXED_TASKS),
      });
    };
    await page.route(TASK_QUERY_URL, handler);
    try {
      await page.goto('/');
      await page.waitForLoadState('networkidle');
      await openViewer(page);
      await expect(page.getByTestId(ITEM)).toHaveCount(6);

      // 后续轮询全部失败：保留上次数据，不呈现错误，继续下一轮
      failing = true;
      await page.waitForTimeout(2500);
      await expect(page.getByTestId(ITEM)).toHaveCount(6);
      await expect(page.getByTestId(VIEWER)).not.toContainText('task query failed');

      await page.waitForTimeout(2500);
      await expect(page.getByTestId(ITEM)).toHaveCount(6);
      await expect(page.getByTestId(VIEWER)).toBeVisible();
      expect(errors).toEqual([]);
    } finally {
      await page.unroute(TASK_QUERY_URL, handler);
    }
  });

  /**
   * 异常 - 任务查询首次即失败时浮窗应该显示加载占位且不报错
   * 覆盖：docs/任务系统.md 的自动刷新与失败语义（从未成功取得数据时保持加载占位）
   */
  test('异常 - 任务查询首次即失败时浮窗应该显示加载占位且不报错', async ({ page }) => {
    const errors = collectPageErrors(page);
    const restoreRoute = await routeTransientFailure(page, TASK_QUERY_URL, {
      status: 500,
      body: '{"error":"task query failed"}',
    });
    try {
      await page.goto('/');
      await page.waitForLoadState('networkidle');
      await openViewer(page);

      // 至少一轮失败请求后仍为加载占位，无条目、无错误提示
      await page.waitForTimeout(2500);
      await expect(page.getByTestId(VIEWER)).toContainText('加载中');
      await expect(page.getByTestId(ITEM)).toHaveCount(0);
      await expect(page.getByTestId(VIEWER)).not.toContainText('task query failed');
      expect(errors).toEqual([]);
    } finally {
      await restoreRoute();
    }
  });

  /**
   * 正常 - 点击详细信息按钮应该进入详细页呈现失败原因、标签表格与详情文本，返回后回到列表页
   * 覆盖：docs/任务系统.md 的条目内容与详细页、打开方式与入口（详细页返回属于查看器内部导航）
   */
  test('正常 - 点击详细信息按钮应该进入详细页呈现失败原因、标签表格与详情文本，返回后回到列表页', async ({ page }) => {
    const { handler } = await stubTasks(page, FIXED_TASKS);
    try {
      await page.goto('/');
      await page.waitForLoadState('networkidle');
      await openViewer(page);

      const viewer = page.getByTestId(VIEWER);

      // failed 任务（显示名字 unknown_kind）：有失败原因、标签与详情
      await page
        .locator(`[data-testid="${ITEM}"]`)
        .filter({ hasText: 'unknown_kind' })
        .getByRole('button', { name: '详细信息' })
        .click();

      await expect(page.getByTestId(ITEM)).toHaveCount(0);
      // 顶部一行非标题且仅含返回按钮
      await expect(viewer.getByRole('heading')).toHaveCount(0);
      const backButton = viewer.getByRole('button', { name: '返回' });
      await expect(backButton).toBeVisible();
      await expect(backButton.locator('..')).toHaveText('返回');

      // 失败原因
      await expect(viewer).toContainText('压缩包损坏');
      // 标签表格：两列表头「键」「值」，行 volume_id / 7
      const table = viewer.getByRole('table');
      await expect(table).toBeVisible();
      await expect(table.getByRole('columnheader')).toHaveText(['键', '值']);
      const tagRows = table.locator('tbody tr');
      await expect(tagRows).toHaveCount(1);
      await expect(tagRows.locator('td')).toHaveText(['volume_id', '7']);
      // 详情 JSON 文本
      await expect(viewer).toContainText('"code": "corrupt"');
      // 详细页不呈现任务显示名字、任务标识、状态与进度
      const failedDetailText = await viewer.innerText();
      expect(failedDetailText).not.toContain('unknown_kind');
      expect(failedDetailText).not.toContain('task-0002');
      expect(failedDetailText).not.toContain('100%');
      expect(failedDetailText).not.toMatch(/已创建|等待中|进行中|成功|失败/);

      // 点击返回回到列表页
      await backButton.click();
      await expect(page.getByTestId(ITEM)).toHaveCount(6);
      await expect(viewer.getByRole('button', { name: '返回' })).toHaveCount(0);

      // succeeded 且空标签、无详情的任务（显示名字 迁移压缩缓存）：呈现无标签与无详情
      await page
        .locator(`[data-testid="${ITEM}"]`)
        .filter({ hasText: '迁移压缩缓存' })
        .getByRole('button', { name: '详细信息' })
        .click();
      await expect(page.getByTestId(ITEM)).toHaveCount(0);
      await expect(viewer).toContainText('无标签');
      await expect(viewer).toContainText('无详情');
      await expect(viewer.getByRole('table')).toHaveCount(0);
      await expect(viewer).not.toContainText('压缩包损坏');

      // 再次点击返回回到列表页
      await viewer.getByRole('button', { name: '返回' }).click();
      await expect(page.getByTestId(ITEM)).toHaveCount(6);
      await expect(viewer.getByRole('button', { name: '返回' })).toHaveCount(0);
    } finally {
      await page.unroute(TASK_QUERY_URL, handler);
    }
  });

  /**
   * 正常 - 浮窗隐藏后再次悬停应该回到列表页
   * 覆盖：docs/任务系统.md 的自动刷新与失败语义（浮窗隐藏后再次显示时回到列表页）
   */
  test('正常 - 浮窗隐藏后再次悬停应该回到列表页', async ({ page }) => {
    const { handler } = await stubTasks(page, FIXED_TASKS);
    try {
      await page.goto('/');
      await page.waitForLoadState('networkidle');
      await openViewer(page);

      // 进入详细页
      await page
        .locator(`[data-testid="${ITEM}"]`)
        .filter({ hasText: 'unknown_kind' })
        .getByRole('button', { name: '详细信息' })
        .click();
      await expect(page.getByTestId(VIEWER).getByRole('button', { name: '返回' })).toBeVisible();

      // 鼠标移出隐藏浮窗
      await dismissViewer(page);

      // 重新悬停呈现列表页而非详细页
      await openViewer(page);
      await expect(page.getByTestId(ITEM)).toHaveCount(6);
      await expect(page.getByTestId(VIEWER).getByRole('button', { name: '返回' })).toHaveCount(0);
      await expect(page.getByTestId(VIEWER)).not.toContainText('压缩包损坏');
    } finally {
      await page.unroute(TASK_QUERY_URL, handler);
    }
  });

  /**
   * 正常 - 详细页应该随轮询刷新呈现最新任务数据
   * 覆盖：docs/任务系统.md 的自动刷新与失败语义（详细页按最近一次成功取得的任务列表呈现并随轮询实时刷新）
   */
  test('正常 - 详细页应该随轮询刷新呈现最新任务数据', async ({ page }) => {
    const tasks: Record<string, unknown>[] = FIXED_TASKS.map((task) => ({ ...task }));
    const { handler } = await stubTasks(page, tasks);
    try {
      await page.goto('/');
      await page.waitForLoadState('networkidle');
      await openViewer(page);

      await page
        .locator(`[data-testid="${ITEM}"]`)
        .filter({ hasText: 'unknown_kind' })
        .getByRole('button', { name: '详细信息' })
        .click();
      const viewer = page.getByTestId(VIEWER);
      await expect(viewer).toContainText('压缩包损坏');
      await expect(viewer).toContainText('volume_id');

      // 改变该任务的 mock 数据：失败原因、标签与详情变化
      tasks[1] = {
        ...tasks[1],
        failure_reason: '压缩包校验失败',
        tags: { volume_id: '7', stage: 'extract' },
        details: { code: 'checksum_mismatch' },
      };

      // 下一轮轮询后详细页呈现新数据
      await expect(viewer).toContainText('压缩包校验失败', { timeout: 6000 });
      await expect(viewer).not.toContainText('压缩包损坏');
      const table = viewer.getByRole('table');
      await expect(table.locator('tbody tr')).toHaveCount(2);
      await expect(table).toContainText('stage');
      await expect(table).toContainText('extract');
      await expect(viewer).toContainText('"code": "checksum_mismatch"');
      await expect(page.getByTestId(ITEM)).toHaveCount(0);
    } finally {
      await page.unroute(TASK_QUERY_URL, handler);
    }
  });

  /**
   * 正常 - 轮询数据中任务不存在时应该回到列表页
   * 覆盖：docs/任务系统.md 的自动刷新与失败语义（轮询成功取得数据后当前详细页任务不在列表中时返回列表页）
   */
  test('正常 - 轮询数据中任务不存在时应该回到列表页', async ({ page }) => {
    const tasks: Record<string, unknown>[] = FIXED_TASKS.map((task) => ({ ...task }));
    const { handler } = await stubTasks(page, tasks);
    try {
      await page.goto('/');
      await page.waitForLoadState('networkidle');
      await openViewer(page);

      await page
        .locator(`[data-testid="${ITEM}"]`)
        .filter({ hasText: 'unknown_kind' })
        .getByRole('button', { name: '详细信息' })
        .click();
      const viewer = page.getByTestId(VIEWER);
      await expect(viewer.getByRole('button', { name: '返回' })).toBeVisible();

      // 下一轮轮询返回不含当前详细任务的列表
      tasks.splice(
        0,
        tasks.length,
        ...tasks.filter((task) => task.task_id !== 'task-0002'),
      );

      await expect(page.getByTestId(ITEM)).toHaveCount(5, { timeout: 6000 });
      await expect(viewer.getByRole('button', { name: '返回' })).toHaveCount(0);
      await expect(viewer).not.toContainText('压缩包损坏');
      await expect(
        page.locator(`[data-testid="${ITEM}"]`).filter({ hasText: 'unknown_kind' }),
      ).toHaveCount(0);
    } finally {
      await page.unroute(TASK_QUERY_URL, handler);
    }
  });
});
