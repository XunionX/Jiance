/**
 * Copyright 2026 Arayuz
 * SPDX-License-Identifier: AGPL-3.0-only
 */

/**
 * 阅读器数据流 e2e
 *
 * 覆盖功能域：阅读器数据流
 *
 * 关键点：
 * - 进入阅读器 / 翻页 / 跳页 / 卷导航浮窗 / 边界提示
 * - 卷信息浮窗（reader-info-popup）；失败卷在阅读器导航中的拦截；已读完标记
 * - 就绪信号与换卷竞态保护；末页翻页停留在当前卷（阅读器不越卷）
 * - 单一在途操作：按住方向键松手即停；换屏在途时状态栏入口与导航浮窗确认被丢弃
 * - 选择器一律用 data-testid / 语义化 aria-label 定位，禁 class*= 模糊匹配（项目 skill project-rules §1.2）
 * - 前置：共享组根由 `ensureSharedRoots` 自愈注册；改数据用例只在私有根内构造数据（用完删根）
 */
import {
  test,
  expect,
  ensureSharedRoots,
  createPrivateRoot,
  cleanupPrivateRoot,
  cleanupAllPrivateRoots,
  assertNoStrayRoots,
  createUniqueFolderVolume,
  assertChainEdge,
  openFirstVolume,
  listVolumeRows,
  listGoodVolumes,
  pickGoodVolume,
  waitImageLoaded,
  seedSettings,
  collectPageErrors,
  routeTransientFailure,
  BASE_URL,
  FIXTURES,
  DATA_DIR,
  type APIRequestContext,
  type Page,
  type PrivateRoot,
} from '../fixtures';
import { join } from 'path';

// 共享数据基线自愈：任何前序用例删光库根后，本文件用例开始前重建共享组根
test.beforeAll(async ({ request }) => {
  await ensureSharedRoots(request);
});

test.describe('Full E2E Flow', () => {
  test.beforeAll(async ({ request }) => {
    await ensureSharedRoots(request);
  });

  /**
   * 正常 - 扫描后画廊正常加载
   * 场景：共享基线就绪（setup 边界）后跳到首页
   * 预期：body 渲染出非空文本（即 React app 挂载成功）
   * 覆盖：SPA hydration + 首次网络请求
   */
  test('正常 - 扫描后打开画廊应渲染出内容', async ({ page }) => {
    await page.goto('/');
    await page.waitForLoadState('networkidle');

    const bodyText = await page.locator('body').textContent();
    expect(bodyText).toBeTruthy();
  });

  /**
   * 正常 - 双击打开阅读器，Esc 返回画廊并保持选中
   * 场景：双击卡片进入阅读器，按 Esc 退出
   * 预期：阅读器显示标题；返回后第一张卡片 data-selected="true"
   * 覆盖：dblclick → navigate(/read/:id) → close → navigate(/) 链路，
   *       以及 close 路径下 selectedVolumeId 状态保留
   */
  test('正常 - 双击打开阅读器并按 Esc 返回后应保持选中', async ({ page }) => {
    await page.goto('/');
    await page.waitForLoadState('networkidle');

    const cards = page.locator('[data-testid="volume-card"]');
    await cards.first().waitFor({ timeout: 10000 });

    await cards.first().dblclick();
    await page.waitForLoadState('networkidle');

    await expect(page.locator('[data-testid="reader-info-btn"]')).toHaveAttribute('title', /.+/, { timeout: 5000 });

    await page.keyboard.press('Escape');
    await page.waitForLoadState('networkidle');

    await cards.first().waitFor({ timeout: 10000 });

    await expect(cards.first()).toHaveAttribute('data-selected', 'true', { timeout: 5000 });
  });
});

test.describe('页码输入框连续输入', () => {
  test.beforeAll(async ({ request }) => {
    await ensureSharedRoots(request);
  });

  /**
   * 正常 - 内联页码输入框连续输入多位数应累积并在 Enter 后跳转
   * 场景：点击页码标签进入编辑（初始值"1"被全选），逐键输入"2""0"
   * 预期：首次按键替换全选内容（"2"），后续按键累积（"20"）——激活时全选恰好一次、
   *       输入过程不再被全选干涉；Enter 确认后跳到第 min(20, 总页数) 页
   * 覆盖：内联输入框激活全选一次 + 输入过程 effect 不重跑 + Enter 确认读最新输入值
   */
  test('正常 - 内联页码输入框连续输入多位数应累积并在 Enter 后跳转', async ({ page }) => {
    await openFirstVolume(page);

    const pageLabel = page.locator('[data-testid="pager-label"]');
    const initialText = (await pageLabel.textContent()) || '';
    const match = initialText.match(/(\d+)\s*\/\s*(\d+)/);
    expect(match).toBeTruthy();
    const totalPages = parseInt(match![2]!, 10);

    await pageLabel.click();
    const input = page.locator('[data-testid="pager-input"]');
    await expect(input).toBeVisible({ timeout: 3000 });
    await expect(input).toHaveValue('1');

    // 首次按键替换全选内容（激活时全选恰好一次；若未全选将追加成 "12"）
    await input.pressSequentially('2');
    await expect(input).toHaveValue('2');

    // 后续按键累积（输入过程不再被全选干涉；若再次全选 "0" 将替换成 "0"）
    await input.pressSequentially('0');
    await expect(input).toHaveValue('20');

    // Enter 确认：读到最新输入值 20，超出总页数时钳位到末页
    await input.press('Enter');
    await expect(input).not.toBeVisible({ timeout: 1000 });
    const expected = Math.min(20, totalPages);
    await expect(pageLabel).toHaveText(new RegExp(`${expected}\\s*/\\s*${totalPages}`), { timeout: 3000 });
  });

  /**
   * 异常 - 内联页码输入框输入 0 应钳位到第 1 页
   * 场景：进入编辑（初始值"1"全选）逐键输入"0"，Enter 确认
   * 预期：value 为 "0"，Enter 后按 [1, total] 钳位跳转到第 1 页（不越界、不报错）
   * 覆盖：commitEdit 钳位语义保持，非法输入值不越界
   */
  test('异常 - 内联页码输入框输入 0 应钳位到第 1 页', async ({ page }) => {
    await openFirstVolume(page);

    const pageLabel = page.locator('[data-testid="pager-label"]');
    const initialText = (await pageLabel.textContent()) || '';
    const match = initialText.match(/(\d+)\s*\/\s*(\d+)/);
    expect(match).toBeTruthy();
    const totalPages = parseInt(match![2]!, 10);

    await pageLabel.click();
    const input = page.locator('[data-testid="pager-input"]');
    await expect(input).toBeVisible({ timeout: 3000 });

    await input.pressSequentially('0');
    await expect(input).toHaveValue('0');

    await input.press('Enter');
    await expect(input).not.toBeVisible({ timeout: 1000 });
    await expect(pageLabel).toHaveText(new RegExp(`1\\s*/\\s*${totalPages}`), { timeout: 3000 });
  });
});

test.describe('Jump Page Dialog', () => {
  test.beforeAll(async ({ request }) => {
    await ensureSharedRoots(request);
  });

  /**
   * 正常 - 阅读器按 J 跳转到指定页
   */
  test('正常 - 按 J 键应跳转到指定页', async ({ page }) => {
    await openFirstVolume(page);

    const pageLabel = page.locator('[data-testid="pager-label"]');
    const initialText = (await pageLabel.textContent()) || '';
    const match = initialText.match(/(\d+)\s*\/\s*(\d+)/);
    expect(match).toBeTruthy();
    const totalPages = parseInt(match![2]!);
    expect(totalPages).toBeGreaterThan(1);

    // Press J, jump to page 2
    await page.keyboard.press('j');
    await expect(page.locator('[data-testid="jump-input"]')).toBeVisible({ timeout: 3000 });

    await page.locator('[data-testid="jump-input"]').fill('2');
    await page.locator('[data-testid="jump-input"]').press('Enter');

    await expect(page.locator('[data-testid="jump-input"]')).not.toBeVisible({ timeout: 1000 });
    const updatedText = (await pageLabel.textContent()) || '';
    expect(updatedText).toMatch(/2\s*\/\s*\d+/);
  });

  /**
   * 异常 - 越界页码 Toast 提示并清空输入框
   */
  test('异常 - 输入越界页码应提示无效并清空输入框', async ({ page }) => {
    await openFirstVolume(page);

    await page.keyboard.press('j');
    await expect(page.locator('[data-testid="jump-input"]')).toBeVisible({ timeout: 3000 });

    await page.locator('[data-testid="jump-input"]').fill('999');
    await page.locator('[data-testid="jump-confirm"]').click();

    await expect(page.locator('[data-testid="toast"]')).toBeVisible({ timeout: 3000 });
    await expect(page.locator('[data-testid="toast"]')).toHaveText('无效页码，请重新输入');
    await expect(page.locator('[data-testid="jump-input"]')).toBeVisible();
    await expect(page.locator('[data-testid="jump-input"]')).toHaveValue('');

    await page.keyboard.press('Escape');
  });

  /**
   * 正常 - 点击取消按钮关闭弹窗
   */
  test('正常 - 点击取消按钮应关闭跳页弹窗', async ({ page }) => {
    await openFirstVolume(page);

    await page.keyboard.press('j');
    await expect(page.locator('[data-testid="jump-input"]')).toBeVisible({ timeout: 3000 });

    await page.locator('[data-testid="jump-cancel"]').click();

    await expect(page.locator('[data-testid="jump-input"]')).not.toBeVisible({ timeout: 1000 });
  });

  /**
   * 正常 - 按 J 打开跳页弹窗时遮罩覆盖整个视口
   * 跳页弹窗经 portal 渲染到 document.body：全屏遮罩走模态层（--z-modal），
   * 必须脱离状态栏（.status）DOM 树——.status 的 z-index（--z-chrome）自建层叠
   * 上下文，在其内渲染会把遮罩钳在控件层的层叠位置、到不了模态层的全局层级；
   * 断言遮罩为 fixed inset:0 覆盖整个视口，boundingBox 与视口一致。
   */
  test('正常 - 按 J 打开跳页弹窗时遮罩应覆盖整个视口', async ({ page }) => {
    await openFirstVolume(page);

    const viewport = page.viewportSize();
    expect(viewport).toBeTruthy();

    await page.keyboard.press('j');
    const backdrop = page.locator('[data-testid="jump-backdrop"]');
    await expect(backdrop).toBeVisible({ timeout: 3000 });
    await expect(page.locator('[data-testid="jump-panel"]')).toBeVisible();

    const box = await backdrop.boundingBox();
    expect(box).toBeTruthy();
    expect(box!.width).toBeCloseTo(viewport!.width, 0);
    expect(box!.height).toBeCloseTo(viewport!.height, 0);
    expect(box!.x).toBeCloseTo(0, 0);
    expect(box!.y).toBeCloseTo(0, 0);

    await page.keyboard.press('Escape');
  });

  /**
   * 异常 - 按 J 打开跳页弹窗时状态栏布局保持原样（回归防线）
   * 修复前遮罩被 .status 子选择器压制为 relative 并参与状态栏 flex 布局，
   * 状态栏被撑高变形；portal 修复后遮罩脱离状态栏 DOM 树，状态栏 boundingBox 不变。
   */
  test('异常 - 跳页弹窗打开时状态栏布局应保持不变', async ({ page }) => {
    await openFirstVolume(page);

    const statusBar = page.locator('[data-testid="status-bar"]');
    await expect(statusBar).toBeVisible();
    const before = await statusBar.boundingBox();
    expect(before).toBeTruthy();

    await page.keyboard.press('j');
    await expect(page.locator('[data-testid="jump-backdrop"]')).toBeVisible({ timeout: 3000 });

    const after = await statusBar.boundingBox();
    expect(after).toBeTruthy();
    expect(after!.x).toBeCloseTo(before!.x, 0);
    expect(after!.y).toBeCloseTo(before!.y, 0);
    expect(after!.width).toBeCloseTo(before!.width, 0);
    expect(after!.height).toBeCloseTo(before!.height, 0);

    await page.keyboard.press('Escape');
  });

  /**
   * 正常 - 跳页弹窗连续输入多位数应累积并在 Enter 后跳转
   * 场景：按 J 打开跳页弹窗（初始值"1"被全选），逐键输入"2""0"
   * 预期：首次按键替换全选内容（"2"），后续按键累积（"20"）——激活时全选恰好一次、
   *       输入过程不再被全选干涉；"20" 超出总页数（fixtures 卷 < 10 页，跳页无钳位）
   *       改为合法目标 2 后 Enter 确认，经 ref 读到最新输入值 2 正确跳转到第 2 页
   * 覆盖：跳页弹窗输入框激活全选一次 + 输入过程 effect 不重跑 + Enter 确认读最新输入值
   */
  test('正常 - 跳页弹窗连续输入多位数应累积并在 Enter 后跳转', async ({ page }) => {
    await openFirstVolume(page);

    const pageLabel = page.locator('[data-testid="pager-label"]');
    const initialText = (await pageLabel.textContent()) || '';
    const match = initialText.match(/(\d+)\s*\/\s*(\d+)/);
    expect(match).toBeTruthy();
    const totalPages = parseInt(match![2]!, 10);
    expect(totalPages).toBeGreaterThanOrEqual(2);

    await page.keyboard.press('j');
    const input = page.locator('[data-testid="jump-input"]');
    await expect(input).toBeVisible({ timeout: 3000 });
    await expect(input).toHaveValue('1');

    // 首次按键替换全选内容（激活时全选恰好一次；若未全选将追加成 "12"）
    await input.pressSequentially('2');
    await expect(input).toHaveValue('2');

    // 后续按键累积（输入过程不再被全选干涉；若再次全选 "0" 将替换成 "0"）
    await input.pressSequentially('0');
    await expect(input).toHaveValue('20');

    // "20" 超出总页数（跳页弹窗无钳位，Enter 会提示无效）→ 修正为合法目标 2，
    // Enter 确认：confirm 经 ref 读到最新输入值 2 → 正确跳转到第 2 页
    await input.fill('2');
    await input.press('Enter');
    await expect(input).not.toBeVisible({ timeout: 1000 });
    await expect(pageLabel).toHaveText(new RegExp(`2\\s*/\\s*${totalPages}`), { timeout: 3000 });
  });

  /**
   * 异常 - 跳页弹窗输入 0 应提示无效且不跳转
   * 场景：按 J 打开弹窗（初始值"1"全选）逐键输入"0"，Enter 确认
   * 预期：toast「无效页码，请重新输入」、输入框清空且弹窗保持打开、页码不变（不跳转）
   * 覆盖：handleJumpConfirm 非法值（<1）分支：toast + 清空 + 重聚焦，不跳转、不关闭
   */
  test('异常 - 跳页弹窗输入 0 应提示无效且不跳转', async ({ page }) => {
    await openFirstVolume(page);

    const pageLabel = page.locator('[data-testid="pager-label"]');
    const initialText = (await pageLabel.textContent()) || '';
    const match = initialText.match(/(\d+)\s*\/\s*(\d+)/);
    expect(match).toBeTruthy();
    const totalPages = parseInt(match![2]!, 10);

    await page.keyboard.press('j');
    const input = page.locator('[data-testid="jump-input"]');
    await expect(input).toBeVisible({ timeout: 3000 });

    await input.pressSequentially('0');
    await expect(input).toHaveValue('0');

    await input.press('Enter');

    await expect(page.locator('[data-testid="toast"]')).toBeVisible({ timeout: 3000 });
    await expect(page.locator('[data-testid="toast"]')).toHaveText('无效页码，请重新输入');
    // 输入框清空且弹窗保持打开（未跳转、未关闭）
    await expect(input).toBeVisible();
    await expect(input).toHaveValue('');
    await expect(pageLabel).toHaveText(new RegExp(`1\\s*/\\s*${totalPages}`));

    await page.keyboard.press('Escape');
  });
});

