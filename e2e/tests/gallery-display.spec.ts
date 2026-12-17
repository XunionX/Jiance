/**
 * Copyright 2026 Arayuz
 * SPDX-License-Identifier: AGPL-3.0-only
 */

/**
 * 画廊显示模式 e2e
 *
 * 覆盖功能域：画廊显示模式
 *
 * 关键点：
 * - 悬浮预览（Card Preview Hover）/ 键盘帮助 / 跳页弹窗
 * - 失败卷在画廊的拦截与「不可用」徽章；已读完卷的角标标识
 * - 选择器一律用 data-testid / 语义化 aria-label 定位，禁 class*= 模糊匹配（项目 skill project-rules §1.2）
 * - 前置：共享组根由 `ensureSharedRoots` 自愈注册；改数据用例只在私有根内构造数据（用完删根）
 */
import {
  test,
  expect,
  ensureSharedRoots,
  assertNoStrayRoots,
  createPrivateRoot,
  cleanupPrivateRoot,
  resolveSharedVolume,
  pickSharedVolume,
  seedSettings,
  seedProgress,
  BASE_URL,
  type APIRequestContext,
  type PrivateRoot,
} from '../fixtures';

// 共享数据基线自愈：任何前序用例删光库根后，本文件用例开始前重建共享组根
test.beforeAll(async ({ request }) => {
  await ensureSharedRoots(request);
});

