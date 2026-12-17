/**
 * Copyright 2026 Arayuz
 * SPDX-License-Identifier: AGPL-3.0-only
 */

/**
 * 画廊 e2e
 *
 * 覆盖功能域：画廊
 *
 * 关键点：
 * - 扫描完成 / 数据重置 → 画廊重载；过滤（库根 / 搜索 / 标签）统一经 `refreshGallery()`
 * - 分页按一屏容量派生（per_page 上限 200），页码从 0 开始
 * - ScanOverlay 扫描计数；扫描按钮双图标悬停菜单与触屏长按；批量缩略图（multi-thumbnail）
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
  pickVolumeWithPages,
  PRIVATE_ROOTS_BASE,
  createUniqueFolderVolumes,
  FOLDER_PAGE_SOURCE,
  collectPageErrors,
  BASE_URL,
  listVolumesByRoot,
  stampPrivateTail,
  routeTransientFailure,
  type APIRequestContext,
  type PrivateRoot,
} from '../fixtures';
import * as fs from 'fs';
import { dirname, join } from 'path';

// 共享数据基线自愈：任何前序用例删光库根后，本文件用例开始前重建共享组根
test.beforeAll(async ({ request }) => {
  await ensureSharedRoots(request);
});

test.describe('Library Scan Flow', () => {
  let ctx: APIRequestContext;
  let priv: PrivateRoot;

  test.beforeAll(async ({ playwright }) => {
    // 改数据用例的私有根在 beforeAll 建：独立请求上下文（test 内的 request 夹具不可在 beforeAll 复用）
    ctx = await playwright.request.newContext({ baseURL: BASE_URL });
    priv = await createPrivateRoot(ctx, 'priv-gallery__scan-flow');
    priv.addZipVolume('v');
    await priv.sync();
  });

  test.afterAll(async () => {
    await cleanupPrivateRoot(ctx, priv);
    await assertNoStrayRoots(ctx);
    await ctx.dispose();
  });

  /**
   * 正常 - 单击扫描按钮应该执行完整扫描并显示完整扫描浮层
   * 场景：私有 root 已注册并入库一卷，画廊加载后单击唯一的扫描按钮
   * 预期：请求携带完整模式取值，浮层显示后端清单中的完整扫描名称与零变更摘要
   * 覆盖：扫描按钮单击语义、完整模式透传、ScanOverlay 模式展示、onboarding 锚点与 aria 语义
   */
  test('正常 - 单击扫描按钮应该执行完整扫描并显示完整扫描浮层', async ({ page, request }) => {
    const modesResponse = await request.get(`${BASE_URL}/api/scan-modes`);
    expect(modesResponse.ok()).toBeTruthy();
    const modes = (await modesResponse.json()) as Array<{ value: string; label: string }>;
    expect(modes.length).toBeGreaterThanOrEqual(2);
    expect(modes.map((mode) => mode.label)).toEqual(
      expect.arrayContaining(['完整扫描', '快速扫描']),
    );

    await page.goto('/');
    await page.waitForLoadState('networkidle');

    const scanButton = page.locator('#sidebar-scan');
    await expect(scanButton).toHaveAttribute('aria-label', '扫描书库');
    await expect(scanButton).toHaveAttribute('aria-haspopup', 'menu');
    await expect(scanButton).toHaveAttribute('aria-controls', 'sidebar-scan-menu');

    const scanResponsePromise = page.waitForResponse(
      (response) =>
        response.url().endsWith('/api/library-roots/scan') && response.request().method() === 'POST',
    );
    await scanButton.click();
    const scanResponse = await scanResponsePromise;

    expect(scanResponse.ok()).toBeTruthy();
    expect(scanResponse.request().postDataJSON()).toEqual({ mode: modes[0]!.value });
    expect(await scanResponse.json()).toEqual({ added: 0, updated: 0, removed: 0 });
    await expect(page.getByTestId('scan-mode-label')).toHaveText(`${modes[0]!.label}完成`);
    await expect(page.getByTestId('scan-stat-added')).toHaveText('新增 0');
    await expect(page.getByTestId('scan-stat-updated')).toHaveText('修改 0');
    await expect(page.getByTestId('scan-stat-removed')).toHaveText('删除 0');
  });

  /**
   * 正常 - 点击卡片切换选中
   * 场景：画廊含共享卷与私有卷，选中特征表声明的共享卷，再点击另一张卡片
   * 预期：被点击卡片 data-selected="true"，先前卡片转为 data-selected="false"（单选）
   * 覆盖：selectedVolumeId 状态机、useLibraryStore.selectVolume
   */
  test('正常 - 点击卡片应切换选中状态', async ({ page, request }) => {
    // 按特征表解析共享卷，不依赖列表位置（共享组与私有根卷同时存在）
    const vol = await resolveSharedVolume(request, 'test_comic_1');
    const card = page.locator(`[data-testid="volume-card"][data-vol-id="${vol.row.id}"]`);

    await page.goto('/');
    await page.waitForLoadState('networkidle');
    await card.waitFor({ timeout: 10000 });
    await card.scrollIntoViewIfNeeded();

    await card.click();
    await expect(card).toHaveAttribute('data-selected', 'true');

    // 单击另一张卡片：前一张取消选中（单选语义）；另一张事先定位到稳定元素后断言
    const otherCard = page
      .locator(`[data-testid="volume-card"]:not([data-vol-id="${vol.row.id}"])`)
      .first();
    await otherCard.waitFor({ timeout: 10000 });
    await otherCard.scrollIntoViewIfNeeded();

    await otherCard.click();
    await expect(otherCard).toHaveAttribute('data-selected', 'true', { timeout: 5000 });
    await expect(card).toHaveAttribute('data-selected', 'false');
  });
});