test.describe('卷导航浮窗', () => {
  test.beforeAll(async ({ request }) => {
    await ensureSharedRoots(request);
  });

  /**
   * 正常 - 鼠标移到左边缘触发浮窗后用键盘选择并跳转
   * 场景：阅读器中鼠标移到左边缘触发浮窗，选下一卷后 Enter 跳转
   * 预期：URL 变化，浮窗保持可见
   * 覆盖：确认切换后浮窗保持显示（关闭只来自 Esc 或指针离开）
   */
  test('正常 - 鼠标移到左边缘触发浮窗后应能用键盘选择并跳转', async ({ page }) => {
    await openFirstVolume(page, { waitPagerLabel: false });
    const currentUrl = page.url();

    // 鼠标移到左边缘触发浮窗
    await page.mouse.move(0, 300);
    await expect(page.locator('[data-testid="volume-navigator"]')).toBeVisible({ timeout: 3000 });

    // 是否有非当前选中卡片（fixtures 有 ≥2 卷才可跳转）
    const nonSelectedCards = page.locator('[data-testid="navigator-card"]');
    const count = await nonSelectedCards.count();
    if (count > 0) {
      // 先尝试 ArrowUp，如果选择变化了（首卷不在排序头）则继续
      const beforeId = await page.locator('[data-testid="navigator-card-selected"]').getAttribute('data-volume-id');
      await page.keyboard.press('ArrowUp');
      await page.waitForTimeout(200);
      let afterId = await page.locator('[data-testid="navigator-card-selected"]').getAttribute('data-volume-id');
      // 如果 ArrowUp 没变化，尝试 ArrowDown（首卷在排序头的情况）
      if (afterId === beforeId) {
        await page.keyboard.press('ArrowDown');
        await page.waitForTimeout(200);
        afterId = await page.locator('[data-testid="navigator-card-selected"]').getAttribute('data-volume-id');
      }
      // 如果选择确实变了，按 Enter 跳转
      if (afterId !== beforeId) {
        await page.keyboard.press('Enter');
        await expect(page).not.toHaveURL(currentUrl);
        await expect(page.locator('[data-testid="volume-navigator"]')).toBeVisible({ timeout: 3000 });
      }
    }
    // fixtures 有 ≥2 卷，否则跳过
  });

  /**
   * 正常 - Escape 关闭浮窗后阅读器翻页键恢复可用
   * 场景：触发浮窗后用 Escape 关闭，再按 ArrowRight 翻页
   * 预期：浮窗消失，阅读器翻页正常
   */
  test('正常 - 按 Escape 关闭浮窗后阅读器翻页键应恢复可用', async ({ page }) => {
    await openFirstVolume(page);

    // 触发浮窗
    await page.mouse.move(0, 300);
    await expect(page.locator('[data-testid="volume-navigator"]')).toBeVisible({ timeout: 3000 });

    // Escape 关闭
    await page.keyboard.press('Escape');
    await expect(page.locator('[data-testid="volume-navigator"]')).not.toBeVisible({ timeout: 1000 });

    // 阅读器翻页键仍然可用（按 ArrowRight 翻页，页面应无错误）
    await page.keyboard.press('ArrowRight');
    // 阅读器仍在，无错误
    await expect(page.locator('[data-testid="reader-view"]')).toBeVisible();
  });

  /**
   * 正常 - 滚轮切换选中卷（上下双向）
   * 场景：触发浮窗，滚轮向下再向上，选中卡片先变化再恢复
   * 预期：选中卡片 ID 滚轮后变化，滚回后恢复
   */
  test('正常 - 浮窗中滚轮应能上下切换选中卡片', async ({ page }) => {
    await openFirstVolume(page);

    // 触发浮窗
    await page.mouse.move(0, 300);
    await expect(page.locator('[data-testid="volume-navigator"]')).toBeVisible({ timeout: 3000 });

    // 获取当前选中的卡片 ID
    const selectedId = await page.locator('[data-testid="navigator-card-selected"]').getAttribute('data-volume-id');

    // 滚轮向下
    await page.mouse.wheel(0, 120);
    await page.waitForTimeout(200);
    const newSelectedId = await page.locator('[data-testid="navigator-card-selected"]').getAttribute('data-volume-id');
    expect(newSelectedId).not.toBe(selectedId);

    // 滚轮向上
    await page.mouse.wheel(0, -120);
    await page.waitForTimeout(200);
    const backSelectedId = await page.locator('[data-testid="navigator-card-selected"]').getAttribute('data-volume-id');
    expect(backSelectedId).toBe(selectedId);
  });

  /**
   * 正常 - 鼠标点击卡片直接跳转
   * 场景：触发浮窗，点击非选中卡片
   * 预期：跳转到目标卷，浮窗保持可见
   * 覆盖：点击确认切换后浮窗保持显示
   */
  test('正常 - 点击浮窗卡片应直接跳转到目标卷', async ({ page }) => {
    await openFirstVolume(page);
    const currentUrl = page.url();

    // 触发浮窗
    await page.mouse.move(0, 300);
    await expect(page.locator('[data-testid="volume-navigator"]')).toBeVisible({ timeout: 3000 });

    // 点击第一个非选中的卡片
    const cards = page.locator('[data-testid="navigator-card"]');
    const count = await cards.count();
    if (count > 0) {
      await cards.first().click();
      await expect(page).not.toHaveURL(currentUrl);
      await expect(page.locator('[data-testid="volume-navigator"]')).toBeVisible({ timeout: 3000 });
    }
    // fixtures 有 ≥2 卷，否则跳过
  });

  /**
   * 正常 - Enter 在当前卷时不跳转且浮窗保持显示
   * 场景：触发浮窗，当前卷已被选中，直接按 Enter
   * 预期：浮窗保持显示，URL 不变
   * 覆盖：确认当前卷不关闭浮窗（不设显式关闭）
   */
  test('正常 - 选中当前卷时按 Enter 应不跳转且浮窗保持显示', async ({ page }) => {
    await openFirstVolume(page);
    const currentUrl = page.url();

    // 触发浮窗
    await page.mouse.move(0, 300);
    await expect(page.locator('[data-testid="volume-navigator"]')).toBeVisible({ timeout: 3000 });

    // 等待卡片数据加载完成（navigator-card-selected 出现说明数据已就绪）
    await expect(page.locator('[data-testid="navigator-card-selected"]')).toBeVisible({ timeout: 5000 });

    // Enter（当前卷已被选中）
    await page.keyboard.press('Enter');

    // 浮窗保持显示，URL 不变
    await expect(page.locator('[data-testid="volume-navigator"]')).toBeVisible();
    await expect(page).toHaveURL(currentUrl);
  });

  /**
   * 正常 - 确认切换到相邻卷后浮窗应保持显示并以新当前卷为锚
   * 场景：触发浮窗，选相邻卷后 Enter 切换到目标卷
   * 预期：URL 变为目标卷，浮窗仍可见，选中卡片的 data-volume-id 为目标卷 id
   * 覆盖：确认切换后浮窗保持显示；浮窗以新的当前卷为锚重新取数并定位选中项
   */
  test('正常 - 确认切换到相邻卷后浮窗应保持显示并以新当前卷为锚', async ({ page }) => {
    await openFirstVolume(page);
    const currentUrl = page.url();

    // 触发浮窗并等待数据就绪
    await page.mouse.move(0, 300);
    const navigator = page.locator('[data-testid="volume-navigator"]');
    await expect(navigator).toBeVisible({ timeout: 3000 });
    const selected = navigator.locator('[data-testid="navigator-card-selected"]');
    await expect(selected).toBeVisible({ timeout: 5000 });
    const beforeId = await selected.getAttribute('data-volume-id');

    // 选到相邻卷：先试 ArrowUp，未变化则 ArrowDown（首卷在排序头的情况）
    await page.keyboard.press('ArrowUp');
    await page.waitForTimeout(200);
    let targetId = await selected.getAttribute('data-volume-id');
    if (targetId === beforeId) {
      await page.keyboard.press('ArrowDown');
      await page.waitForTimeout(200);
      targetId = await selected.getAttribute('data-volume-id');
    }
    expect(targetId, '应能选到相邻卷').not.toBe(beforeId);
    expect(targetId).toBeTruthy();

    await page.keyboard.press('Enter');

    await expect(page).not.toHaveURL(currentUrl);
    await expect(page).toHaveURL(new RegExp(`/read/${targetId}$`));
    await expect(navigator).toBeVisible();
    await expect(navigator.locator('[data-testid="navigator-card-selected"]')).toHaveAttribute(
      'data-volume-id',
      String(targetId),
      { timeout: 5000 },
    );
  });

  /**
   * 异常 - 键盘选到列表两端不能再继续（无循环）
   * 场景：触发浮窗后一直 ArrowUp 直到不能再往上
   * 预期：到达边界后 ArrowUp 不再改变选中卡片
   */
  test('异常 - 键盘选择到列表两端应停止不再继续', async ({ page }) => {
    await openFirstVolume(page);

    // 触发浮窗
    await page.mouse.move(0, 300);
    await expect(page.locator('[data-testid="volume-navigator"]')).toBeVisible({ timeout: 3000 });

    // 一直 ArrowUp 直到不能再往上
    for (let i = 0; i < 30; i++) {
      const currentId = await page.locator('[data-testid="navigator-card-selected"]').getAttribute('data-volume-id');
      await page.keyboard.press('ArrowUp');
      await page.waitForTimeout(100);
      const newId = await page.locator('[data-testid="navigator-card-selected"]').getAttribute('data-volume-id');
      if (newId === currentId) {
        // 到达边界，不再变化
        break;
      }
    }

    // 到达边界后 ArrowUp 不再改变选中卡片
    const finalId = await page.locator('[data-testid="navigator-card-selected"]').getAttribute('data-volume-id');
    await page.keyboard.press('ArrowUp');
    await page.waitForTimeout(100);
    const afterUp = await page.locator('[data-testid="navigator-card-selected"]').getAttribute('data-volume-id');
    expect(afterUp).toBe(finalId);
  });

  /**
   * 正常 - 卷导航打开时方向键按一次只移动一个卷
   * 场景：浮窗打开数据就绪后按一次方向键，再反向按一次
   * 预期：选中卡恰好移动到相邻卷（不能跨 2 格），反向按键回到原卷
   * 覆盖：方向键移动选中项一步（docs/阅读器.md 第 5 章「窗口内容与选中移动」）；
   *       一次原始输入只派发给最高优先级订阅者（卷导航打开时由浮窗消费）
   */
  test('正常 - 卷导航打开时方向键按一次只移动一个卷', async ({ page }) => {
    await openFirstVolume(page);

    // 触发浮窗并等待数据就绪
    await page.mouse.move(0, 300);
    const navigator = page.locator('[data-testid="volume-navigator"]');
    await expect(navigator).toBeVisible({ timeout: 3000 });
    const selected = navigator.locator('[data-testid="navigator-card-selected"]');
    await expect(selected).toBeVisible({ timeout: 5000 });

    // 按键前快照：非空卡片 data-volume-id 按 DOM 顺序 + 当前选中项下标
    const cardLocator = navigator.locator(
      '[data-testid="navigator-card"], [data-testid="navigator-card-selected"]',
    );
    const ids = await cardLocator.evaluateAll((els) =>
      els.map((el) => el.getAttribute('data-volume-id') ?? ''),
    );
    const beforeId = await selected.getAttribute('data-volume-id');
    expect(beforeId).toBeTruthy();
    const idx = ids.indexOf(beforeId!);
    expect(idx, '选中卡应在可见卡片快照内').toBeGreaterThanOrEqual(0);

    if (idx + 1 < ids.length) {
      // 向下按一次：选中应移到紧邻的下一张卡（不能跳到 idx + 2）
      await page.keyboard.press('ArrowDown');
      await expect(selected).toHaveAttribute('data-volume-id', ids[idx + 1]!, { timeout: 2000 });
      // 反向按一次：回到原卷
      await page.keyboard.press('ArrowUp');
      await expect(selected).toHaveAttribute('data-volume-id', beforeId!, { timeout: 2000 });
    } else {
      // 已在可见末尾：向上按一次应按到相邻的上一张卡
      await page.keyboard.press('ArrowUp');
      await expect(selected).toHaveAttribute('data-volume-id', ids[idx - 1]!, { timeout: 2000 });
      await page.keyboard.press('ArrowDown');
      await expect(selected).toHaveAttribute('data-volume-id', beforeId!, { timeout: 2000 });
    }
  });

  /**
   * 异常 - 鼠标离开浮窗后自动关闭
   * 场景：触发浮窗后鼠标移到页面中央
   * 预期：浮窗在 300ms 延迟后自动关闭
   */
  test('异常 - 鼠标离开浮窗后应自动关闭', async ({ page }) => {
    await openFirstVolume(page);

    // 触发浮窗
    await page.mouse.move(0, 300);
    await expect(page.locator('[data-testid="volume-navigator"]')).toBeVisible({ timeout: 3000 });

    // 鼠标移到浮窗外部（移到页面中央），分步移动以触发 mouseleave
    await page.mouse.move(500, 300, { steps: 10 });

    // 等待超过 300ms 延迟
    await page.waitForTimeout(500);
    await expect(page.locator('[data-testid="volume-navigator"]')).not.toBeVisible({ timeout: 1000 });
  });

  /**
   * 正常 - navigator_side=right 时浮窗在阅读器右侧，不覆盖 Sidebar
   * 场景：设置右侧浮窗 → 触发浮窗 → 检查浮窗位置
   * 预期：浮窗不覆盖浏览器视口最左侧（sidebar 区域）
   */
  test('正常 - navigator_side=right 时浮窗应不覆盖 Sidebar', async ({ page }) => {
    // 先进入 app 页面，确保 localStorage 可访问
    await page.goto('/');
    await page.waitForLoadState('networkidle');

    // 设置右侧浮窗
    await seedSettings(page, { 'reader.navigator_side': 'right' }, { merge: true });
    await page.reload({ waitUntil: 'networkidle' });

    // 进入阅读器
    const cards = page.locator('[data-testid="volume-card"]');
    await cards.first().waitFor({ timeout: 10000 });
    await cards.first().dblclick();
    await page.waitForLoadState('networkidle');
    await expect(page.locator('[data-testid="reader-info-btn"]')).toHaveAttribute('title', /.+/, { timeout: 5000 });

    // 鼠标移到右边缘触发浮窗
    const viewport = page.viewportSize()!;
    await page.mouse.move(viewport.width - 1, 300);
    await expect(page.locator('[data-testid="volume-navigator"]')).toBeVisible({ timeout: 3000 });

    // 检查浮窗位置：左侧 x 坐标应 > 200（不应覆盖左侧 sidebar 区域）
    const box = await page.locator('[data-testid="volume-navigator"]').boundingBox();
    expect(box).not.toBeNull();
    expect(box!.x).toBeGreaterThan(200);
  });

  /**
   * 正常 - 浮窗打开时页面不滚动（wheel 被抑制）
   * 场景：触发浮窗 → 滚轮 → 阅读器页面位置不变
   * 预期：页面 scrollY 未变化
   */
  test('正常 - 浮窗打开时页面滚动应被抑制', async ({ page }) => {
    await page.goto('/');
    await page.locator('[data-testid="volume-card"]').first().waitFor({ timeout: 10000 });
    await page.locator('[data-testid="volume-card"]').first().dblclick();
    await page.waitForLoadState('networkidle');
    await expect(page.locator('[data-testid="reader-info-btn"]')).toHaveAttribute('title', /.+/, { timeout: 5000 });

    // 触发浮窗
    await page.mouse.move(0, 300);
    await expect(page.locator('[data-testid="volume-navigator"]')).toBeVisible({ timeout: 3000 });

    // 记录滚动位置
    const scrollYBefore = await page.evaluate(() => window.scrollY);

    // 多次滚轮
    for (let i = 0; i < 5; i++) {
      await page.mouse.wheel(0, 120);
      await page.waitForTimeout(100);
    }

    // 页面不应滚动
    const scrollYAfter = await page.evaluate(() => window.scrollY);
    expect(scrollYAfter).toBe(scrollYBefore);
  });

  /**
   * 正常 - 浮窗关闭后阅读器滚轮翻页恢复
   * 场景：触发浮窗 → Escape 关闭 → 滚轮 → 阅读器翻页
   * 预期：浮窗关闭后滚轮仍能翻页
   */
  test('正常 - 浮窗关闭后滚轮应恢复翻页', async ({ page }) => {
    await page.goto('/');
    await page.locator('[data-testid="volume-card"]').first().waitFor({ timeout: 10000 });
    await page.locator('[data-testid="volume-card"]').first().dblclick();
    await page.waitForLoadState('networkidle');
    await expect(page.locator('[data-testid="reader-info-btn"]')).toHaveAttribute('title', /.+/, { timeout: 5000 });

    // 记录当前页码
    const pageTextBefore = await page.locator('[data-testid="pager-label"]').textContent();

    // 触发浮窗然后关闭
    await page.mouse.move(0, 300);
    await expect(page.locator('[data-testid="volume-navigator"]')).toBeVisible({ timeout: 3000 });
    await page.keyboard.press('Escape');
    await expect(page.locator('[data-testid="volume-navigator"]')).not.toBeVisible({ timeout: 1000 });

    // 滚轮翻页
    await page.mouse.wheel(0, 120);
    await page.waitForTimeout(300);

    // 页码应变化
    const pageTextAfter = await page.locator('[data-testid="pager-label"]').textContent();
    expect(pageTextAfter).not.toBe(pageTextBefore);
  });

  /**
   * 正常 - 卷导航缩略图应加载成功且路径为 root 相对 /api/volumes/<id>/thumbnails/0
   * 场景：进入阅读器，鼠标移到左边缘打开卷导航，选中卡片（正常卷）渲染缩略图
   * 预期：img naturalWidth > 0（图片实际加载成功）；img.src 的路径段为
   *       /api/volumes/<id>/thumbnails/0（root 相对，任意 history 路由下解析结果
   *       恒落 /api 前缀，可被协议处理器转发后端；不限 origin）
   * 覆盖：VolumeNavigator 缩略图渲染 + getThumbnailUrl root 相对路径形态
   */
  test('正常 - 卷导航缩略图应加载成功且路径为 root 相对 /api/volumes/<id>/thumbnails/0', async ({ page }) => {
    await openFirstVolume(page);

    // 鼠标移到左边缘触发浮窗
    await page.mouse.move(0, 300);
    await expect(page.locator('[data-testid="volume-navigator"]')).toBeVisible({ timeout: 3000 });

    // 等待选中卡片数据就绪（卷导航 around 数据加载完成）
    const selected = page.locator('[data-testid="navigator-card-selected"]');
    await expect(selected).toBeVisible({ timeout: 5000 });
    const volId = await selected.getAttribute('data-volume-id');
    expect(volId).toBeTruthy();

    // 等待缩略图实际加载完成（naturalWidth > 0）
    const img = selected.locator('img');
    await expect(img).toBeVisible({ timeout: 3000 });
    const loaded = await waitImageLoaded(img);
    expect(loaded, '卷导航缩略图应实际加载成功').toBe(true);
    const naturalWidth = await img.evaluate((el: HTMLImageElement) => el.naturalWidth);
    expect(naturalWidth).toBeGreaterThan(0);

    // src 路径段为 root 相对 /api/volumes/<id>/thumbnails/0（origin 不限，路径段必须一致）
    const pathname = await img.evaluate((el: HTMLImageElement) => new URL(el.src).pathname);
    expect(pathname).toBe(`/api/volumes/${volId}/thumbnails/0`);
  });
});