// 独占库根以便对浮窗位置做确定性断言（其它用例各自注册与清理自己的私有根，workers=1 串行）。
// 私有根在 beforeAll 建：test 内的 request 夹具不可跨 test 复用，故用独立请求上下文。
test.describe('Card Preview Hover', () => {
  let ctx: APIRequestContext;
  let hoverPriv: PrivateRoot;

  test.beforeAll(async ({ playwright }) => {
    ctx = await playwright.request.newContext({ baseURL: BASE_URL });
    hoverPriv = await createPrivateRoot(ctx, 'priv-gallery__card-preview');
    hoverPriv.addFolderVolume('vol-a');
    hoverPriv.addFolderVolume('vol-b');
    await hoverPriv.sync();
  });

  test.afterAll(async () => {
    await cleanupPrivateRoot(ctx, hoverPriv);
    await assertNoStrayRoots(ctx);
    await ctx.dispose();
  });

  /**
   * 正常 - 鼠标在卡片与浮窗之间移动时浮窗保持原位
   * 场景：鼠标进入首张卡片触发浮窗，移入浮窗后再移回同一张卡片
   * 预期：浮窗不关闭，且位置与最初打开时一致
   * 覆盖：CoverGrid 范围检测 hover 状态机、CardPreview 定位
   */
  test('正常 - 浮窗在卡片与预览弹窗间切换时不移动', async ({ page }) => {
    await page.goto('/');
    await page.waitForLoadState('networkidle');

    const cards = page.locator('[data-testid="volume-card"]');
    await cards.first().waitFor({ timeout: 10000 });

    await seedSettings(page, { 'gallery.hover_delay': '500' });
    await page.reload();
    await page.waitForLoadState('networkidle');
    await cards.first().waitFor({ timeout: 10000 });

    const firstCard = await cards.first().boundingBox();
    expect(firstCard).not.toBeNull();
    const cardCenter = {
      x: firstCard!.x + firstCard!.width / 2,
      y: firstCard!.y + firstCard!.height / 2,
    };

    await page.mouse.move(cardCenter.x, cardCenter.y);

    const popup = page.locator('[data-testid="card-preview"]');
    await popup.waitFor({ state: 'visible', timeout: 5000 });
    const posBefore = await popup.boundingBox();
    expect(posBefore).not.toBeNull();

    const popupBox = await popup.boundingBox();
    expect(popupBox).not.toBeNull();
    await page.mouse.move(popupBox!.x + popupBox!.width / 2, popupBox!.y + popupBox!.height / 2);
    await page.waitForTimeout(100);

    await page.mouse.move(cardCenter.x, cardCenter.y);
    await page.waitForTimeout(100);

    const posAfter = await popup.boundingBox();
    expect(posAfter).not.toBeNull();
    expect(posAfter!.x).toBe(posBefore!.x);
    expect(posAfter!.y).toBe(posBefore!.y);

    await page.mouse.move(200, 600);

    await page.mouse.move(1240, 100);
    await expect(popup).not.toBeVisible({ timeout: 2000 });
  });

  /**
   * 异常 - 快速划过卡片时不应打开浮窗
   * 场景：鼠标快速从一张卡片移动到另一张卡片，停留时间短于 hover_delay
   * 预期：浮窗不会打开
   * 覆盖：hover 计时器在切换目标时被正确取消
   */
  test('异常 - 快速划过卡片不打开浮窗', async ({ page }) => {
    await page.goto('/');
    await page.waitForLoadState('networkidle');

    const cards = page.locator('[data-testid="volume-card"]');
    await cards.first().waitFor({ timeout: 10000 });

    await seedSettings(page, { 'gallery.hover_delay': '1000' });
    await page.reload();
    await page.waitForLoadState('networkidle');
    await cards.first().waitFor({ timeout: 10000 });

    const firstCard = await cards.first().boundingBox();
    const secondCard = await cards.nth(1).boundingBox();
    expect(firstCard).not.toBeNull();
    expect(secondCard).not.toBeNull();

    const popup = page.locator('[data-testid="card-preview"]');

    // 逃离点：取全部卡片底部之下、内容区之内的空白点——硬编码坐标会随数据规模
    // 落到某张卡片上（hover 计时器随后完成 → 浮窗打开，与本用例「离开卡片即取消」语义相悖）
    const escape = await page.evaluate(() => {
      const rects = Array.from(document.querySelectorAll('[data-testid="volume-card"]')).map((el) =>
        el.getBoundingClientRect(),
      );
      const bottom = rects.length > 0 ? Math.max(...rects.map((r) => r.bottom)) : 0;
      return { x: 8, y: Math.min(bottom + 24, window.innerHeight - 8) };
    });
    const escapeOverCard = await page.evaluate(
      ({ x, y }) => !!document.elementFromPoint(x, y)?.closest?.('[data-testid="volume-card"]'),
      escape,
    );
    expect(escapeOverCard, '逃离点不应落在卡片上').toBe(false);

    await page.mouse.move(firstCard!.x + firstCard!.width / 2, firstCard!.y + firstCard!.height / 2);
    await page.waitForTimeout(200);
    await page.mouse.move(secondCard!.x + secondCard!.width / 2, secondCard!.y + secondCard!.height / 2);
    await page.waitForTimeout(200);
    await page.mouse.move(escape.x, escape.y);
    await page.waitForTimeout(1200);

    await expect(popup).toHaveCount(0);
  });
});