test.describe('Gallery Pagination & Root Filter', () => {
  let ctx: APIRequestContext;
  // 私有根基线：PRIVATE_ROOTS_BASE/priv-gallery__pagination，与全部用例的私有根同域（用完删根）
  const PAG_ROOT = join(PRIVATE_ROOTS_BASE, 'priv-gallery__pagination');
  let pagRootId: number;
  // 全部目录总卷数：beforeAll 实测（共享组卷 + 私有分页根 12 卷），消除对 fixtures 卷数的硬编码假设
  let allTotalVolumes = 0;

  test.beforeAll(async ({ playwright }) => {
    // 构造私有库根：12 个内容唯一的 folder 卷，每个卷目录内放一个以目录名命名的 png
    // ——同内容指纹去重生效后同一 zip 的 N 份副本会被折叠为一个卷，须以「同图不同文件名」
    // 保证卷指纹互异；mtime 取私有尾带（1980 及更早）排列表末尾（不干扰既有排序断言）
    ctx = await playwright.request.newContext({ baseURL: BASE_URL });
    fs.rmSync(PAG_ROOT, { recursive: true, force: true });
    createUniqueFolderVolumes(PAG_ROOT, 'pagination', 12, FOLDER_PAGE_SOURCE);
    const create = await ctx.post(`${BASE_URL}/api/library-roots`, { data: { path: PAG_ROOT } });
    expect(create.ok()).toBeTruthy();
    pagRootId = (await create.json()).id;
    const scanRes = await ctx.post(`${BASE_URL}/api/library-roots/scan`);
    expect(scanRes.ok()).toBeTruthy();
    await new Promise((r) => setTimeout(r, 2500));

    // 读取全部目录总卷数（以实测为准），供「切回全部目录」断言使用
    const allRes = await ctx.post(`${BASE_URL}/api/volumes`, { data: { per_page: 1 } });
    expect(allRes.ok()).toBeTruthy();
    allTotalVolumes = (await allRes.json()).total;
  });

  test.afterAll(async () => {
    // 删除私有 root 级联删除其卷并回收目录，不影响后续用例
    await ctx.delete(`${BASE_URL}/api/library-roots/${pagRootId}`);
    fs.rmSync(PAG_ROOT, { recursive: true, force: true });
    await assertNoStrayRoots(ctx);
    await ctx.dispose();
  });

  /**
   * 正常 - 画廊分页在卷数超过一页时应该能翻到下一页/回上一页
   * 场景：私有分页 root 12 卷 + 共享组若干卷 = 全部目录总卷数（beforeAll 实测，不硬编码）；
   *       每页条数由一屏容量自动推导、不提供手动选择
   * 预期：每页条数下拉不存在；小视口（500×400）下每页条数 = 实际一屏容量（无下限钳位，
   *       可能 <10，动态取值不硬编码），首次请求即该容量（不经默认 50 起手）→ 翻页往返；
   *       放大视口后一屏容量变大 → 每页条数重算并重载（保持当前页码，按新条数分页）
   * 覆盖：一屏容量推导 + PagerNav prev/next + refreshGallery 分页重载
   */
  test('正常 - 画廊分页在卷数超过一页时应该能翻到下一页/回上一页', async ({ page }) => {
    const perPageRequests: number[] = [];
    page.on('request', (req) => {
      if (req.method() === 'POST' && req.url().endsWith('/api/volumes')) {
        try {
          const body = req.postDataJSON() as { per_page?: number };
          if (typeof body?.per_page === 'number') perPageRequests.push(body.per_page);
        } catch { /* 非 JSON 请求体忽略 */ }
      }
    });

    // 小视口先行：每页条数 = 一屏实际容量（无下限），挂载测量后首次请求即以该容量发起
    await page.setViewportSize({ width: 500, height: 400 });
    await page.goto('/');
    await page.waitForLoadState('networkidle');
    const cards = page.locator('[data-testid="volume-card"]');
    await cards.first().waitFor({ timeout: 10000 });

    // 每页条数改为一屏容量推导后不再提供手动选择
    await expect(page.locator('select', { hasText: '条/页' })).toHaveCount(0);

    // 首次请求即真实容量：小视口容量必 < 50（证明正常流程不经默认 50 起手），且 > 0
    const firstPerPage = perPageRequests[0]!;
    expect(firstPerPage).toBeGreaterThan(0);
    expect(firstPerPage).toBeLessThan(50);
    expect(firstPerPage).toBeLessThanOrEqual(200);

    // 全部目录总卷数按 beforeAll 实测值分页，页数 = ceil(allTotalVolumes / firstPerPage)（动态，避免硬编码布局常数）
    const total = allTotalVolumes;
    const pages = Math.ceil(total / firstPerPage);
    expect(pages).toBeGreaterThanOrEqual(2);

    const label = page.locator('[data-testid="pager-label"]');
    await expect(label).toHaveText(`1 / ${pages}`, { timeout: 5000 });
    const firstCardId = await cards.first().getAttribute('data-vol-id');

    await page.locator('[data-testid="pager-next"]').click();
    await expect(label).toHaveText(`2 / ${pages}`, { timeout: 5000 });
    // 轮询而非即时断言：label 先于数据更新，消除「label 已翻页、卡片仍为旧页数据」的瞬时竞态
    await expect.poll(async () => cards.first().getAttribute('data-vol-id'), { timeout: 5000 }).not.toBe(firstCardId);

    await page.locator('[data-testid="pager-prev"]').click();
    await expect(label).toHaveText(`1 / ${pages}`, { timeout: 5000 });
    await expect.poll(async () => cards.first().getAttribute('data-vol-id'), { timeout: 5000 }).toBe(firstCardId);

    // 放大视口：一屏容量变大 → 每页条数重算并触发重载（保持当前页码，按新条数分页）
    await page.setViewportSize({ width: 2560, height: 1440 });
    await expect.poll(() => perPageRequests.at(-1), { timeout: 8000 }).toBeGreaterThan(firstPerPage);
    const newPerPage = perPageRequests.at(-1)!;
    expect(newPerPage).toBeLessThanOrEqual(200);
    const newPages = Math.ceil(total / newPerPage);
    await expect(label).toHaveText(`1 / ${newPages}`, { timeout: 5000 });
  });

  /**
   * 正常 - 切换库根选择器应过滤卷列表
   * 场景：画廊有两个库根（fixtures + 临时分页 root）；root 下拉选临时 root
   * 预期：过滤后总卷数标签 = 12（临时 root 创建时已知；总卷数不受分页影响，
   *       每页条数由布局推导，第一页卡片数可能不足 12）；
   *       切回「全部目录」恢复全部目录总卷数（beforeAll 实测，不硬编码具体数量）
   * 覆盖：GalleryToolbar filterRoot select + setFilterRoot + refreshGallery
   */
  test('正常 - 切换库根选择器应过滤卷列表', async ({ page }) => {
    await page.goto('/');
    await page.waitForLoadState('networkidle');
    const cards = page.locator('[data-testid="volume-card"]');
    await cards.first().waitFor({ timeout: 10000 });

    const rootSelect = page.locator('select').first();
    await expect(rootSelect).toBeVisible();
    expect(await rootSelect.locator('option').count()).toBeGreaterThanOrEqual(2);

    await rootSelect.selectOption(String(pagRootId));
    // 过滤后总卷数 = 临时 root 12 卷（创建时已知；布局推导的每页条数可能产生分页，总卷数标签不受影响）
    await expect(page.getByText('共 12 卷')).toBeVisible({ timeout: 5000 });
    await expect.poll(async () => cards.count(), { timeout: 5000 }).toBeLessThanOrEqual(12);
    await expect.poll(async () => cards.count(), { timeout: 5000 }).toBeGreaterThan(0);

    // 切回全部目录：总卷数为 beforeAll 实测的全部目录总卷数（fixtures + 临时 root），
    // 恢复过滤的正常性已由上方总卷数标签断言充分覆盖（auto 容量下首屏卡片数恒 ≤ 12）
    await rootSelect.selectOption('');
    await expect(page.getByText(`共 ${allTotalVolumes} 卷`)).toBeVisible({ timeout: 5000 });
  });
});