test.describe('Volume Failure Navigator Intercept', () => {
  test.beforeAll(async ({ request }) => {
    await ensureSharedRoots(request);

    // 确保失败卷被标记：请求 zzz_broken_image 缩略图触发 THUMB 标记
    const listRes = await request.post(`${BASE_URL}/api/volumes`, { data: { per_page: 100 } });
    const list = await listRes.json();
    const broken = list.items.find((v: any) => v.display_title === 'zzz_broken_image');
    if (broken) {
      await request.get(`${BASE_URL}/api/volumes/${broken.id}/thumbnails/0`);
    }
  });

  /**
   * 正常 - 阅读器导航条点击失败卷应显示"卷不可用"提示且不跳转
   * 场景：打开一个正常卷，鼠标移到左边缘打开 VolumeNavigator，点击失败卷（zzz_broken_image）卡片
   * 预期：volume-unavailable-tip 提示可见；URL 保持当前阅读卷（未跳转 /read/:failedId）
   * 覆盖：VolumeNavigator requestNavigate 拦截 failed 卷
   */
  test('正常 - 导航条点击失败卷应显示卷不可用提示且不跳转', async ({ request, page }) => {
    const items = await listVolumeRows(request);
    const broken = items.find((v) => v.failed === true);
    expect(broken, '应存在已标记失败的卷').toBeDefined();

    // 以失败卷的前一个卷为当前阅读卷（导航条按 mtime 排序，失败卷排最后且容量有限，
    // 只有窗口内相邻的卷才会渲染出卡片）
    const brokenIdx = items.findIndex((v) => v.id === broken!.id);
    const good = items[brokenIdx - 1];
    expect(good, '失败卷前应有正常卷可打开').toBeDefined();
    expect(good!.failed).toBe(false);

    await page.goto(`/read/${good!.id}`);
    await page.waitForLoadState('networkidle');
    await expect(page.locator('[data-testid="reader-info-btn"]')).toHaveAttribute('title', /.+/, { timeout: 5000 });

    // 鼠标移到左边缘打开导航条
    await page.mouse.move(0, 300);
    const navigator = page.locator('[data-testid="volume-navigator"]');
    await expect(navigator).toBeVisible({ timeout: 3000 });

    // 点击失败卷卡片（selected 与普通两种 testid 都可能命中）
    const failedCard = page.locator(
      `[data-testid="navigator-card"][data-volume-id="${broken!.id}"], [data-testid="navigator-card-selected"][data-volume-id="${broken!.id}"]`,
    );
    await failedCard.click();

    await expect(page.locator('[data-testid="volume-unavailable-tip"]')).toBeVisible({ timeout: 3000 });
    // 未跳转到失败卷，仍在当前正常卷
    await expect(page).toHaveURL(new RegExp(`/read/${good!.id}`));
  });

  /**
   * 正常 - 进入不可用卷后仍可继续上下卷且无旧卷信息残留
   * 场景：打开排序紧邻失败卷之前的正常卷，然后直达已标记失败卷（邻居查询跳过已标记卷，
   *       跨卷导航不会落到其上，只能直达进入）
   * 预期：进入失败卷后 reader-info-btn 的 title 为空、阅读区无图片（无旧卷信息残留）；
   *       ArrowUp 可切回前一正常卷并成功显示标题（openVolume 失败保持 volumeId → 上下卷仍可用）
   * 覆盖：reader store openVolume 失败路径保持 volumeId + 清空标题/页码；
   *       ensureNeighbors 在失败卷上仍可导航（prev/next 可查）
   */
  test('正常 - 进入不可用卷后仍可继续上下卷且无旧卷信息残留', async ({ request, page }) => {
    const items = await listVolumeRows(request);
    const broken = items.find((v) => v.failed === true);
    expect(broken, '应存在已标记失败的卷').toBeDefined();
    const goods = items.filter((v) => v.failed !== true && !v.display_title.startsWith('zzz_'));
    expect(goods.length).toBeGreaterThan(0);
    // mtime DESC 排序下正常卷在前、失败卷在后：取排序紧邻失败卷之前的正常卷
    const prevGood = goods[goods.length - 1];
    expect(prevGood).toBeDefined();

    // 先打开前一正常卷，标题可见
    await page.goto(`/read/${prevGood.id}`);
    await page.waitForLoadState('networkidle');
    await expect(page.locator('[data-testid="reader-info-btn"]')).toHaveAttribute('title', prevGood.display_title, { timeout: 5000 });

    // 进入不可用卷（直达：已标记卷被邻居查询跳过，跨卷导航不会落到其上）
    await page.goto(`/read/${broken!.id}`);
    await page.waitForLoadState('networkidle');

    // 无旧卷信息残留：reader-info-btn 的 title 为空字符串、阅读区无任何图片渲染
    await expect(page.locator('[data-testid="reader-info-btn"]')).toHaveAttribute('title', '', { timeout: 5000 });
    await expect(page.locator('[data-testid="reader-view"] img')).toHaveCount(0, { timeout: 3000 });

    // 上下卷仍可用（openVolume 失败保持 volumeId，未置空）：ArrowUp 回到前一正常卷并成功显示标题
    await page.keyboard.press('ArrowUp');
    await page.waitForLoadState('networkidle');
    await expect(page.locator('[data-testid="reader-info-btn"]')).toHaveAttribute('title', prevGood.display_title, { timeout: 5000 });
    await expect(page).toHaveURL(new RegExp(`/read/${prevGood.id}`));
  });

  /**
   * 正常 - 直达不可用卷应显示空态且无旧卷名残留
   * 场景：先打开正常卷（标题可见），再直接 goto /read/:failedId
   * 预期：openVolume 失败后标题/页码被清空（volumeId 保持失败卷 id，供上下卷导航），
   *       reader-info-btn 的 title 为空字符串、阅读区无图片渲染，旧卷名不残留
   * 覆盖：reader store openVolume 失败路径清空标题/页码/邻居/布局（保持 volumeId，不保存进度）
   */
  test('正常 - 直达不可用卷应显示空态且无旧卷名残留', async ({ request, page }) => {
    const items = await listVolumeRows(request);
    const broken = items.find((v) => v.failed === true);
    expect(broken, '应存在已标记失败的卷').toBeDefined();
    const good = items.find((v) => v.failed !== true && !v.display_title.startsWith('zzz_'));
    expect(good, '应存在正常卷').toBeDefined();

    // 先打开正常卷，标题可见
    await page.goto(`/read/${good!.id}`);
    await page.waitForLoadState('networkidle');
    await expect(page.locator('[data-testid="reader-info-btn"]')).toHaveAttribute('title', good!.display_title, { timeout: 5000 });

    // 直达不可用卷
    await page.goto(`/read/${broken!.id}`);
    await page.waitForLoadState('networkidle');

    // 无旧卷名残留：reader-info-btn 的 title 为空字符串（openVolume 失败已清空 volumeTitle）
    const infoBtn = page.locator('[data-testid="reader-info-btn"]');
    await expect(infoBtn).toHaveAttribute('title', '', { timeout: 5000 });

    // 空态：totalPages 为 0，阅读区无任何图片渲染
    await expect(page.locator('[data-testid="reader-view"] img')).toHaveCount(0, { timeout: 3000 });
  });

  /**
   * 异常 - 导航条点击正常卷应正常跳转且无不可用提示
   * 场景：打开一个正常卷，导航条中点击另一正常卷卡片
   * 预期：URL 跳转到目标卷，无 volume-unavailable-tip
   * 覆盖：拦截只作用于失败卷，正常卷导航不受影响
   */
  test('异常 - 导航条点击正常卷应正常跳转且无不可用提示', async ({ request, page }) => {
    const items = await listVolumeRows(request);
    const goods = items.filter((v) => v.failed !== true && !v.display_title.startsWith('zzz_'));
    expect(goods.length).toBeGreaterThanOrEqual(2, '应至少有两个正常卷');
    const current = goods[0]!;
    const target = goods[1]!;

    await page.goto(`/read/${current.id}`);
    await page.waitForLoadState('networkidle');
    await expect(page.locator('[data-testid="reader-info-btn"]')).toHaveAttribute('title', /.+/, { timeout: 5000 });

    await page.mouse.move(0, 300);
    await expect(page.locator('[data-testid="volume-navigator"]')).toBeVisible({ timeout: 3000 });

    const targetCard = page.locator(
      `[data-testid="navigator-card"][data-volume-id="${target.id}"], [data-testid="navigator-card-selected"][data-volume-id="${target.id}"]`,
    );
    await targetCard.click();

    await expect(page).toHaveURL(new RegExp(`/read/${target.id}`), { timeout: 10000 });
    await expect(page.locator('[data-testid="volume-unavailable-tip"]')).not.toBeVisible({ timeout: 1000 });
  });

  /**
   * 异常 - 卷导航中失败卷应显示透明占位图且不发起缩略图请求
   * 场景：beforeAll 已触发 zzz_broken_image 的 THUMB 标记（failed=true）；
   *       打开排序紧邻失败卷之前的正常卷，鼠标移到左边缘打开卷导航
   * 预期：失败卷卡片的 img src 为 1x1 透明占位（data:image/gif），而非缩略图 URL；
   *       页面从未发出含该失败卷 id 的 /thumbnails/ 请求
   * 覆盖：VolumeNavigator failed 卷用 TRANSPARENT_IMG 占位（不发缩略图请求）
   */
  test('异常 - 卷导航中失败卷应显示透明占位图且不发起缩略图请求', async ({ request, page }) => {
    const items = await listVolumeRows(request);
    const broken = items.find((v) => v.failed === true);
    expect(broken, '应存在已标记失败的卷').toBeDefined();

    // 以失败卷的前一个卷为当前阅读卷（导航条按 mtime 排序，失败卷排最后且容量有限，
    // 只有窗口内相邻的卷才会渲染出卡片）
    const brokenIdx = items.findIndex((v) => v.id === broken!.id);
    const good = items[brokenIdx - 1];
    expect(good, '失败卷前应有正常卷可打开').toBeDefined();
    expect(good!.failed).toBe(false);

    // 监听页面内所有缩略图请求
    const thumbRequests: string[] = [];
    page.on('request', (req) => {
      if (req.url().includes('/thumbnails/')) thumbRequests.push(req.url());
    });

    await page.goto(`/read/${good!.id}`);
    await page.waitForLoadState('networkidle');
    await expect(page.locator('[data-testid="reader-info-btn"]')).toHaveAttribute('title', /.+/, { timeout: 5000 });

    // 鼠标移到左边缘打开导航条
    await page.mouse.move(0, 300);
    const navigator = page.locator('[data-testid="volume-navigator"]');
    await expect(navigator).toBeVisible({ timeout: 3000 });

    // 找到失败卷卡片（selected 与普通两种 testid 都可能命中）
    const failedCard = page.locator(
      `[data-testid="navigator-card"][data-volume-id="${broken!.id}"], [data-testid="navigator-card-selected"][data-volume-id="${broken!.id}"]`,
    );
    await expect(failedCard).toBeVisible({ timeout: 5000 });

    // 失败卷卡片图片为透明占位（data URL），而非缩略图 URL
    const src = await failedCard.locator('img').getAttribute('src');
    expect(src).toBe('data:image/gif;base64,R0lGODlhAQABAAAAACH5BAEKAAEALAAAAAABAAEAAAICTAEAOw==');

    // 从未发出失败卷 id 的缩略图请求
    const brokenThumbReq = thumbRequests.filter((u) => u.includes(`/volumes/${broken!.id}/thumbnails/`));
    expect(brokenThumbReq, '失败卷不应发出缩略图请求').toEqual([]);
  });
});