test.describe('Card Preview Label Detail', () => {
  /** 单卷详情中的标签项（JSON 键名为 "type"，见 LabelItem serde rename） */
  interface DetailLabel {
    readonly id: number;
    readonly type: string;
    readonly name: string;
    readonly disabled: boolean;
  }

  let ctx: APIRequestContext;
  let priv: PrivateRoot;
  /** volA：路径段 + 括号双标签；volB：仅括号标签（切换目标，两者标签集合互异） */
  let volA: { id: number; display_title: string };
  let volB: { id: number; display_title: string };

  test.beforeAll(async ({ playwright }) => {
    ctx = await playwright.request.newContext({ baseURL: BASE_URL });
    priv = await createPrivateRoot(ctx, 'priv-gallery__preview-label');
    priv.addFolderVolume('[双标签作者] 双标签卷', { segment: '路径段X' });
    priv.addFolderVolume('[另一作者] 切换目标卷');
    await priv.sync();
    volA = await priv.resolveVolume('[双标签作者] 双标签卷');
    volB = await priv.resolveVolume('[另一作者] 切换目标卷');
  });

  test.afterAll(async () => {
    await cleanupPrivateRoot(ctx, priv);
    await assertNoStrayRoots(ctx);
    await ctx.dispose();
  });

  /** 单卷 GET 的标签（读路径已按 disabled=0 过滤），作为浮窗标签的契约期望来源。 */
  async function detailLabels(request: APIRequestContext, volumeId: number): Promise<DetailLabel[]> {
    const res = await request.get(`${BASE_URL}/api/volumes/${volumeId}`);
    expect(res.ok(), `单卷 GET ${volumeId} 应成功`).toBeTruthy();
    const detail = (await res.json()) as { labels: DetailLabel[] };
    return detail.labels;
  }

  /** 预置较短 hover 延迟后重载，使浮窗在用例内快速打开。 */
  async function loadWithShortHover(page: import('@playwright/test').Page) {
    await page.goto('/');
    await page.waitForLoadState('networkidle');
    await seedSettings(page, { 'gallery.hover_delay': '250' });
    await page.reload();
    await page.waitForLoadState('networkidle');
  }

  /** 悬浮目标卷卡片，等待浮窗出现并返回浮窗定位器。 */
  async function openPreviewFor(page: import('@playwright/test').Page, volumeId: number) {
    const card = page.locator(`[data-testid="volume-card"][data-vol-id="${volumeId}"]`);
    await card.waitFor({ timeout: 10000 });
    await card.scrollIntoViewIfNeeded();
    const box = await card.boundingBox();
    expect(box, '卡片应有可见区域').not.toBeNull();
    await page.mouse.move(box!.x + box!.width / 2, box!.y + box!.height / 2);
    const popup = page.locator('[data-testid="card-preview"]');
    await popup.waitFor({ state: 'visible', timeout: 5000 });
    return popup;
  }

  /** 读浮窗当前标签文本（preview-label 按钮文案即标签名）。 */
  async function previewLabelTexts(popup: import('@playwright/test').Locator): Promise<string[]> {
    return (await popup.locator('[data-testid="preview-label"]').allTextContents()).map((t) => t.trim());
  }

  /** 取不在任何卡片 / 浮窗上的逃离点，用于强制关闭浮窗。 */
  async function escapePoint(page: import('@playwright/test').Page) {
    return page.evaluate(() => {
      const rects = Array.from(document.querySelectorAll('[data-testid="volume-card"]')).map((el) =>
        el.getBoundingClientRect(),
      );
      const bottom = rects.length > 0 ? Math.max(...rects.map((r) => r.bottom)) : 0;
      return { x: 8, y: Math.min(bottom + 24, window.innerHeight - 8) };
    });
  }

  /**
   * 正常 - 带标签卷悬浮时浮窗标签应与单卷详情一致
   * 场景：私有卷 volA 带 path + bracket 两个标签；悬浮其卡片
   * 预期：浮窗 preview-label 的数量与文本与单卷 GET 返回的 labels 一致（具体标签名，非「浮窗可见」）
   * 覆盖：CardPreview 标签渲染 / 悬浮窗详情数据源取单卷 GET（docs/标签.md 卡片预览标签）
   */
  test('正常 - 带标签卷悬浮时浮窗标签应与单卷详情一致', async ({ page, request }) => {
    const expected = await detailLabels(request, volA.id);
    const expectedNames = expected.map((l) => l.name).sort();
    expect(expectedNames.length, '前置：volA 应带至少两个标签').toBeGreaterThan(1);

    await loadWithShortHover(page);
    const texts = await previewLabelTexts(await openPreviewFor(page, volA.id));

    expect(texts.length, '浮窗标签数量应与单卷详情一致').toBe(expected.length);
    expect([...texts].sort(), '浮窗标签文本应与单卷详情一致').toEqual(expectedNames);
  });

  /**
   * 异常 - 禁用标签不应出现在浮窗预览中
   * 场景：禁用 volA 的 path 标签（真实 API，非 mock）；读路径 disabled=0 过滤后单卷详情不再含它
   * 预期：浮窗标签与过滤后的单卷详情一致，且不含被禁用标签名；finally 恢复启用
   * 覆盖：浮窗标签取单卷 GET 读路径（docs/标签.md 禁用标签 disabled=0 过滤）
   */
  test('异常 - 禁用标签不应出现在浮窗预览中', async ({ page, request }) => {
    const before = await detailLabels(request, volA.id);
    const pathLabel = before.find((l) => l.type === 'path');
    expect(pathLabel, '前置：volA 应带 path 标签').toBeDefined();

    try {
      const put = await request.put(`${BASE_URL}/api/labels/${pathLabel!.id}/disabled`, {
        data: { disabled: true },
      });
      expect(put.ok(), '禁用标签 API 应成功').toBeTruthy();

      const after = await detailLabels(request, volA.id);
      expect(after.some((l) => l.id === pathLabel!.id), '读路径应过滤掉禁用标签').toBe(false);
      const expectedNames = after.map((l) => l.name).sort();

      await loadWithShortHover(page);
      const texts = await previewLabelTexts(await openPreviewFor(page, volA.id));

      expect([...texts].sort(), '浮窗标签应与过滤后的单卷详情一致').toEqual(expectedNames);
      expect(texts, '浮窗不应含被禁用标签').not.toContain(pathLabel!.name);
    } finally {
      await request.put(`${BASE_URL}/api/labels/${pathLabel!.id}/disabled`, { data: { disabled: false } });
    }
  });

  /**
   * 正常 - 切换卡片后浮窗标签应属于新卷且无旧卷串扰
   * 场景：先悬浮 volA（双标签），移出关闭浮窗后再悬浮 volB（另一作者单标签）
   * 预期：浮窗标签与 volB 单卷详情一致、不含 volA 的任何标签名（旧响应未串扰）
   * 覆盖：hover 切换时 AbortController 中止在途详情请求 + 浮窗详情数据源取单卷 GET
   * 说明：稳定构造「请求在途瞬间切换」的竞态在 e2e 中时序脆弱，按约定降级为「切到另一卷后浮窗标签属于新卷」验证信号链结果。
   */
  test('正常 - 切换卡片后浮窗标签应属于新卷且无旧卷串扰', async ({ page, request }) => {
    await loadWithShortHover(page);

    const popupA = await openPreviewFor(page, volA.id);
    const aTexts = await previewLabelTexts(popupA);
    expect(aTexts.length, '前置：volA 浮窗应带标签').toBeGreaterThan(0);

    const escape = await escapePoint(page);
    const overCard = await page.evaluate(
      ({ x, y }) => !!document.elementFromPoint(x, y)?.closest?.('[data-testid="volume-card"]'),
      escape,
    );
    expect(overCard, '逃离点不应落在卡片上').toBe(false);
    await page.mouse.move(escape.x, escape.y);
    await expect(popupA).not.toBeVisible({ timeout: 2000 });

    const popupB = await openPreviewFor(page, volB.id);
    const bTexts = await previewLabelTexts(popupB);
    const expectedB = (await detailLabels(request, volB.id)).map((l) => l.name).sort();

    expect([...bTexts].sort(), '切换后浮窗标签应属于新卷').toEqual(expectedB);
    for (const name of aTexts) {
      expect(bTexts, `切换后浮窗不应残留旧卷标签「${name}」`).not.toContain(name);
    }
  });

  /**
   * 正常 - 列表概览 labels 为空时浮窗仍应显示单卷详情标签
   * 场景：列表接口中 volA 的 labels 为空（后端规避 N+1），单卷 GET 返回真实标签
   * 预期：列表项 labels 为空数组；浮窗标签数量与单卷详情一致且非空（反证浮窗来自单卷 GET 而非列表概览）
   * 覆盖：浮窗详情数据源切换（列表=概览、单卷 GET=详情）
   */
  test('正常 - 列表概览 labels 为空时浮窗仍应显示单卷详情标签', async ({ page, request }) => {
    const listRes = await request.post(`${BASE_URL}/api/volumes`, { data: { per_page: 200 } });
    expect(listRes.ok()).toBeTruthy();
    const list = (await listRes.json()) as {
      items: Array<{ id: number; labels: DetailLabel[] }>;
    };
    const listItem = list.items.find((v) => v.id === volA.id);
    expect(listItem, '列表应包含 volA').toBeDefined();
    expect(listItem!.labels, '列表概览中该卷 labels 应为空').toEqual([]);

    const detail = await detailLabels(request, volA.id);
    expect(detail.length, '单卷详情应带标签').toBeGreaterThan(0);

    await loadWithShortHover(page);
    const texts = await previewLabelTexts(await openPreviewFor(page, volA.id));

    expect(texts.length, '浮窗标签数量应与单卷详情一致').toBe(detail.length);
    expect([...texts].sort()).toEqual(detail.map((l) => l.name).sort());
    expect(texts.length, '列表 labels 为空但浮窗应显示标签').toBeGreaterThan(0);
  });
});