test.describe('Gallery Search & Empty Root', () => {
  let ctx: APIRequestContext;
  const EMPTY_ROOT = join(PRIVATE_ROOTS_BASE, 'priv-gallery__empty-root');
  let emptyRootId: number;

  test.beforeAll(async ({ playwright }) => {
    // 空目录库根：无任何卷（构造空 root 场景），落在私有根基底（用完删根）
    ctx = await playwright.request.newContext({ baseURL: BASE_URL });
    fs.rmSync(EMPTY_ROOT, { recursive: true, force: true });
    fs.mkdirSync(EMPTY_ROOT, { recursive: true });
    const create = await ctx.post(`${BASE_URL}/api/library-roots`, { data: { path: EMPTY_ROOT } });
    expect(create.ok()).toBeTruthy();
    emptyRootId = (await create.json()).id;
  });

  test.afterAll(async () => {
    await ctx.delete(`${BASE_URL}/api/library-roots/${emptyRootId}`);
    fs.rmSync(EMPTY_ROOT, { recursive: true, force: true });
    await assertNoStrayRoots(ctx);
    await ctx.dispose();
  });

  /**
   * 正常 - 搜索关键词应过滤出名称匹配的卷
   * 场景：画廊搜索框输入 "test_comic"（300ms debounce 后刷新）
   * 预期：卡片仅剩 test_comic_1 / test_comic_2 两卷；清空筛选后恢复全部卷（数量不写死，须多于过滤后的 2 卷）
   * 覆盖：GalleryToolbar filterQuery + setFilterQueryDebounced + clearFilters
   */
  test('正常 - 搜索关键词应过滤出名称匹配的卷', async ({ page }) => {
    await page.goto('/');
    await page.waitForLoadState('networkidle');
    const cards = page.locator('[data-testid="volume-card"]');
    await cards.first().waitFor({ timeout: 10000 });

    const search = page.locator('input[placeholder="搜索..."]');
    await search.fill('test_comic');
    await expect(cards).toHaveCount(2, { timeout: 5000 });

    // 不满一页时卡片从左上角排布：2 卷远小于一屏容量 → 首卡贴近网格容器左上角（不垂直居中）
    const gridBox = await page.getByTestId('gallery-grid').boundingBox();
    const firstBox = await cards.first().boundingBox();
    expect(gridBox).not.toBeNull();
    expect(firstBox).not.toBeNull();
    expect(firstBox!.y - gridBox!.y).toBeLessThan(20);
    expect(firstBox!.x - gridBox!.x).toBeLessThan(20);

    await page.locator('button[title="清空筛选条件"]').click();
    await expect.poll(async () => cards.count(), { timeout: 5000 }).toBeGreaterThan(2);
  });

  /**
   * 正常 - 无卷时应显示空状态提示
   * 场景：root 下拉选到空目录 root（无任何卷）
   * 预期：画廊无卷卡片、无分页栏（totalVolumes=0 时 PagerBar 不渲染）、无 JS 错误
   * 覆盖：空 root 过滤 → 0 卷 → CoverGrid 空渲染 + PagerBar 隐藏
   */
  test('正常 - 无卷时应显示空状态提示', async ({ page }) => {
    const errors = collectPageErrors(page);

    await page.goto('/');
    await page.waitForLoadState('networkidle');
    const cards = page.locator('[data-testid="volume-card"]');
    await cards.first().waitFor({ timeout: 10000 });

    const rootSelect = page.locator('select').first();
    await rootSelect.selectOption(String(emptyRootId));
    await expect(cards).toHaveCount(0, { timeout: 5000 });
    await expect(page.locator('[data-testid="pager-nav"]')).toHaveCount(0, { timeout: 3000 });
    expect(errors).toEqual([]);
  });
});