test.describe('Reader finished marker', () => {
  test.beforeAll(async ({ request }) => {
    await ensureSharedRoots(request);
  });

  async function readFinishedFlag(page: import('@playwright/test').Page, volId: number): Promise<boolean> {
    return page.evaluate((id) => {
      const saved = localStorage.getItem('jiance-progress');
      if (!saved) return false;
      const map = JSON.parse(saved);
      return map[String(id)]?.finished === true;
    }, volId);
  }

  /**
   * 正常 - row_fill 显示范围覆盖末页时该卷阅读记录标记 finished
   * 场景：打开卷 → 切到 row_fill（行显示，范围 > 1）→ 若首屏未覆盖末页则连续翻页直到最后一屏
   * 预期：localStorage jiance-progress 中该卷 finished === true
   * 覆盖：阅读器在写入本屏页范围时统一判定（range[1] >= totalPages - 1 → markFinished），
   *       行填充布局建屏与翻页两条路径
   */
  test('正常 - row_fill 显示范围覆盖末页时该卷阅读记录标记 finished', async ({ page }) => {
    const volId = await openFirstVolume(page);

    const displaySelect = page.locator('select').first();
    await displaySelect.selectOption('row_fill');
    await page.waitForTimeout(800);

    const pageLabel = page.locator('[data-testid="pager-label"]');
    await expect(pageLabel).toBeVisible({ timeout: 5000 });

    const currentUrl = page.url();
    // 连续翻页直到最后一屏：pager-label 为 "X-Y / N" 或 "X / N"（1-based），
    // 显示范围覆盖末页 ⟺ 1-based 末尾页号 >= 总页数（range[1] >= totalPages - 1 的等价形式）
    for (let i = 0; i < 6; i++) {
      const text = (await pageLabel.textContent()) || '';
      const m = text.match(/(\d+)(?:-(\d+))?\s*\/\s*(\d+)/);
      if (!m) break;
      const end = m[2] ? parseInt(m[2]!, 10) : parseInt(m[1]!, 10);
      const total = parseInt(m[3]!, 10);
      if (end >= total) break; // 已覆盖末页
      if (page.url() !== currentUrl) break; // 意外换卷保护，不继续翻页
      await page.keyboard.press('ArrowRight');
      await page.waitForTimeout(400);
    }

    // 等待 markFinished 的 localStorage 写入生效
    await page.waitForTimeout(200);
    expect(await readFinishedFlag(page, volId)).toBe(true);
  });

  /**
   * 异常 - 只读到中间页即离开时该卷阅读记录不标记 finished
   * 场景：single 模式打开卷 → ArrowRight 翻到中间页（显示范围未覆盖末页）→ Esc 关闭离开
   * 预期：jiance-progress 中该卷 finished 不为 true（记录存在但未标记）
   * 覆盖：中间屏不触发 markFinished（range[1] < totalPages - 1），关闭/离开不清除/写入 finished
   */
  test('异常 - 只读到中间页即离开时该卷阅读记录不标记 finished', async ({ page }) => {
    const volId = await openFirstVolume(page);

    const pageLabel = page.locator('[data-testid="pager-label"]');
    const initialText = (await pageLabel.textContent()) || '';
    const match = initialText.match(/(\d+)\s*\/\s*(\d+)/);
    expect(match).toBeTruthy();
    const totalPages = parseInt(match![2]!, 10);
    expect(totalPages).toBeGreaterThan(1);

    // 翻到第 2 页（中间页，显示范围 [1,1] 未覆盖末页）
    await page.keyboard.press('ArrowRight');
    await page.waitForTimeout(300);
    const afterText = (await pageLabel.textContent()) || '';
    expect(afterText).toMatch(/2\s*\/\s*\d+/);

    // 关闭阅读器离开
    await page.keyboard.press('Escape');
    await page.waitForLoadState('networkidle');

    expect(await readFinishedFlag(page, volId)).toBe(false);
  });
});