test.describe('Jump Page Dialog', () => {
  /**
   * 正常 - 画廊按 J 打开跳页弹窗，按 Esc 关闭
   */
  test('正常 - 画廊按 J 应打开跳页弹窗且按 Esc 关闭', async ({ page }) => {
    await page.goto('/');
    await page.waitForLoadState('networkidle');
    await page.locator('[data-testid="pager-nav"]').waitFor({ timeout: 10000 });

    await page.keyboard.press('j');
    await expect(page.locator('[data-testid="jump-input"]')).toBeVisible({ timeout: 3000 });

    await page.keyboard.press('Escape');
    await expect(page.locator('[data-testid="jump-input"]')).not.toBeVisible({ timeout: 1000 });
  });

  /**
   * 异常 - 越界页码提示无效并清空输入框
   */
  test('异常 - 输入越界页码应提示无效并清空输入框', async ({ page }) => {
    await page.goto('/');
    await page.waitForLoadState('networkidle');
    await page.locator('[data-testid="pager-nav"]').waitFor({ timeout: 10000 });

    await page.keyboard.press('j');
    await expect(page.locator('[data-testid="jump-input"]')).toBeVisible({ timeout: 3000 });

    await page.locator('[data-testid="jump-input"]').fill('999');
    await page.locator('[data-testid="jump-confirm"]').click();

    await expect(page.locator('[data-testid="toast"]')).toBeVisible({ timeout: 3000 });
    await expect(page.locator('[data-testid="toast"]')).toHaveText('无效页码，请重新输入');
    await expect(page.locator('[data-testid="jump-input"]')).toBeVisible();
    await expect(page.locator('[data-testid="jump-input"]')).toHaveValue('');

    await page.keyboard.press('Escape');
    await expect(page.locator('[data-testid="jump-input"]')).not.toBeVisible({ timeout: 1000 });
  });

  /**
   * 异常 - 设置面板打开时按 J 不触发跳页弹窗
   */
  test('异常 - 设置面板打开时按 J 不应触发跳页弹窗', async ({ page }) => {
    await page.goto('/');
    await page.waitForLoadState('networkidle');
    await page.locator('[data-testid="pager-nav"]').waitFor({ timeout: 10000 });

    await page.locator('button[aria-label="设置"]').click();
    await expect(page.getByRole('button', { name: '保存' })).toBeVisible({ timeout: 3000 });

    await page.keyboard.press('j');
    await expect(page.locator('[data-testid="jump-input"]')).not.toBeVisible({ timeout: 1000 });

    await page.keyboard.press('Escape');
    await expect(page.locator('[data-testid="jump-input"]')).not.toBeVisible({ timeout: 1000 });
  });
});