test.describe('Scan Button Menu', () => {
  test.afterAll(async ({ request }) => {
    await assertNoStrayRoots(request);
  });

  /**
   * 正常 - 鼠标悬停扫描按钮应该展开双图标菜单且 Esc 关闭
   * 场景：应用已加载后端扫描模式清单，鼠标进入扫描按钮所在控件
   * 预期：菜单恰有两项，显示名与后端清单一致；Esc 后菜单关闭且按钮回到收起态
   * 覆盖：悬停展开、双图标菜单语义、后端显示名透传、Esc 关闭边界
   */
  test('正常 - 鼠标悬停扫描按钮应该展开双图标菜单且 Esc 关闭', async ({ page, request }) => {
    const modesResponse = await request.get(`${BASE_URL}/api/scan-modes`);
    expect(modesResponse.ok()).toBeTruthy();
    const modes = (await modesResponse.json()) as Array<{ value: string; label: string }>;
    expect(modes.length).toBeGreaterThanOrEqual(2);
    expect(modes.map((mode) => mode.label)).toEqual(
      expect.arrayContaining(['完整扫描', '快速扫描']),
    );

    await page.goto('/');
    await page.waitForLoadState('networkidle');

    const scanButton = page.locator('#sidebar-scan');
    await expect(scanButton).toHaveAttribute('aria-label', '扫描书库');
    await scanButton.hover();

    const menu = page.getByRole('menu', { name: '扫描模式' });
    await expect(menu).toBeVisible();
    await expect(scanButton).toHaveAttribute('aria-expanded', 'true');
    const items = menu.getByRole('menuitem');
    await expect(items).toHaveCount(2);
    await expect(items.nth(0)).toHaveAttribute('aria-label', modes[0]!.label);
    await expect(items.nth(1)).toHaveAttribute('aria-label', modes[1]!.label);

    await page.keyboard.press('Escape');
    await expect(menu).toHaveCount(0);
    await expect(scanButton).toHaveAttribute('aria-expanded', 'false');
  });

  /**
   * 正常 - 点击快速扫描菜单项应该由真实后端按快速模式执行
   * 场景：全新私有根内放置两份同内容 zip，经悬停菜单选择快速扫描
   * 预期：请求携带快速模式取值，后端摘要为新增 2 / 修改 0 / 删除 0，API 查询确认两卷落库
   * 覆盖：快速模式端到端透传、同内容副本不去重、ScanOverlay 快速扫描摘要
   */
  test('正常 - 点击快速扫描菜单项应该由真实后端按快速模式执行', async ({ page, request }) => {
    const priv = await createPrivateRoot(request, 'priv-gallery__scan-menu-quick');
    try {
      const dir = join(priv.dir, 'quick');
      const firstPath = join(dir, 'a', 'a.zip');
      const secondPath = join(dir, 'z', 'b.zip');
      fs.mkdirSync(dirname(firstPath), { recursive: true });
      fs.mkdirSync(dirname(secondPath), { recursive: true });
      const sourcePath = priv.addZipVolume('quick-source');
      fs.copyFileSync(sourcePath, firstPath);
      fs.copyFileSync(sourcePath, secondPath);
      fs.rmSync(sourcePath, { force: true });
      stampPrivateTail(firstPath);
      stampPrivateTail(secondPath);

      const beforeVolumes = await listVolumesByRoot(request, priv.rootId);
      expect(beforeVolumes.total).toBe(0);

      const modesResponse = await request.get(`${BASE_URL}/api/scan-modes`);
      expect(modesResponse.ok()).toBeTruthy();
      const modes = (await modesResponse.json()) as Array<{ value: string; label: string }>;
      expect(modes.length).toBeGreaterThanOrEqual(2);
        expect(modes.map((mode) => mode.label)).toEqual(
          expect.arrayContaining(['完整扫描', '快速扫描']),
        );

      await page.goto('/');
      await page.waitForLoadState('networkidle');
      await page.locator('#sidebar-scan').hover();
      const quickItem = page.getByRole('menuitem', { name: modes[1]!.label, exact: true });
      await expect(quickItem).toBeEnabled();

      const scanResponsePromise = page.waitForResponse(
        (response) =>
          response.url().endsWith('/api/library-roots/scan') && response.request().method() === 'POST',
      );
      await quickItem.click();
      const scanResponse = await scanResponsePromise;

      expect(scanResponse.ok()).toBeTruthy();
      expect(scanResponse.request().postDataJSON()).toEqual({ mode: modes[1]!.value });
      expect(await scanResponse.json()).toEqual({ added: 2, updated: 0, removed: 0 });

      const afterVolumes = await listVolumesByRoot(request, priv.rootId);
      expect(afterVolumes.total).toBe(2);
      expect(afterVolumes.items.map((volume) => volume.source_path).sort()).toEqual(
        [firstPath, secondPath].sort(),
      );

      await expect(page.getByTestId('scan-mode-label')).toHaveText(`${modes[1]!.label}完成`);
      await expect(page.getByTestId('scan-stat-added')).toHaveText('新增 2');
      await expect(page.getByTestId('scan-stat-updated')).toHaveText('修改 0');
      await expect(page.getByTestId('scan-stat-removed')).toHaveText('删除 0');
    } finally {
      await cleanupPrivateRoot(request, priv);
    }
  });

  test.describe('触屏长按', () => {
    test.use({ hasTouch: true });

    /**
     * 正常 - 触屏长按扫描按钮应该展开菜单且松手不触发扫描
     * 场景：私有根已入库一卷，触屏按住扫描按钮超过 600ms 后松手
     * 预期：菜单保持展开、没有扫描请求或浮层；随后仍可选择快速扫描并收到后端结果
     * 覆盖：触屏长按展开、松手点击抑制、长按后菜单项可操作性
     */
    test('正常 - 触屏长按扫描按钮应该展开菜单且松手不触发扫描', async ({ page, request }) => {
      const priv = await createPrivateRoot(request, 'priv-gallery__scan-menu-longpress');
      try {
        priv.addZipVolume('v');
        await priv.sync();

        const modesResponse = await request.get(`${BASE_URL}/api/scan-modes`);
        expect(modesResponse.ok()).toBeTruthy();
        const modes = (await modesResponse.json()) as Array<{ value: string; label: string }>;
        expect(modes.length).toBeGreaterThanOrEqual(2);
        expect(modes.map((mode) => mode.label)).toEqual(
          expect.arrayContaining(['完整扫描', '快速扫描']),
        );

        await page.goto('/');
        await page.waitForLoadState('networkidle');
        const scanButton = page.locator('#sidebar-scan');
        const box = await scanButton.boundingBox();
        expect(box).not.toBeNull();
        const point = { x: box!.x + box!.width / 2, y: box!.y + box!.height / 2 };
        const cdp = await page.context().newCDPSession(page);
        let scanRequestCount = 0;
        page.on('request', (scanRequest) => {
          if (
            scanRequest.url().endsWith('/api/library-roots/scan') &&
            scanRequest.method() === 'POST'
          ) {
            scanRequestCount += 1;
          }
        });

        await cdp.send('Input.dispatchTouchEvent', {
          type: 'touchStart',
          touchPoints: [point],
        });
        const menu = page.getByRole('menu', { name: '扫描模式' });
        await expect(menu).toBeVisible({ timeout: 2000 });
        await cdp.send('Input.dispatchTouchEvent', {
          type: 'touchEnd',
          touchPoints: [],
        });

        await expect(scanButton).toHaveAttribute('aria-expanded', 'true');
        await expect(menu).toBeVisible();
        await expect(page.getByTestId('scan-mode-label')).toHaveCount(0);
        expect(scanRequestCount).toBe(0);

        const scanResponsePromise = page.waitForResponse(
          (response) =>
            response.url().endsWith('/api/library-roots/scan') && response.request().method() === 'POST',
        );
        await menu.getByRole('menuitem', { name: modes[1]!.label, exact: true }).click();
        const scanResponse = await scanResponsePromise;

        expect(scanResponse.ok()).toBeTruthy();
        expect(scanResponse.request().postDataJSON()).toEqual({ mode: modes[1]!.value });
        expect(await scanResponse.json()).toEqual({ added: 0, updated: 0, removed: 0 });
        await expect(page.getByTestId('scan-mode-label')).toHaveText(`${modes[1]!.label}完成`);
        await expect(page.getByTestId('scan-stat-added')).toHaveText('新增 0');
        await expect(page.getByTestId('scan-stat-updated')).toHaveText('修改 0');
        await expect(page.getByTestId('scan-stat-removed')).toHaveText('删除 0');
      } finally {
        await cleanupPrivateRoot(request, priv);
      }
    });
  });
});