test.describe('Reader invalid volume & page boundary', () => {
  test.beforeAll(async ({ request }) => {
    await ensureSharedRoots(request);
  });

  /**
   * 异常 - 打开不存在的卷 ID 应显示空态且不崩溃
   * 场景：直接导航到 /read/999999（不存在的卷 id），openVolume 请求 404
   * 预期：阅读器空态（标题为空、无图片渲染、无页码），页面无 JS 错误
   * 覆盖：openVolume 失败路径清空标题/页码（volumeId 保留），页面不崩溃
   */
  test('异常 - 打开不存在的卷 ID 应显示空态且不崩溃', async ({ page }) => {
    const errors = collectPageErrors(page);

    await page.goto('/read/999999');
    await page.waitForLoadState('networkidle');

    // 标题为空、阅读区无任何图片渲染（卷信息加载失败的空态）
    await expect(page.locator('[data-testid="reader-info-btn"]')).toHaveAttribute('title', '', { timeout: 5000 });
    await expect(page.locator('[data-testid="reader-view"] img')).toHaveCount(0, { timeout: 3000 });
    expect(errors).toEqual([]);
  });

  /**
   * 正常 - 首页按 prev / 末页按 next 应停留在边界页
   * 场景：多页卷第 1 页按 ArrowLeft → 页码不变 + 边界提示；
   *       跳末页后按 ArrowRight → 页码不变 + 边界提示
   * 预期：页码不越界（首页不低于 1、末页不超过 N），边界提示出现
   * 覆盖：SingleMode 的 prevPage/nextPage（由 goToPage 派生）在边界返回 null +
   *       doPrevPage/doNextPage 边界一次性消息
   */
  test('正常 - 首页按 prev / 末页按 next 应停留在边界页', async ({ request, page }) => {
    const goods = await listGoodVolumes(request);
    const vol = goods[0];
    expect(vol, '应存在正常卷').toBeDefined();

    await page.goto(`/read/${vol!.id}`);
    await page.waitForLoadState('networkidle');
    await expect(page.locator('[data-testid="reader-info-btn"]')).toHaveAttribute('title', vol!.display_title, { timeout: 5000 });

    const pageLabel = page.locator('[data-testid="pager-label"]');
    await expect(pageLabel).toBeVisible({ timeout: 3000 });

    // 首页按 prev：页码不变（仍 1 / N）+ 边界提示（经阅读器消息窗口的一次性消息）
    await page.keyboard.press('ArrowLeft');
    await expect(pageLabel).toHaveText(/1\s*\/\s*\d+/, { timeout: 3000 });
    await expect(
      page
        .locator('[data-testid="reader-message"]')
        .filter({ hasText: '已到首页' })
        .locator('[data-testid="reader-message-text"]'),
    ).toHaveText('已到首页', { timeout: 3000 });

    // 跳末页
    const initialText = (await pageLabel.textContent()) || '';
    const match = initialText.match(/(\d+)\s*\/\s*(\d+)/);
    expect(match).toBeTruthy();
    const totalPages = parseInt(match![2]!, 10);
    await pageLabel.click();
    await page.locator('[data-testid="pager-input"]').fill(String(totalPages));
    await page.locator('[data-testid="pager-input"]').press('Enter');
    await expect(pageLabel).toHaveText(new RegExp(`${totalPages}\\s*/\\s*${totalPages}`), { timeout: 3000 });

    // 末页按 next：页码不变（仍 N / N）+ 边界提示（经阅读器消息窗口的一次性消息）
    await page.keyboard.press('ArrowRight');
    await expect(pageLabel).toHaveText(new RegExp(`${totalPages}\\s*/\\s*${totalPages}`), { timeout: 3000 });
    await expect(
      page
        .locator('[data-testid="reader-message"]')
        .filter({ hasText: '已到末页' })
        .locator('[data-testid="reader-message-text"]'),
    ).toHaveText('已到末页', { timeout: 3000 });
  });
});

test.describe('Page ready signal & volume switch race guard', () => {
  test.beforeAll(async ({ request }) => {
    await ensureSharedRoots(request);
  });

  /**
   * 正常 - 各显示模式页面就绪时应触发页面就绪信号
   * 场景：单页模式为代表——页面图片加载完成（SmartImage 状态暴露 data-kind）且可交互翻页
   * 预期：smart-image data-kind="static" 出现（加载完成），ArrowRight 翻页正常（交互可用）
   * 覆盖：SingleMode onLoad 链路（事实在实现中只经 SmartImage 状态与对象暴露，
   *       外部可观察效果 = 图片加载完成 + 页面可交互，经 SmartImage 状态暴露断言）
   */
  test('正常 - 各显示模式页面就绪时应触发页面就绪信号', async ({ page }) => {
    await page.goto('/');
    await page.waitForLoadState('networkidle');
    const cards = page.locator('[data-testid="volume-card"]');
    await cards.first().waitFor({ timeout: 10000 });
    await cards.first().dblclick();
    await page.waitForLoadState('networkidle');
    await expect(page.locator('[data-testid="reader-info-btn"]')).toHaveAttribute('title', /.+/, { timeout: 5000 });

    // 页面图片加载完成（fixtures 均为静态图 → data-kind="static"）
    const smartImage = page.locator('[data-testid="smart-image"][data-kind="static"]');
    await expect(smartImage.first()).toBeVisible({ timeout: 5000 });

    // 页面就绪后可交互：ArrowRight 翻页正常
    const pageLabel = page.locator('[data-testid="pager-label"]');
    await expect(pageLabel).toBeVisible({ timeout: 3000 });
    const text = (await pageLabel.textContent()) || '';
    const match = text.match(/(\d+)\s*\/\s*(\d+)/);
    expect(match).toBeTruthy();
    const totalPages = parseInt(match![2]!, 10);
    if (totalPages > 1) {
      await page.keyboard.press('ArrowRight');
      await expect(pageLabel).toHaveText(/2\s*\/\s*\d+/, { timeout: 3000 });
    }
  });

  /**
   * 异常 - 切卷后新卷信息未返回期间不应发出页码请求
   * 场景：打开卷 A 后按 ArrowDown 切到卷 B；route 延迟 B 的卷信息响应 3 秒
   * 预期：B 信息未返回期间（loading=true）无任何 /pages 请求；
   *       响应恢复后 B 正常加载并发出页码请求
   * 覆盖：openVolume 切卷即清空 totalPages + ReaderView loading 早退（不渲染 Mode → 零页码请求）
   */
  test('异常 - 切卷后新卷信息未返回期间不应发出页码请求', async ({ request, page }) => {
    // 全量列表（含 zzz_ 卷）：B 可能是任意真实邻居，不做过滤
    const listRes = await request.post(`${BASE_URL}/api/volumes`, { data: { per_page: 100 } });
    expect(listRes.ok()).toBeTruthy();
    const all = (await listRes.json()).items as Array<{ id: number; display_title: string; failed: boolean }>;
    const goods = all.filter((v) => !v.failed && !v.display_title.startsWith('zzz_'));
    expect(goods.length).toBeGreaterThanOrEqual(2, '至少两个正常卷用于切卷');
    const volA = goods[0]!;

    // 取 A 的下一卷（真实邻居）
    const nextRes = await request.post(`${BASE_URL}/api/volumes/${volA.id}/next`, { data: {} });
    expect(nextRes.ok()).toBeTruthy();
    const next = (await nextRes.json()) as { id: number };
    expect(next.id, '首卷应有下一卷').not.toBeNull();
    const volB = all.find((v) => v.id === next.id);
    expect(volB, '下一卷应在卷列表中').toBeDefined();

    // 打开卷 A
    await page.goto(`/read/${volA.id}`);
    await page.waitForLoadState('networkidle');
    await expect(page.locator('[data-testid="reader-info-btn"]')).toHaveAttribute('title', volA.display_title, { timeout: 5000 });
    await expect(page.locator('[data-testid="pager-label"]')).toBeVisible({ timeout: 3000 });

    // 延迟卷 B 的卷信息响应 3 秒（GET /volumes/B；其余请求正常放行）
    const restoreRoute = await routeTransientFailure(page, `**/api/volumes/${volB!.id}`, {
      delayMs: 3000,
      method: 'GET',
    });

    // 收集页码请求（切卷后）
    const pagesRequests: string[] = [];
    page.on('request', (req) => {
      if (/\/api\/volumes\/\d+\/pages\/\d+/.test(req.url())) pagesRequests.push(req.url());
    });

    // 按 ArrowDown 切到下一卷（volumeId 变化 → openVolume(B) → loading 期间不渲染 Mode）
    await page.keyboard.press('ArrowDown');
    await expect(page).toHaveURL(new RegExp(`/read/${volB!.id}`), { timeout: 5000 });

    // 卷 B 信息未返回期间：不应发出任何页码请求
    await page.waitForTimeout(1500);
    expect(pagesRequests.filter((u) => u.includes(`/volumes/${volB!.id}/pages/`))).toEqual([]);

    // 响应恢复后卷 B 正常加载（页码请求随后正常发出）
    await expect(page.locator('[data-testid="reader-info-btn"]')).toHaveAttribute('title', volB!.display_title, { timeout: 8000 });
    await expect(page.locator('[data-testid="pager-label"]')).toBeVisible({ timeout: 5000 });
    expect(pagesRequests.some((u) => u.includes(`/volumes/${volB!.id}/pages/`))).toBeTruthy();

    await restoreRoute();
  });
});