test.describe('Keyboard Help', () => {
  async function openHelpDialog(page: import('@playwright/test').Page) {
    await page.goto('/');
    await page.waitForLoadState('networkidle');
    await page.locator('[data-testid="pager-nav"]').waitFor({ timeout: 10000 });
    await page.locator('button[aria-label="快捷键帮助"]').click();
  }

  /**
   * 正常 - 点击 sidebar ? 按钮打开帮助弹窗
   */
  test('正常 - 点击侧边栏帮助按钮应打开帮助弹窗', async ({ page }) => {
    await openHelpDialog(page);

    const overlayPanel = page.locator('[class*="panel"]').filter({ hasText: '快捷键帮助' });
    await expect(overlayPanel).toBeVisible({ timeout: 3000 });

    await page.keyboard.press('Escape');
  });

  /**
   * 正常 - 点击遮罩关闭弹窗
   */
  test('正常 - 点击遮罩应关闭帮助弹窗', async ({ page }) => {
    await openHelpDialog(page);
    await page.mouse.click(10, 10);
    await expect(page.locator('[class*="panel"]').filter({ hasText: '快捷键帮助' })).not.toBeVisible({ timeout: 1000 });
  });

  /**
   * 正常 - 按 Esc 关闭弹窗
   */
  test('正常 - 按 Esc 应关闭帮助弹窗', async ({ page }) => {
    await openHelpDialog(page);
    await page.keyboard.press('Escape');
    await expect(page.locator('[class*="panel"]').filter({ hasText: '快捷键帮助' })).not.toBeVisible({ timeout: 1000 });
  });

  /**
   * 异常 - 帮助弹窗打开时按 J 不触发跳页
   */
  test('异常 - 帮助弹窗打开时按 J 不应触发跳页', async ({ page }) => {
    await openHelpDialog(page);
    await page.keyboard.press('j');
    await expect(page.locator('[data-testid="jump-input"]')).not.toBeVisible({ timeout: 1000 });
    await page.keyboard.press('Escape');
  });
});