test.describe('ScanOverlay Counts', () => {
  test.afterAll(async ({ request }) => {
    await assertNoStrayRoots(request);
  });

  // 数据生命周期规范：改数据用例只在私有根内进行，且每个用例独占自建根
  //（自建根 + 尾带 mtime + 用完删根）——单根复用会让前序用例遗留的同内容副本
  // 在后续用例的重扫中再次计入去重，破坏「零变更」等摘要计数的确定性。

  /**
   * 正常 - 扫描计数在移动文件后经界面重扫时应该把移动计入修改
   * 场景：私有根单卷扫描后移动 + 改名，通过界面扫描按钮触发重扫
   * 预期：扫描完成浮层显示「修改 1」且新增/删除为 0（移动按指纹匹配更新卷记录计入修改、不入新增）
   * 覆盖：ScanOverlay 修改计数展示、后端 updated 摘要端到端透传
   */
  test('正常 - 扫描计数在移动文件后经界面重扫时应该把移动计入修改', async ({ page, request }) => {
    const priv = await createPrivateRoot(request, 'priv-gallery__scan-overlay-move');
    try {
      const volPath = priv.addZipVolume('v');
      const dir = dirname(volPath);
      const origin = join(dir, 'origin');
      const renamed = join(dir, 'renamed');
      fs.mkdirSync(origin, { recursive: true });
      fs.renameSync(volPath, join(origin, 'v.zip'));
      await priv.sync();

      fs.mkdirSync(renamed);
      fs.renameSync(join(origin, 'v.zip'), join(renamed, 'renamed.zip'));

      await page.goto('/');
      await page.waitForLoadState('networkidle');
      await page.locator('button[aria-label="扫描书库"]').click();

      // 浮层在扫描完成后显示约 3 秒，轮询断言需覆盖完成时机
      await expect(page.getByTestId('scan-stat-updated')).toHaveText('修改 1', { timeout: 10000 });
      await expect(page.getByTestId('scan-stat-added')).toHaveText('新增 0');
      await expect(page.getByTestId('scan-stat-removed')).toHaveText('删除 0');
    } finally {
      await cleanupPrivateRoot(request, priv);
    }
  });

  /**
   * 正常 - 扫描计数在同内容副本经界面重扫时应该三项均为零
   * 场景：私有根内两份同内容 zip（路径字节序决定 a-master 入库），先经 API 完成首次扫描，
   *       再经界面触发重扫（去重条目已稳定）
   * 预期：扫描完成浮层显示新增 0 / 修改 0 / 删除 0——去重条目不计入任何计数
   * 覆盖：ScanOverlay 三项计数渲染、去重条目不进摘要
   */
  test('正常 - 扫描计数在同内容副本经界面重扫时应该三项均为零', async ({ page, request }) => {
    const priv = await createPrivateRoot(request, 'priv-gallery__scan-overlay-dedup');
    try {
      const dir = join(priv.dir, 'dedup');
      fs.mkdirSync(join(dir, 'a-master'), { recursive: true });
      fs.mkdirSync(join(dir, 'z-copy'), { recursive: true });
      const bytes = priv.addZipVolume('dedup-source');
      fs.copyFileSync(bytes, join(dir, 'a-master', 'a.zip'));
      fs.copyFileSync(bytes, join(dir, 'z-copy', 'b.zip'));
      fs.rmSync(bytes, { force: true });

      // 首次扫描：a-master 入库、z-copy 去重
      const first = await request.post(`${BASE_URL}/api/library-roots/scan`, { data: {} });
      expect(first.ok()).toBeTruthy();

      await page.goto('/');
      await page.waitForLoadState('networkidle');
      await page.locator('button[aria-label="扫描书库"]').click();

      await expect(page.getByTestId('scan-stat-added')).toHaveText('新增 0', { timeout: 10000 });
      await expect(page.getByTestId('scan-stat-updated')).toHaveText('修改 0');
      await expect(page.getByTestId('scan-stat-removed')).toHaveText('删除 0');
    } finally {
      await cleanupPrivateRoot(request, priv);
    }
  });

  /**
   * 正常 - 扫描计数在无任何变更重扫时应该三项均为零
   * 场景：私有根单卷库无任何文件变动，经界面触发重复扫描（零变更边界）
   * 预期：扫描完成浮层三项计数均为 0，不出现异常计数
   * 覆盖：ScanOverlay 零值边界渲染
   */
  test('异常 - 扫描计数在无任何变更重扫时应该三项均为零', async ({ page, request }) => {
    const priv = await createPrivateRoot(request, 'priv-gallery__scan-overlay-noop');
    try {
      const dir = join(priv.dir, 'noop');
      fs.mkdirSync(dir, { recursive: true });
      const bytes = priv.addZipVolume('noop-source');
      fs.copyFileSync(bytes, join(dir, 'v.zip'));
      fs.rmSync(bytes, { force: true });
      await priv.sync();

      await page.goto('/');
      await page.waitForLoadState('networkidle');
      await page.locator('button[aria-label="扫描书库"]').click();

      await expect(page.getByTestId('scan-stat-added')).toHaveText('新增 0', { timeout: 10000 });
      await expect(page.getByTestId('scan-stat-updated')).toHaveText('修改 0');
      await expect(page.getByTestId('scan-stat-removed')).toHaveText('删除 0');
    } finally {
      await cleanupPrivateRoot(request, priv);
    }
  });

  /**
   * 异常 - 扫描模式清单接口不可用时快速入口应该禁用且直接单击回退完整扫描
   * 场景：注入 /api/scan-modes 瞬态 500，私有根内有一卷尚未扫描
   * 预期：菜单保留既有业务名称且快速项禁用；直接单击省略 mode，后端按缺省完整模式新增一卷，
   *       浮层使用非空兜底文案「扫描完成」
   * 覆盖：清单失败降级、快速入口禁用、缺省完整模式透传、ScanOverlay 非空兜底
   */
  test('异常 - 扫描模式清单接口不可用时快速入口应该禁用且直接单击回退完整扫描', async ({ page, request }) => {
    const priv = await createPrivateRoot(request, 'priv-gallery__scan-overlay-modes-down');
    let restoreModes: (() => Promise<void>) | undefined;
    try {
      priv.addZipVolume('v');

      restoreModes = await routeTransientFailure(page, '**/api/scan-modes', { status: 500 });

      await page.goto('/');
      await page.waitForLoadState('networkidle');
      const scanButton = page.locator('#sidebar-scan');
      await scanButton.hover();
      const menu = page.getByRole('menu', { name: '扫描模式' });
      await expect(menu.getByRole('menuitem')).toHaveCount(2);
      await expect(menu.getByRole('menuitem', { name: '完整扫描', exact: true })).toBeEnabled();
      await expect(menu.getByRole('menuitem', { name: '快速扫描', exact: true })).toBeDisabled();

      const scanResponsePromise = page.waitForResponse(
        (response) =>
          response.url().endsWith('/api/library-roots/scan') && response.request().method() === 'POST',
      );
      await scanButton.click();
      const scanResponse = await scanResponsePromise;

      expect(scanResponse.ok()).toBeTruthy();
      expect(scanResponse.request().postDataJSON()).toEqual({});
      expect(await scanResponse.json()).toEqual({ added: 1, updated: 0, removed: 0 });
      await expect(page.getByTestId('scan-mode-label')).toHaveText('扫描完成', { timeout: 10000 });
      await expect(page.getByTestId('scan-stat-added')).toHaveText('新增 1');
      await expect(page.getByTestId('scan-stat-updated')).toHaveText('修改 0');
      await expect(page.getByTestId('scan-stat-removed')).toHaveText('删除 0');
    } finally {
      await restoreModes?.();
      await cleanupPrivateRoot(request, priv);
    }
  });
});