test.describe('Reader 末页翻页边界', () => {
  test.beforeAll(async ({ request }) => {
    await ensureSharedRoots(request);
  });

  async function fetchFirstTwoVolumes(request: import('@playwright/test').APIRequestContext) {
    const res = await request.post(`${BASE_URL}/api/volumes`, { data: {} });
    const json = await res.json();
    expect(json.items.length).toBeGreaterThan(1);
    return json.items as Array<{ id: number; display_title: string; page_count: number }>;
  }

  async function goToLastPage(page: import('@playwright/test').Page, totalPages: number) {
    const pageLabel = page.locator('[data-testid="pager-label"]');
    await expect(pageLabel).toBeVisible({ timeout: 3000 });
    await pageLabel.click();
    const input = page.locator('[data-testid="pager-input"]');
    await input.fill(String(totalPages));
    await input.press('Enter');
    await expect(pageLabel).toHaveText(new RegExp(`${totalPages}\\s*/\\s*${totalPages}`), { timeout: 3000 });
  }

  /**
   * 异常 - 末页连按两次下一页不会换卷
   * 场景：末页先按一次 ArrowRight，等待 700ms 再按一次
   * 预期：仍停留在原卷，URL 不变（末页只提示已到末页，不越卷）
   */
  test('异常 - 末页连按两次 ArrowRight 应停留在当前卷', async ({ request, page }) => {
    const [volA] = await fetchFirstTwoVolumes(request);

    await page.goto(`/read/${volA.id}`);
    await page.waitForLoadState('networkidle');
    await expect(page.locator('[data-testid="reader-info-btn"]')).toHaveAttribute('title', volA.display_title, { timeout: 5000 });

    await goToLastPage(page, volA.page_count);

    const urlBefore = page.url();
    await page.keyboard.press('ArrowRight');
    await page.waitForTimeout(700);
    await page.keyboard.press('ArrowRight');
    await page.waitForTimeout(300);

    expect(page.url()).toBe(urlBefore);
    await expect(page.locator('[data-testid="reader-info-btn"]')).toHaveAttribute('title', volA.display_title, { timeout: 3000 });
  });
});

test.describe('Reader volume boundary message', () => {
  test.beforeAll(async ({ request }) => {
    await ensureSharedRoots(request);
  });

  /**
   * 正常 - 在第一卷按上切卷应提示已到第一卷
   * 场景：取 mtime DESC 排序首个正常卷（列表排序第一个），确认其 prev 无邻居，
   *       打开后按 ArrowUp（goPrevVolume → ensurePrevVolume 仍无上一卷）
   * 预期：阅读器消息窗口出现「已到第一卷」（一次性消息）
   * 覆盖：goPrevVolume 边界分支 notifyBoundary(reader-volume-edge-start)
   */
  test('正常 - 在第一卷按上切卷应提示已到第一卷', async ({ request, page }) => {
    const goods = await listGoodVolumes(request, { requireNonEmpty: true });
    const first = goods[0]!;

    // 确认首卷：prev 邻居为 null（排序链头）
    const prevRes = await request.post(`${BASE_URL}/api/volumes/${first.id}/prev`, { data: {} });
    expect(prevRes.ok()).toBeTruthy();
    expect((await prevRes.json()).id).toBeNull();

    await page.goto(`/read/${first.id}`);
    await page.waitForLoadState('networkidle');
    await expect(page.locator('[data-testid="reader-info-btn"]')).toHaveAttribute('title', first.display_title, { timeout: 5000 });

    await page.keyboard.press('ArrowUp');

    await expect(
      page
        .locator('[data-testid="reader-message"]')
        .filter({ hasText: '已到第一卷' })
        .locator('[data-testid="reader-message-text"]'),
    ).toHaveText('已到第一卷', { timeout: 3000 });
  });

  /**
   * 正常 - 在最后一卷按下切卷应提示已到最后一卷
   * 场景：造私有末卷（2 页，私有尾带 mtime 排在全部共享卷之后，链尾经真实 API 自证），
   *       打开后按 ArrowDown（goNextVolume → ensureNextVolume 无下一卷）
   * 预期：阅读器消息窗口出现「已到最后一卷」（一次性消息）
   * 覆盖：goNextVolume 边界分支 notifyBoundary(reader-volume-edge-end)
   */
  test('正常 - 在最后一卷按下切卷应提示已到最后一卷', async ({ request, page }) => {
    const root = await createPrivateRoot(request, 'priv-reader__boundary-last-volume');
    root.addFolderVolume('last', { pages: 2 });
    await root.sync();
    const vol = await root.resolveVolume('last');
    await assertChainEdge(request, vol.id, 'next', '私有末卷');

    await page.goto(`/read/${vol.id}`);
    await page.waitForLoadState('networkidle');
    await expect(page.locator('[data-testid="reader-info-btn"]')).toHaveAttribute('title', vol.display_title, { timeout: 5000 });

    await page.keyboard.press('ArrowDown');

    await expect(
      page
        .locator('[data-testid="reader-message"]')
        .filter({ hasText: '已到最后一卷' })
        .locator('[data-testid="reader-message-text"]'),
    ).toHaveText('已到最后一卷', { timeout: 3000 });

    await cleanupPrivateRoot(request, root);
  });
});