test.describe('Volume Failure Gallery Intercept', () => {
  test.afterAll(async ({ request }) => {
    await assertNoStrayRoots(request);
  });

  /** 共享异常组的失败卷（特征表声明 layer=decode / mark=Thumb，失败位需用例自触发） */
  async function markedBrokenVolume(request: import('@playwright/test').APIRequestContext) {
    const broken = await resolveSharedVolume(request, 'zzz_broken_image');
    // 自触发 THUMB 失败落位：请求缩略图
    await request.get(`${BASE_URL}/api/volumes/${broken.row.id}/thumbnails/0`);
    const res = await request.post(`${BASE_URL}/api/volumes`, { data: { per_page: 200 } });
    expect(res.ok()).toBeTruthy();
    const row = ((await res.json()).items as Array<{ id: number; failed: boolean }>).find(
      (v) => v.id === broken.row.id,
    );
    expect(row, '应存在已标记失败的卷（zzz_broken_image）').toBeDefined();
    expect(row!.failed, '失败卷应已被标记 failed=true').toBe(true);
    return row!;
  }

  /**
   * 正常 - 点击失败卷封面应显示"卷不可用"提示且不进入阅读器
   * 场景：共享异常组的 zzz_broken_image 自触发失败标记后；双击其封面
   * 预期：volume-unavailable-tip 提示可见；URL 保持画廊页（未跳转 /read/）
   * 覆盖：CoverGrid handleOpenVolume 拦截 vol.failed
   */
  test('正常 - 点击失败卷封面应显示卷不可用提示且不进入阅读器', async ({ page, request }) => {
    const broken = await markedBrokenVolume(request);

    await page.goto('/');
    await page.waitForLoadState('networkidle');
    const card = page.locator(`[data-testid="volume-card"][data-vol-id="${broken.id}"]`);
    await card.waitFor({ timeout: 10000 });
    await card.scrollIntoViewIfNeeded();

    await card.dblclick();

    await expect(page.locator('[data-testid="volume-unavailable-tip"]')).toBeVisible({ timeout: 3000 });
    // 未进入阅读器
    await expect(page).not.toHaveURL(/\/read\//);
  });

  /**
   * 正常 - 失败卷封面应显示不可用角标
   * 场景：本用例自行触发 zzz_broken_image 的 THUMB 标记（failed=true）
   * 预期：该卷封面右上角出现 volume-failed-badge（"不可用"）
   * 覆盖：CoverGrid failedBadge 角标渲染
   */
  test('正常 - 失败卷封面应显示不可用角标', async ({ page, request }) => {
    const broken = await markedBrokenVolume(request);

    await page.goto('/');
    await page.waitForLoadState('networkidle');
    const card = page.locator(`[data-testid="volume-card"][data-vol-id="${broken.id}"]`);
    await card.waitFor({ timeout: 10000 });
    await card.scrollIntoViewIfNeeded();

    const badge = card.locator('[data-testid="volume-failed-badge"]');
    await expect(badge).toBeVisible({ timeout: 3000 });
    await expect(badge).toHaveText('不可用');
  });

  /**
   * 正常 - 失败卷封面应显示透明占位图且不发出缩略图请求
   * 场景：本用例自行触发 zzz_broken_image 的 THUMB 标记（failed=true）；画廊渲染其封面
   * 预期：封面 img src 为 1x1 透明占位（data:image/gif），而非缩略图 URL；
   *       页面从未发出含该失败卷 id 的 /thumbnails/ 请求；不可用角标仍可见
   * 覆盖：CoverGrid failed 卷封面用 TRANSPARENT_IMG 占位（不发缩略图请求）+ failedBadge 角标
   */
  test('正常 - 失败卷封面应显示透明占位图且不发出缩略图请求', async ({ page, request }) => {
    const broken = await markedBrokenVolume(request);

    // 监听页面内所有缩略图请求
    const thumbRequests: string[] = [];
    page.on('request', (req) => {
      if (req.url().includes('/thumbnails/')) thumbRequests.push(req.url());
    });

    await page.goto('/');
    await page.waitForLoadState('networkidle');
    const card = page.locator(`[data-testid="volume-card"][data-vol-id="${broken.id}"]`);
    await card.waitFor({ timeout: 10000 });
    await card.scrollIntoViewIfNeeded();

    // 封面图为透明占位（data URL），而非缩略图 URL
    const img = card.locator('img');
    await expect(img).toBeVisible({ timeout: 3000 });
    const src = await img.getAttribute('src');
    expect(src).toBe('data:image/gif;base64,R0lGODlhAQABAAAAACH5BAEKAAEALAAAAAABAAEAAAICTAEAOw==');

    // 从未发出失败卷 id 的缩略图请求
    const brokenThumbReq = thumbRequests.filter((u) => u.includes(`/volumes/${broken.id}/thumbnails/`));
    expect(brokenThumbReq, '失败卷不应发出缩略图请求').toEqual([]);

    // 角标仍可见
    const badge = card.locator('[data-testid="volume-failed-badge"]');
    await expect(badge).toBeVisible({ timeout: 3000 });
    await expect(badge).toHaveText('不可用');
  });

  /**
   * 异常 - 点击正常卷封面应正常进入阅读器
   * 场景：画廊中一正常卷（特征表声明的共享卷，非失败卷）双击封面
   * 预期：跳转 /read/:id，volume-unavailable-tip 不出现
   * 覆盖：拦截只作用于失败卷，正常卷不受影响
   */
  test('异常 - 点击正常卷封面应正常进入阅读器', async ({ page, request }) => {
    const good = await resolveSharedVolume(request, 'test_comic_1');

    await page.goto('/');
    await page.waitForLoadState('networkidle');
    const card = page.locator(`[data-testid="volume-card"][data-vol-id="${good.row.id}"]`);
    await card.waitFor({ timeout: 10000 });
    await card.scrollIntoViewIfNeeded();

    await card.dblclick();

    await expect(page).toHaveURL(new RegExp(`/read/${good.row.id}`), { timeout: 10000 });
    await expect(page.locator('[data-testid="volume-unavailable-tip"]')).not.toBeVisible({ timeout: 1000 });
  });
});

test.describe('Reader Finished Gallery Marker', () => {
  test.afterAll(async ({ request }) => {
    await assertNoStrayRoots(request);
  });

  /**
   * 正常 - 已读完卷卡片封面右下角应显示绿勾角标
   * 场景：预置 jiance-progress 含 finished: true 的卷（阅读器显示范围已覆盖末页）
   * 预期：该卷卡片 data-finished="true"，且封面右下角显示 volume-finished-badge 角标
   *       （角标视觉效果由 quick-check 截图确认）
   * 覆盖：CoverGrid progress.finished === true → finishedMark 角标 + data-finished
   */
  test('正常 - 已读完卷卡片封面右下角应显示绿勾角标', async ({ page, request }) => {
    const vol = await pickSharedVolume(request, 'test_comic_2');

    await page.goto('/');
    await page.waitForLoadState('networkidle');
    await seedProgress(page, {
      [vol.id]: {
        lastPage: vol.page_count,
        title: vol.display_title,
        totalPages: vol.page_count,
        finished: true,
      },
    });
    await page.reload();
    await page.waitForLoadState('networkidle');

    const card = page.locator(`[data-testid="volume-card"][data-vol-id="${vol.id}"]`);
    await card.waitFor({ timeout: 10000 });

    await expect(card).toHaveAttribute('data-finished', 'true');
    await expect(card.locator('[data-testid="volume-finished-badge"]')).toBeVisible();
  });

  /**
   * 异常 - 未读完（无 finished 字段）的卷卡片不应带已完成标记
   * 场景：预置 jiance-progress 记录无 finished 字段（模拟旧数据）且未覆盖末页
   * 预期：该卷卡片 data-finished="false"，且不显示 volume-finished-badge 角标（不误标绿勾）
   * 覆盖：旧数据无 finished 按 false 处理（entry.finished === true 归一化）
   */
  test('异常 - 未读完的卷卡片不应带已完成标记', async ({ page, request }) => {
    const vol = await pickSharedVolume(request, 'test_comic_2');

    await page.goto('/');
    await page.waitForLoadState('networkidle');
    await seedProgress(page, {
      [vol.id]: { lastPage: 1, title: vol.display_title, totalPages: vol.page_count },
    });
    await page.reload();
    await page.waitForLoadState('networkidle');

    const card = page.locator(`[data-testid="volume-card"][data-vol-id="${vol.id}"]`);
    await card.waitFor({ timeout: 10000 });

    await expect(card).toHaveAttribute('data-finished', 'false');
    await expect(card.locator('[data-testid="volume-finished-badge"]')).toHaveCount(0);
  });

  /**
   * 正常 - 阅读进度条正确显示已读百分比
   * 场景：预置 jiance-progress：已读到中页（lastPage = 半程）
   * 预期：该卷卡片显示 progress-bar，progress-fill 宽度 ≈ lastPage/totalPages × 100%
   * 覆盖：getVolumeProgress 读取 + progressBar 渲染 + pct 比例计算
   */
  test('正常 - 阅读进度条正确显示已读百分比', async ({ page, request }) => {
    const vol = await pickSharedVolume(request, 'test_comic_2');
    const half = Math.max(1, Math.floor(vol.page_count / 2));

    await page.goto('/');
    await page.waitForLoadState('networkidle');
    await seedProgress(page, {
      [vol.id]: { lastPage: half, title: vol.display_title, totalPages: vol.page_count },
    });
    await page.reload();
    await page.waitForLoadState('networkidle');

    const card = page.locator(`[data-testid="volume-card"][data-vol-id="${vol.id}"]`);
    await card.waitFor({ timeout: 10000 });

    const fill = card.locator('[data-testid="progress-fill"]');
    await expect(fill).toBeVisible({ timeout: 3000 });
    const styleAttr = (await fill.getAttribute('style')) || '';
    const m = styleAttr.match(/width:\s*([\d.]+)%/);
    expect(m, 'progress-fill 应带宽度百分比样式').toBeTruthy();
    const pct = parseFloat(m![1]!);
    const expected = Math.round((half / vol.page_count) * 100);
    expect(Math.round(pct)).toBe(expected);
  });
});