test.describe('Multi-Thumbnail API', () => {
  test.beforeAll(async ({ request }) => {
    await ensureSharedRoots(request);
  });

  /**
   * 正常 - 封面缩略图
   * 场景：任一已索引卷（page_count >= 1），请求 num=0
   * 预期：200，Content-Type 是 image/jpeg，body 非空
   * 覆盖：num=0 是封面（首张图），后端把它当 jpg 落盘
   */
  test('正常 - num=0 应返回封面缩略图', async ({ request }) => {
    const { id } = await pickVolumeWithPages(request, 1);
    const res = await request.get(`${BASE_URL}/api/volumes/${id}/thumbnails/0`);
    expect(res.status()).toBe(200);
    expect(res.headers()['content-type']).toMatch(/image\/jpeg/);
    const body = await res.body();
    expect(body.length).toBeGreaterThan(0);
  });

  /**
   * 正常 - num=0 与 num=1 是不同页
   * 场景：多页卷（page_count >= 2），对比 num=0 和 num=1 的字节
   * 预期：两次 200，body 长度均 > 0，且字节不相等
   * 覆盖：num 真正映射到不同页面，不是固定返回首张
   */
  test('正常 - num=1 与 num=0 应返回不同页缩略图', async ({ request }) => {
    const { id } = await pickVolumeWithPages(request, 2);
    const a = await request.get(`${BASE_URL}/api/volumes/${id}/thumbnails/0`);
    const b = await request.get(`${BASE_URL}/api/volumes/${id}/thumbnails/1`);
    expect(a.status()).toBe(200);
    expect(b.status()).toBe(200);
    const aBody = await a.body();
    const bBody = await b.body();
    expect(aBody.length).toBeGreaterThan(0);
    expect(bBody.length).toBeGreaterThan(0);
    expect(Buffer.compare(aBody, bBody)).not.toBe(0);
  });

  /**
   * 异常 - num 越界（>= page_count）
   * 场景：page_count = N 的卷，请求 num = N
   * 预期：400 Bad Request
   * 覆盖：num 必须在 [0, page_count-1] 闭区间，超出明确报错而非 200 + 占位图
   */
  test('异常 - num 越界应返回 400', async ({ request }) => {
    const { id, pageCount } = await pickVolumeWithPages(request, 1);
    const res = await request.get(`${BASE_URL}/api/volumes/${id}/thumbnails/${pageCount}`);
    expect(res.status()).toBe(400);
  });

  /**
   * 异常 - 卷不存在
   * 场景：用一个明显不存在的 id
   * 预期：404
   * 覆盖：路由参数校验在 DB 查不到时返 404 而非 500
   */
  test('异常 - 请求不存在卷的缩略图应返回 404', async ({ request }) => {
    const res = await request.get(`${BASE_URL}/api/volumes/99999999/thumbnails/0`);
    expect(res.status()).toBe(404);
  });

  /**
   * 异常 - 旧路径已废弃
   * 场景：访问旧的 /volumes/:id/thumbnail（单数、无 num）
   * 预期：响应 Content-Type 不是 image/jpeg（SPA fallback 会让请求落到静态资源，
   *       返回 HTML 或 404，绝不能再当缩略图路由）
   * 覆盖：路径重构后旧路径不能继续静默工作，避免前端没及时迁移
   */
  test('异常 - 旧缩略图路径不应再返回图片内容', async ({ request }) => {
    const { id } = await pickVolumeWithPages(request, 1);
    const res = await request.get(`${BASE_URL}/api/volumes/${id}/thumbnail`);
    const ct = res.headers()['content-type'] || '';
    expect(ct).not.toMatch(/^image\/jpeg/);
  });

  /**
   * 正常 - 扫描不污染已索引卷的缓存
   * 场景：先请求缩略图让它落盘（首次懒生成），再触发一次扫描
   *      （保持 zip 文件 mtime 不变 → scanner 走无变更路径，不进 cleanup）
   * 预期：第二次请求同一 num 仍 200
   * 覆盖：scan-all 路径不能把"未变更"卷的缩略图一起清掉（按卷精确失效）
   */
  test('正常 - 扫描后未变更卷的缩略图应仍可请求', async ({ request }) => {
    const { id } = await pickVolumeWithPages(request, 1);

    const first = await request.get(`${BASE_URL}/api/volumes/${id}/thumbnails/0`);
    expect(first.status()).toBe(200);

    const scanRes = await request.post(`${BASE_URL}/api/library-roots/scan`);
    expect(scanRes.ok()).toBeTruthy();
    await new Promise((r) => setTimeout(r, 1500));

    const second = await request.get(`${BASE_URL}/api/volumes/${id}/thumbnails/0`);
    expect(second.status()).toBe(200);
  });

  /**
   * 异常 - num 为负
   * 场景：请求 /thumbnails/-1
   * 预期：400 或 404
   * 覆盖：Axum 路由 :num 是 u32，负数会被路径解析拒绝
   */
  test('异常 - 负数 num 应返回 400 或 404', async ({ request }) => {
    const { id } = await pickVolumeWithPages(request, 1);
    const res = await request.get(`${BASE_URL}/api/volumes/${id}/thumbnails/-1`);
    expect([400, 404]).toContain(res.status());
  });
});