test.describe('Reader info popup', () => {
  // 标签用例的临时库根：路径段「信息系列」由扫描自动生成 path 标签并关联其中卷；
  // 目录名 / 内部图片文件名均唯一，避免与既有卷同内容而被指纹去重折叠。
  // afterAll 删除库根（级联删卷），不让临时卷影响后续 spec 的列表/邻居链断言。
  const LABEL_ROOT = join(DATA_DIR, 'reader-info-label-root');
  const LABEL_SEG = '信息系列';
  const LABEL_VOL = 'reader_info_vol_01';
  let labelRootId: number | null = null;

  test.beforeAll(async ({ request }) => {
    await ensureSharedRoots(request);

    createUniqueFolderVolume(join(LABEL_ROOT, LABEL_SEG), LABEL_VOL, join(FIXTURES, 'sample-folder', 'page_001.png'));
    const create = await request.post(`${BASE_URL}/api/library-roots`, { data: { path: LABEL_ROOT } });
    expect(create.ok()).toBeTruthy();
    labelRootId = (await create.json()).id;
    const scan = await request.post(`${BASE_URL}/api/library-roots/scan`);
    expect(scan.ok()).toBeTruthy();
    await new Promise((r) => setTimeout(r, 2500));
  });

  test.afterAll(async ({ request }) => {
    if (labelRootId !== null) {
      await request.delete(`${BASE_URL}/api/library-roots/${labelRootId}`);
    }
  });

  /** 打开指定卷并等待加载完成（信息按钮 title 非空 + 页码标签可见） */
  async function openVolume(page: import('@playwright/test').Page, id: number) {
    await page.goto(`/read/${id}`);
    await page.waitForLoadState('networkidle');
    await expect(page.locator('[data-testid="reader-info-btn"]')).toHaveAttribute('title', /.+/, { timeout: 5000 });
    await expect(page.locator('[data-testid="pager-label"]')).toBeVisible({ timeout: 3000 });
  }

  /**
   * 点击信息图标打开浮窗（图标恒显示，不随卷信息可用性隐藏）
   * 预期：浮窗面板可见（条件渲染，关闭时从 DOM 移除）
   */
  async function openInfoPopup(page: import('@playwright/test').Page) {
    await page.locator('[data-testid="reader-info-btn"]').click();
    await expect(page.locator('[data-testid="reader-info-popup"]')).toBeVisible({ timeout: 3000 });
  }

  /**
   * 正常 - 打开浮窗应显示完整卷信息且位于状态栏正上方
   * 场景：打开一个多页正常卷 → 点击信息图标
   * 预期：浮窗可见且完整标题（reader-title）、来源路径、类型中文文案、总页数与卷数据一致；
   *       浮窗底边不越过状态栏上缘（状态栏正上方）且完整在视口内
   * 覆盖：图标开浮窗 + 完整卷信息渲染（标题不截断）/ 浮窗定位与视口内约束
   */
  test('正常 - 打开浮窗应显示完整卷信息且位于状态栏正上方', async ({ request, page }) => {
    const vol = pickGoodVolume(await listVolumeRows(request), { minPages: 2, excludeTitles: [LABEL_VOL] });
    expect(vol, '应存在多页正常卷').toBeDefined();

    await openVolume(page, vol!.id);

    const statusBox = await page.locator('[data-testid="status-bar"]').boundingBox();
    expect(statusBox).toBeTruthy();

    await openInfoPopup(page);

    // 完整标题（原状态栏常显标题已迁移至浮窗内，不截断可换行）
    await expect(page.locator('[data-testid="reader-title"]')).toHaveText(vol!.display_title);
    // 来源路径（normalizeDisplayPath 格式化：Linux 路径逐字一致）
    await expect(page.locator('[data-testid="reader-info-path"]')).toHaveText(vol!.source_path);
    // 卷类型中文文案
    const kindLabels: Record<string, string> = { folder: '文件夹', zip: 'ZIP 压缩包', '7z': '7Z 压缩包' };
    await expect(page.locator('[data-testid="reader-info-kind"]'))
      .toHaveText(kindLabels[vol!.source_kind] ?? vol!.source_kind);
    // 总页数
    await expect(page.locator('[data-testid="reader-info-pages"]')).toHaveText(String(vol!.page_count));
    // 无标签时隐藏标签区块（fixtures 卷无任何标签）
    await expect(page.locator('[data-testid="reader-info-labels"]')).toHaveCount(0);

    // 浮窗底边 ≤ 状态栏上缘（紧贴状态栏上缘之上展开，不遮挡状态栏控件）
    const popupBox = (await page.locator('[data-testid="reader-info-popup"]').boundingBox())!;
    expect(popupBox.y + popupBox.height).toBeLessThanOrEqual(statusBox!.y);
    // 完整在视口内
    const viewport = page.viewportSize()!;
    expect(popupBox.x).toBeGreaterThanOrEqual(0);
    expect(popupBox.y).toBeGreaterThanOrEqual(0);
    expect(popupBox.x + popupBox.width).toBeLessThanOrEqual(viewport.width);
    expect(popupBox.y + popupBox.height).toBeLessThanOrEqual(viewport.height);
  });

  /**
   * 正常 - 浮窗应显示卷的路径标签且标签仅展示不可点击
   * 场景：临时库根下构造带 path 标签「信息系列」的卷，扫描后打开该卷并点击信息图标
   * 预期：浮窗内出现对应标签 chip（名称含「信息系列」），且不是按钮（无点击语义）
   * 覆盖：卷标签渲染（名称 + 类型颜色标识）+ 扫描自动生成的 path 标签关联
   */
  test('正常 - 浮窗应显示卷的路径标签', async ({ request, page }) => {
    const vol = (await listVolumeRows(request)).find((v) => v.display_title === LABEL_VOL);
    expect(vol, `临时库根中的卷 ${LABEL_VOL} 应已入库`).toBeDefined();

    await openVolume(page, vol!.id);
    await openInfoPopup(page);

    await expect(page.locator('[data-testid="reader-info-label"]').filter({ hasText: LABEL_SEG }))
      .toHaveCount(1, { timeout: 3000 });
    // 仅展示不可点击：浮窗内不存在对应标签名的按钮
    await expect(page.getByRole('button', { name: new RegExp(LABEL_SEG) })).toHaveCount(0);
  });

  /**
   * 正常 - 切换卷后再次打开浮窗应显示新卷信息
   * 场景：打开卷 A → ArrowDown 切到相邻卷 B（等 B 标题落位）→ 点击信息图标
   * 预期：浮窗内为新卷标题与页数，不含旧卷信息
   * 覆盖：store 卷信息随切卷更新 → 浮窗渲染链路
   */
  test('正常 - 切换卷后再次打开浮窗应显示新卷信息', async ({ request, page }) => {
    const vols = await listVolumeRows(request);
    const volA = pickGoodVolume(vols, { minPages: 2, excludeTitles: [LABEL_VOL] });
    expect(volA, '应存在多页正常卷').toBeDefined();

    // 以 A 的真实下一卷为 B（列表排序链与 ArrowDown 换卷口径一致）
    const nextRes = await request.post(`${BASE_URL}/api/volumes/${volA!.id}/next`, { data: {} });
    expect(nextRes.ok()).toBeTruthy();
    const nextId = (await nextRes.json()).id as number | null;
    expect(nextId, '卷 A 应有下一卷').not.toBeNull();
    const volB = vols.find((v) => v.id === nextId);
    expect(volB, '下一卷应在卷列表中').toBeDefined();

    await openVolume(page, volA!.id);
    await page.keyboard.press('ArrowDown');
    await expect(page.locator('[data-testid="reader-info-btn"]'))
      .toHaveAttribute('title', volB!.display_title, { timeout: 8000 });

    await openInfoPopup(page);
    await expect(page.locator('[data-testid="reader-title"]')).toHaveText(volB!.display_title);
    await expect(page.locator('[data-testid="reader-info-pages"]')).toHaveText(String(volB!.page_count));
    await expect(page.locator('[data-testid="reader-title"]')).not.toHaveText(volA!.display_title);
  });

  /**
   * 正常 - 点击浮窗外部应关闭浮窗且点击不穿透到下层控件
   * 场景：打开浮窗 → 在「下一页」按钮所在坐标点击（命中的是全屏遮罩）
   * 预期：浮窗关闭且页码不变（点击被遮罩消费，未落到翻页按钮）
   * 覆盖：全屏遮罩外部点击关闭 + 不穿透（沿用既有弹层遮罩口径）
   */
  test('正常 - 点击浮窗外部应关闭且不穿透到下层翻页按钮', async ({ request, page }) => {
    const vol = pickGoodVolume(await listVolumeRows(request), { minPages: 2, excludeTitles: [LABEL_VOL] });
    expect(vol, '应存在多页正常卷').toBeDefined();

    await openVolume(page, vol!.id);
    await openInfoPopup(page);

    const pageLabel = page.locator('[data-testid="pager-label"]');
    const before = await pageLabel.textContent();
    const nextBox = (await page.locator('[data-testid="pager-next"]').boundingBox())!;
    await page.mouse.click(nextBox.x + nextBox.width / 2, nextBox.y + nextBox.height / 2);

    await expect(page.locator('[data-testid="reader-info-popup"]')).toHaveCount(0, { timeout: 3000 });
    await expect(pageLabel).toHaveText(before!);
  });

  /**
   * 正常 - 点击浮窗内部应保持打开
   * 场景：打开浮窗 → 依次点击浮窗内标题与来源路径文本
   * 预期：浮窗保持可见（内部点击不关闭）
   */
  test('正常 - 点击浮窗内部应保持打开', async ({ request, page }) => {
    const vol = pickGoodVolume(await listVolumeRows(request), { excludeTitles: [LABEL_VOL] });
    expect(vol, '应存在正常卷').toBeDefined();

    await openVolume(page, vol!.id);
    await openInfoPopup(page);

    await page.locator('[data-testid="reader-title"]').click();
    await expect(page.locator('[data-testid="reader-info-popup"]')).toBeVisible();
    await page.locator('[data-testid="reader-info-path"]').click();
    await expect(page.locator('[data-testid="reader-info-popup"]')).toBeVisible();
  });

  /**
   * 正常 - 浮窗打开时按 Esc 应只关闭浮窗、不返回画廊
   * 场景：打开浮窗 → Esc
   * 预期：浮窗关闭，仍在阅读器（URL 保持 /read/:id）
   * 覆盖：浮窗打开期间 modal 上下文（Esc → 取消关闭浮窗，不触发阅读器返回）
   */
  test('正常 - 浮窗打开时按 Esc 应只关闭浮窗且不返回画廊', async ({ request, page }) => {
    const vol = pickGoodVolume(await listVolumeRows(request), { excludeTitles: [LABEL_VOL] });
    expect(vol, '应存在正常卷').toBeDefined();

    await openVolume(page, vol!.id);
    await openInfoPopup(page);

    await page.keyboard.press('Escape');
    await expect(page.locator('[data-testid="reader-info-popup"]')).toHaveCount(0, { timeout: 3000 });
    await expect(page).toHaveURL(new RegExp(`/read/${vol!.id}`));
    await expect(page.locator('[data-testid="status-bar"]')).toBeVisible();
  });

  /**
   * 正常 - 浮窗打开后再次点击信息图标应关闭且不重新打开
   * 场景：打开浮窗 → 在信息图标所在坐标点击（遮罩覆盖状态栏区域，该点击属外部点击）
   * 预期：浮窗关闭并保持关闭（点击不穿透到图标再次打开）
   * 覆盖：状态栏区域外部点击关闭 + 关闭后不被穿透点击重新打开
   */
  test('正常 - 浮窗打开后再次点击信息图标应关闭', async ({ request, page }) => {
    const vol = pickGoodVolume(await listVolumeRows(request), { excludeTitles: [LABEL_VOL] });
    expect(vol, '应存在正常卷').toBeDefined();

    await openVolume(page, vol!.id);
    await openInfoPopup(page);

    const btnBox = (await page.locator('[data-testid="reader-info-btn"]').boundingBox())!;
    await page.mouse.click(btnBox.x + btnBox.width / 2, btnBox.y + btnBox.height / 2);

    await expect(page.locator('[data-testid="reader-info-popup"]')).toHaveCount(0, { timeout: 3000 });
    // 再等一拍确认未被穿透点击重新打开
    await page.waitForTimeout(200);
    await expect(page.locator('[data-testid="reader-info-popup"]')).toHaveCount(0);
  });

  /**
   * 异常 - 卷信息不可用时浮窗字段应显示占位且图标不隐藏
   * 场景：直达已标记失败的卷（打开失败 → 卷信息为空）→ 点击信息图标
   * 预期：图标仍显示（title 为空串）；浮窗可见，标题/来源/类型/页数均为「—」占位、
   *       无标签区块（失败卷不残留旧卷信息）
   * 覆盖：volumeInfo 为 null 的兜底渲染 + 图标恒显示
   */
  test('异常 - 卷信息不可用时浮窗应显示占位且图标不隐藏', async ({ request, page }) => {
    // 自建失败标记前提：请求 zzz_broken_image 缩略图触发 THUMB 标记
    const brokenSource = (await listVolumeRows(request)).find((v) => v.display_title === 'zzz_broken_image');
    expect(brokenSource, '应存在 zzz_broken_image 卷').toBeDefined();
    await request.get(`${BASE_URL}/api/volumes/${brokenSource!.id}/thumbnails/0`);

    const broken = (await listVolumeRows(request)).find((v) => v.failed);
    expect(broken, '应存在已标记失败的卷').toBeDefined();

    await page.goto(`/read/${broken!.id}`);
    await page.waitForLoadState('networkidle');

    const infoBtn = page.locator('[data-testid="reader-info-btn"]');
    await expect(infoBtn).toBeVisible();
    await expect(infoBtn).toHaveAttribute('title', '', { timeout: 5000 });

    await openInfoPopup(page);
    await expect(page.locator('[data-testid="reader-title"]')).toHaveText('—');
    await expect(page.locator('[data-testid="reader-info-path"]')).toHaveText('—');
    await expect(page.locator('[data-testid="reader-info-kind"]')).toHaveText('—');
    await expect(page.locator('[data-testid="reader-info-pages"]')).toHaveText('—');
    await expect(page.locator('[data-testid="reader-info-labels"]')).toHaveCount(0);
  });

  /**
   * 异常 - 浮窗打开时状态栏布局应保持不变
   * 场景：记录状态栏 boundingBox → 打开浮窗 → 再记录；断言状态栏位置与尺寸不变。
   * 浮窗经 portal 渲染到 document.body：全屏遮罩走模态层（--z-modal），
   * 必须脱离状态栏（.status）DOM 树——.status 的 z-index（--z-chrome）自建层叠
   * 上下文，在其内渲染会把遮罩钳在控件层的层叠位置、到不了模态层的全局层级；
   * 断言浮窗不在状态栏子树内、遮罩为 fixed inset:0 覆盖整个视口。
   */
  test('异常 - 浮窗打开时状态栏布局应保持不变', async ({ request, page }) => {
    const vol = pickGoodVolume(await listVolumeRows(request), { excludeTitles: [LABEL_VOL] });
    expect(vol, '应存在正常卷').toBeDefined();

    await openVolume(page, vol!.id);

    const statusBar = page.locator('[data-testid="status-bar"]');
    const before = (await statusBar.boundingBox())!;
    expect(before).toBeTruthy();

    await openInfoPopup(page);

    const after = (await statusBar.boundingBox())!;
    expect(after.x).toBeCloseTo(before.x, 0);
    expect(after.y).toBeCloseTo(before.y, 0);
    expect(after.width).toBeCloseTo(before.width, 0);
    expect(after.height).toBeCloseTo(before.height, 0);

    // 浮窗不出现在状态栏 DOM 子树内（不被裁剪 / 不参与状态栏 flex 布局的证据）
    const nestedInStatusBar = await page.evaluate(() => {
      const status = document.querySelector('[data-testid="status-bar"]');
      const popup = document.querySelector('[data-testid="reader-info-popup"]');
      return status !== null && popup !== null && status.contains(popup);
    });
    expect(nestedInStatusBar).toBe(false);

    // 遮罩覆盖整个视口（fixed inset:0；与跳页弹窗遮罩同一回归口径）
    const viewport = page.viewportSize()!;
    const backdropBox = (await page.locator('[data-testid="reader-info-backdrop"]').boundingBox())!;
    expect(backdropBox.x).toBeCloseTo(0, 0);
    expect(backdropBox.y).toBeCloseTo(0, 0);
    expect(backdropBox.width).toBeCloseTo(viewport.width, 0);
    expect(backdropBox.height).toBeCloseTo(viewport.height, 0);
  });
});

test.describe('换屏后的新屏对象与译文覆盖', () => {
  test.beforeAll(async ({ request }) => {
    await ensureSharedRoots(request);
  });

  /** 识别桩响应的覆盖区域（图片像素坐标） */
  const REGION_POLYGON = [
    [10, 10],
    [120, 10],
    [120, 40],
    [10, 40],
  ];

  /**
   * 正常 - scroll 翻页后窗口内不应残留冻结的图片对象
   * 场景：共享 3 页卷切到 scroll（窗口内 3 个槽位都在渲染）→ ArrowRight 翻到第 2 页
   * 预期：翻页完成后 reader-view 内不存在 data-frozen="true" 的图片对象——原中心页变成侧槽后
   *       同样被解冻（新屏对象与旧实例统一解冻，解冻幂等）
   * 覆盖：换屏流程的「新对象统一解冻」步骤覆盖到「旧实例被新屏复用」的情形
   */
  test('正常 - scroll 翻页后窗口内不应残留冻结的图片对象', async ({ page }) => {
    await openFirstVolume(page);

    await page.locator('select').first().selectOption('scroll');
    const frozenImages = page.locator('[data-testid="reader-view"] [data-testid="smart-image"][data-frozen="true"]');
    await expect(page.locator('[data-testid="scroll-center-cell"]')).toBeVisible({ timeout: 5000 });
    await expect(frozenImages).toHaveCount(0);

    const pageLabel = page.locator('[data-testid="pager-label"]');
    await expect(pageLabel).toHaveText(/^1\s*\/\s*\d+$/, { timeout: 5000 });

    await page.keyboard.press('ArrowRight');
    await expect(pageLabel).toHaveText(/^2\s*\/\s*\d+$/, { timeout: 5000 });
    // 翻页完成后不得有残留冻结：原中心页（现为侧槽）与新中心页都已解冻
    await expect(frozenImages).toHaveCount(0);
    await expect(page.locator('[data-testid="smart-image"]')).not.toHaveCount(0);
  });

  /**
   * 正常 - 翻页后译文覆盖层应按新页范围重新渲染
   * 场景：开启自动翻译（识别 / 翻译走网络拦截桩）后切到双页模式，本屏两页各一张覆盖层；
   *       ArrowRight 翻到末屏（第 3 页只剩一页）
   * 预期：翻页后覆盖层数量按新页范围变为 1（本屏只有 1 页），覆盖内容为新页译文，
   *       上一屏两页的译文都不再出现——覆盖层按新屏范围重算重绘，不是旧页残留
   * 覆盖：换屏流程的「译文覆盖按新页范围重渲染」步骤（新页范围的覆盖层按新屏产出）
   */
  test('正常 - 翻页后译文覆盖层应按新页范围重新渲染', async ({ page }) => {
    let recognitionCalls = 0;
    await page.route('**/api/recognition', (route) => {
      recognitionCalls += 1;
      return route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({
          units: [{ polygons: [REGION_POLYGON], direction: 'horizontal', text: `原文${recognitionCalls}` }],
          language: 'ja',
        }),
      });
    });
    await page.route('**/api/translation', (route) => {
      const body = route.request().postDataJSON() as { texts: string[] };
      return route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify(body.texts.map((text) => `译:${text}`)),
      });
    });

    await openFirstVolume(page);
    await page.locator('[data-testid="translate-toggle"]').click();
    await page.locator('select').first().selectOption('double');

    const layers = page.locator('[data-testid="translation-layer"]');
    const boxes = page.locator('[data-testid="translation-box"]');
    // 本屏两页：两页各一张覆盖层，各自出译文
    await expect(layers).toHaveCount(2, { timeout: 10000 });
    await expect(boxes).toHaveCount(2, { timeout: 5000 });
    const beforeTexts = (await boxes.allTextContents()).sort();

    await page.keyboard.press('ArrowRight');
    await expect(page.locator('[data-testid="pager-label"]')).toHaveText(/^3\s*\/\s*3$/, { timeout: 5000 });

    // 新屏范围只有 1 页：覆盖层数量随范围变化，内容为新页译文，旧页译文不再出现
    await expect(layers).toHaveCount(1, { timeout: 5000 });
    await expect(boxes).toHaveCount(1, { timeout: 5000 });
    const afterTexts = await boxes.allTextContents();
    for (const oldText of beforeTexts) expect(afterTexts).not.toContain(oldText);
    expect(afterTexts[0]).toBe('译:原文3');
  });
});

