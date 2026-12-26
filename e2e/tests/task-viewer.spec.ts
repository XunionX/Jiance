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
 * - 条目为两行卡片：第一行任务类型原文、任务标识原文、进度条与百分比；
 *   第二行标签键值 / 失败原因，两者皆无时不渲染第二行；条目内不出现状态文字；状态由进度条填充颜色体现
 * - 排序进行中优先、组内按任务标识降序；查询请求体为 `{}`
 * - 空任务列表显示「暂无任务」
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
    status: 'succeeded',
    progress: 1,
    failure_reason: null,
    tags: {},
    details: null,
  },
  {
    task_id: 'task-0002',
    task_type: 'unknown_kind',
    status: 'failed',
    progress: 1,
    failure_reason: '压缩包损坏',
    tags: { volume_id: '7' },
    details: null,
  },
  {
    task_id: 'task-0003',
    task_type: 'decompression',
    status: 'running',
    progress: 0.455,
    failure_reason: null,
    tags: { volume_id: '42' },
    details: null,
  },
  {
    task_id: 'task-0004',
    task_type: 'decompression',
    status: 'created',
    progress: 0,
    failure_reason: null,
    tags: {},
    details: null,
  },
  {
    task_id: 'task-0005',
    task_type: 'decompression',
    status: 'pending',
    progress: 0.2,
    failure_reason: null,
    tags: {},
    details: null,
  },
  {
    task_id: 'task-0006',
    task_type: 'decompression',
    status: 'running',
    progress: 0.1,
    failure_reason: null,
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

/** 将鼠标移出按钮与浮窗并等待浮窗消失。 */
async function dismissViewer(page: import('@playwright/test').Page): Promise<void> {
  await page.mouse.move(1200, 650);
  await expect(page.getByTestId(VIEWER)).toHaveCount(0);
}

/** 读取条目进度条填充的百分比宽度与已计算背景色。 */
async function progressFillOf(
  item: import('@playwright/test').Locator,
): Promise<{ width: string; color: string }> {
  return item.evaluate((el) => {
    const fill = Array.from(el.querySelectorAll<HTMLElement>('div')).find(
      (node) => node.style.width !== '',
    );
    if (!fill) throw new Error('未找到进度条填充元素');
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
   * 正常 - 任务浮窗条目应该以两行卡片呈现并由进度条颜色区分状态，条目内不出现状态文字
   * 覆盖：docs/任务系统.md 的条目内容
   */
  test('正常 - 任务条目应该呈现两行卡片且以进度条颜色区分状态，不出现状态文字', async ({ page }) => {
    const { handler } = await stubTasks(page, FIXED_TASKS);
    try {
      await page.goto('/');
      await page.waitForLoadState('networkidle');
      await openViewer(page);

      const items = page.getByTestId(ITEM);
      await expect(items).toHaveCount(6);

      // 条目内不出现状态文字（状态只由进度条颜色体现），也不出现中文类型名或「卷 N」译文
      const viewerText = await page.getByTestId(VIEWER).innerText();
      expect(viewerText).not.toMatch(/已创建|等待中|进行中|成功|失败/);
      expect(viewerText).not.toMatch(/解压|缓存迁移|卷 \d/);

      // 第一行：任务类型原文 + 任务标识原文 + 进度条与百分比；第二行：标签键值 / 失败原因
      // 排序后顺序：0006(running) → 0003(running) → 0005(pending) → 0004(created) → 0002(failed) → 0001(succeeded)
      await expect(items.nth(0)).toHaveAttribute('data-status', 'running');
      await expect(items.nth(0)).toContainText('decompression');
      await expect(items.nth(0)).toContainText('task-0006');
      await expect(items.nth(0)).toContainText('10%');
      await expect(items.nth(0)).not.toContainText('volume_id');
      await expect(items.nth(0).locator(':scope > div')).toHaveCount(1);

      await expect(items.nth(1)).toHaveAttribute('data-status', 'running');
      await expect(items.nth(1)).toContainText('decompression');
      await expect(items.nth(1)).toContainText('task-0003');
      await expect(items.nth(1)).toContainText('46%');
      await expect(items.nth(1)).toContainText('volume_id=42');
      await expect(items.nth(1).locator(':scope > div')).toHaveCount(2);
      expect((await progressFillOf(items.nth(1))).width).toBe('46%');

      await expect(items.nth(2)).toHaveAttribute('data-status', 'pending');
      await expect(items.nth(2)).toContainText('task-0005');
      await expect(items.nth(2)).toContainText('20%');
      await expect(items.nth(2).locator(':scope > div')).toHaveCount(1);

      await expect(items.nth(3)).toHaveAttribute('data-status', 'created');
      await expect(items.nth(3)).toContainText('task-0004');
      await expect(items.nth(3)).toContainText('0%');
      await expect(items.nth(3).locator(':scope > div')).toHaveCount(1);

      // 任务类型原文（未知类型同样按原文）；failed 且失败原因非空时呈现失败原因与标签键值
      await expect(items.nth(4)).toHaveAttribute('data-status', 'failed');
      await expect(items.nth(4)).toContainText('unknown_kind');
      await expect(items.nth(4)).toContainText('task-0002');
      await expect(items.nth(4)).toContainText('100%');
      await expect(items.nth(4)).toContainText('压缩包损坏');
      await expect(items.nth(4)).toContainText('volume_id=7');
      await expect(items.nth(4).locator(':scope > div')).toHaveCount(2);

      await expect(items.nth(5)).toHaveAttribute('data-status', 'succeeded');
      await expect(items.nth(5)).toContainText('compression_cache_move');
      await expect(items.nth(5)).toContainText('task-0001');
      await expect(items.nth(5)).toContainText('100%');
      await expect(items.nth(5).locator(':scope > div')).toHaveCount(1);

      // 状态由进度条填充颜色区分：running / succeeded / failed / created 互不相同，created 与 pending 同色
      const colorOf = async (status: string) =>
        (
          await progressFillOf(
            page.locator(`[data-testid="${ITEM}"][data-status="${status}"]`).first(),
          )
        ).color;
      const runningColor = await colorOf('running');
      const succeededColor = await colorOf('succeeded');
      const failedColor = await colorOf('failed');
      const createdColor = await colorOf('created');
      const pendingColor = await colorOf('pending');
      expect(new Set([runningColor, succeededColor, failedColor, createdColor]).size).toBe(4);
      expect(pendingColor).toBe(createdColor);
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

      const viewerText = await page.getByTestId(VIEWER).innerText();
      const expectedOrder = ['task-0006', 'task-0003', 'task-0005', 'task-0004', 'task-0002', 'task-0001'];
      let lastIndex = -1;
      for (const taskId of expectedOrder) {
        const index = viewerText.indexOf(taskId);
        expect(index).toBeGreaterThan(lastIndex);
        lastIndex = index;
      }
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
});