test.describe('阅读器单一在途操作（忙时丢弃）', () => {
  const ROOT_NAME = 'priv-reader__busy-operations';
  const VOLUME_TITLE = 'busy_pages';
  const PAGE_COUNT = 30;

  let ctx: APIRequestContext;
  let root: PrivateRoot;

  test.beforeAll(async ({ playwright }) => {
    ctx = await playwright.request.newContext({ baseURL: BASE_URL });
    await ensureSharedRoots(ctx);
    root = await createPrivateRoot(ctx, ROOT_NAME);
    root.addFolderVolume(VOLUME_TITLE, { pages: PAGE_COUNT });
    await root.sync();
  });

  test.afterAll(async () => {
    await cleanupPrivateRoot(ctx, root);
    await cleanupAllPrivateRoots(ctx);
    await assertNoStrayRoots(ctx);
    await ctx.dispose();
  });

  /** 页码标签的 0-based 屏范围（标签形如 `a-b / N` 或 `a / N`） */
  async function readRange(page: Page): Promise<{ start: number; end: number }> {
    const text = (await page.locator('[data-testid="pager-label"]').innerText()).trim();
    const m = text.match(/^(\d+)(?:-(\d+))?\s*\/\s*(\d+)$/);
    if (!m) throw new Error(`页码标签格式不符：${text}`);
    return { start: Number(m[1]) - 1, end: (m[2] ? Number(m[2]) : Number(m[1])) - 1 };
  }

  /** 打开私有长卷（single 模式），等页码标签就绪 */
  async function openHoldVolume(page: Page): Promise<void> {
    await page.setViewportSize({ width: 1280, height: 720 });
    const vol = await root.resolveVolume(VOLUME_TITLE);
    await page.goto(`/read/${vol.id}`);
    await page.waitForLoadState('networkidle');
    await expect(page.locator('[data-testid="reader-info-btn"]')).toHaveAttribute('title', VOLUME_TITLE, {
      timeout: 5000,
    });
    await expect(page.locator('[data-testid="pager-label"]')).toHaveText(new RegExp(`/ ${PAGE_COUNT}$`), {
      timeout: 10000,
    });
  }

  /** 切到指定显示模式，并等该模式的本屏渲染落地（`readySelector` 为该模式的可见锚点） */
  async function switchDisplayMode(page: Page, mode: string, readySelector: string): Promise<void> {
    await page.locator('select').first().selectOption(mode);
    await expect(page.locator('select').first()).toHaveValue(mode, { timeout: 10000 });
    await expect(page.locator(readySelector).first()).toBeVisible({ timeout: 15000 });
  }

  /** 下一次批量取页请求已发出的等待器（换屏在途的确定性信号） */
  function waitBatchRequest(page: Page) {
    return page.waitForRequest(
      (r) => r.method() === 'POST' && new URL(r.url()).pathname.endsWith('/pages'),
      { timeout: 10000 },
    );
  }

  /**
   * 正常 - 横向连页模式下按住方向键松手后应该停止翻屏
   * 场景：横向连页（scroll）模式打开 30 页私有卷，按住 ArrowRight 模拟系统按键重复
   *       （首次 keydown + 29 次 autoRepeat keydown，间隔 50ms），随后松手
   * 预期：按住期间照常逐屏推进（在途换屏不被丢弃、跑完即推进）；松手后最多再完成 1 屏
   *       （松手时在途的那一屏），随后页码不再变化——忙时到达的触发不排队、不补做
   * 覆盖：单一在途操作 + 忙时丢弃（松手后不重放积压的触发，即「松手即停」）
   */
  test('正常 - 横向连页模式下按住方向键松手后应该停止翻屏', async ({ page }) => {
    await openHoldVolume(page);
    await switchDisplayMode(page, 'scroll', '[data-testid="scroll-center-cell"]');
    expect((await readRange(page)).start).toBe(0);

    // 按住方向键：首次 keydown + 29 次自动重复（同一键重复 down = autoRepeat keydown）
    await page.keyboard.down('ArrowRight');
    for (let i = 0; i < 29; i++) {
      await page.waitForTimeout(50);
      await page.keyboard.down('ArrowRight');
    }
    // 松手前记下当时页码：松手后不应继续翻屏（除当时在途那一屏）
    const releasedAt = (await readRange(page)).start;
    await page.keyboard.up('ArrowRight');

    // 按住期间确实在逐屏推进（重复触发没有把阅读器卡住、也不是全部被丢弃）
    expect(releasedAt, '按住期间应至少推进 2 屏').toBeGreaterThanOrEqual(2);

    // 松手后最多再完成 1 屏，随后页码稳定（旧行为：积压的触发会继续翻 20+ 屏）
    await page.waitForTimeout(1200);
    const settled = (await readRange(page)).start;
    expect(settled - releasedAt, `松手后新增换屏应 ≤ 1 屏（实际 ${settled - releasedAt} 屏）`).toBeLessThanOrEqual(1);
    await page.waitForTimeout(600);
    expect((await readRange(page)).start, '松手后页码应稳定不再变化').toBe(settled);
  });

  /**
   * 正常 - 换屏在途时状态栏切换显示模式与点击翻页按钮应该都不生效
   * 场景：行填充模式下批量取页延迟 2.5s 放行；按 ArrowRight 发起翻页（批量取页在途），
   *       随即在状态栏选单页模式并点「下一页」按钮
   * 预期：两个入口都被丢弃——在途换屏照常跑完且只推进一屏；模式值仍是 row_fill、页面仍是
   *       行填充的按行页面；页码停在在途那一屏，不再变化（两个点击都未在操作结束后重放）
   * 覆盖：状态栏入口（切显示模式 / 翻页按钮）在换屏在途时被丢弃
   */
  test('正常 - 换屏在途时状态栏切显示模式与点击翻页按钮应该都不生效', async ({ page }) => {
    // 下一屏必有一页未缓存：批量取页每块 1 页（隐藏设置），换屏在途的批量请求才必然发生
    await page.goto('/');
    await page.waitForLoadState('networkidle');
    await seedSettings(page, { 'row_fill.batch_size': '1' }, { merge: true });
    await openHoldVolume(page);
    await switchDisplayMode(page, 'row_fill', '[data-testid="row-fill-page"]');
    const before = await readRange(page);

    const restore = await routeTransientFailure(page, '**/api/volumes/*/pages*', { delayMs: 2500 });
    const batchStarted = waitBatchRequest(page);
    await page.keyboard.press('ArrowRight');
    await batchStarted;

    // 忙时：状态栏切显示模式 → 被丢弃；点「下一页」按钮 → 被丢弃
    await page.locator('select').first().selectOption('single');
    await page.locator('[data-testid="pager-next"]').click();
    expect((await readRange(page)).start, '在途换屏未完成前页码不应推进').toBe(before.start);

    await restore();
    // 在途换屏照常跑完：只推进一屏（两个被丢弃的入口都没有再推进）
    await expect
      .poll(async () => (await readRange(page)).start, { timeout: 15000 })
      .toBe(before.end + 1);
    // 模式不变：仍是 row_fill，页面仍是行填充的按行页面（没有进入单页模式）
    await expect(page.locator('select').first()).toHaveValue('row_fill', { timeout: 5000 });
    await expect(page.locator('[data-testid="row-fill-page"]').first()).toBeVisible({ timeout: 5000 });
    // 不重放：页码停在在途那一屏
    await page.waitForTimeout(1000);
    expect((await readRange(page)).start, '被丢弃的触发不应在操作结束后重放').toBe(before.end + 1);
  });

  /**
   * 正常 - 换屏在途时确认卷导航浮窗应该不导航且浮窗保留
   * 场景：行填充模式下批量取页延迟 3s 放行；按 ArrowRight 发起翻页（批量取页在途），鼠标移到
   *       左边缘打开卷导航浮窗并点击相邻卷卡片；在途换屏结束后再次点击同一卡片
   * 预期：忙时的确认被丢弃——地址仍是当前卷、浮窗仍在（可再点）；换屏结束后同一卡片点击照常跳转
   * 覆盖：导航浮窗确认（点击卡片与 Enter 共用入口）在换屏在途时不导航、不关浮窗
   */
  test('正常 - 换屏在途时确认卷导航浮窗应该不导航且浮窗保留', async ({ page }) => {
    // 下一屏必有一页未缓存：批量取页每块 1 页（隐藏设置），换屏在途的批量请求才必然发生
    await page.goto('/');
    await page.waitForLoadState('networkidle');
    await seedSettings(page, { 'row_fill.batch_size': '1' }, { merge: true });
    await openHoldVolume(page);
    await switchDisplayMode(page, 'row_fill', '[data-testid="row-fill-page"]');
    const before = await readRange(page);
    const currentUrl = page.url();

    const restore = await routeTransientFailure(page, '**/api/volumes/*/pages*', { delayMs: 3000 });
    const batchStarted = waitBatchRequest(page);
    await page.keyboard.press('ArrowRight');
    await batchStarted;

    // 忙时打开浮窗并确认相邻卷（跳过失败卷卡片）：本次确认被丢弃
    await page.mouse.move(0, 300);
    const navigator = page.locator('[data-testid="volume-navigator"]');
    await expect(navigator).toBeVisible({ timeout: 5000 });
    const targetCard = page
      .locator('[data-testid="navigator-card"]')
      .filter({ hasNot: page.getByTestId('volume-failed-badge') })
      .first();
    await expect(targetCard).toHaveCount(1, { timeout: 10000 });
    await targetCard.click();

    await expect(navigator, '忙时的确认不关闭浮窗').toBeVisible();
    expect(page.url(), '忙时的确认不导航').toBe(currentUrl);

    // 在途换屏跑完（页面推进一屏）后浮窗仍在且可再点：同一卡片第二次点击照常跳转
    await restore();
    await expect
      .poll(async () => (await readRange(page)).start, { timeout: 15000 })
      .toBe(before.end + 1);
    await expect(navigator).toBeVisible();
    await targetCard.click();
    await expect(page, '换屏结束后确认应照常跳转').not.toHaveURL(currentUrl, { timeout: 10000 });
  });
});
