/**
 * Copyright 2026 Arayuz
 * SPDX-License-Identifier: AGPL-3.0-only
 */

/**
 * 动图显示 e2e
 *
 * 覆盖功能域：动图显示
 *
 * 关键点：
 * - 能力门槛（ImageDecoder 检测）；SmartImage 播放语义（paused | playing）
 * - 单页 / 行填充 / 双页 / 横向连页各模式的动图接入；播放层进度呈现（层常在、暂停停住）
 * - 播放调度（链式现场解码 + 串行节拍）；调试开关；暂停播放图标
 * - 前置：共享动图组由 `ensureSharedRoots` 自愈注册
 */
import { readFile } from 'node:fs/promises';
import {
  test,
  expect,
  ensureSharedRoots,
  resolveSharedVolume,
  openVolumeInReader,
  openAnimVolume,
  openAnimVolumeScroll,
  readCanvasPixel,
  expectRibbonShape,
  sampleRibbonWidths,
  waitForStablePlayback,
  samplePixelChanges,
  expectFrameIntervalsRange,
  expectFrameIntervalsStable,
  scaleMs,
  waitForPerf,
  openNormalVolume,
  getAnimVolumeId,
  centerAnimatedCanvas,
  collectPageErrors,
  routeTransientFailure,
  apiFromRequest,
  BASE_URL,
  startScrollTransitionProbe,
  stopScrollTransitionProbe,
  startImageMountObserver,
  stopImageMountObserver,
  parseImageDebugLines,
  imageDebugLineValue,
  type ScrollTransitionSample,
  type Locator,
  type Page,
  type PerfBaseline,
} from '../fixtures';

// 共享数据基线自愈：任何前序用例删光库根后，本文件用例开始前重建共享组根
test.beforeAll(async ({ request }) => {
  await ensureSharedRoots(request);
});

const ANIM_TITLE = 'zzz_anim_test';
const ANIM_MULTI_TITLE = 'zzz_anim_multi';
const ANIM_RESTART_TITLE = 'zzz_anim_restart';
const ANIM_BIG_TITLE = 'zzz_anim_big';

/** 打开共享动图卷（zzz_anim_test，3 页）并切换到 row_fill 模式（顶层辅助，供行填充相关 describe 共用）；
 *  切模式后的等待按性能基线缩放（等行填充布局与图片加载落地） */
async function openAnimVolumeRowFill(page: Page, perfBaseline: PerfBaseline) {
  await openAnimVolume(page);
  const displaySelect = page.locator('select').first();
  await expect(displaySelect).toBeVisible({ timeout: 3000 });
  await displaySelect.selectOption('row_fill');
  await waitForPerf(page, 1500, perfBaseline);
}

/** 打开指定共享卷（按标题解析，需前置于画廊加载完成）并切换到 row_fill 模式 */
async function openSharedVolumeRowFill(page: Page, title: string, perfBaseline: PerfBaseline) {
  const vol = await resolveSharedVolume(page.request, title);
  await openVolumeInReader(page, vol.row.id, title);
  const displaySelect = page.locator('select').first();
  await expect(displaySelect).toBeVisible({ timeout: 3000 });
  await displaySelect.selectOption('row_fill');
  await waitForPerf(page, 1500, perfBaseline);
}

/**
 * 打开共享动图卷 zzz_anim_restart（12 页：2.gif / 9.gif 为慢动图 2 帧×500ms）并切到横向
 * 连页（scroll）模式。卷由共享动图组物化（mtime 1997-01-01，排在 zzz_anim_multi 之后、
 * zzz_anim_big 之前）。该卷页数大于可见窗口，翻页时会有新页挂载进窗口。
 * 切模式后的等待按性能基线缩放（等换屏与图片加载落地）。
 */
async function openAnimRestartVolumeScroll(page: Page, perfBaseline: PerfBaseline) {
  const vol = await resolveSharedVolume(page.request, ANIM_RESTART_TITLE);
  await openVolumeInReader(page, vol.row.id, ANIM_RESTART_TITLE);
  const displaySelect = page.locator('select').first();
  await expect(displaySelect).toBeVisible({ timeout: 3000 });
  await displaySelect.selectOption('scroll');
  await waitForPerf(page, 1000, perfBaseline);
}

/** 样本里「页码标签仍是旧页、且本屏已冻结」的那一段：换屏过渡期（本屏全部页对象处于冻结） */
function transitionSamples(samples: ScrollTransitionSample[], oldLabel: RegExp): ScrollTransitionSample[] {
  return samples.filter((s) => oldLabel.test(s.label) && s.frozenCount > 0);
}

/** 样本里页码标签首次变为目标页的下标（无则 -1） */
function firstSampleOfPage(samples: ScrollTransitionSample[], target: RegExp): number {
  return samples.findIndex((s) => target.test(s.label));
}

/** 图片工具栏开关（状态栏入口） */
function toolbarToggle(page: Page): Locator {
  return page.locator('[data-testid="toolbar-toggle"]');
}

/** 打开指定共享卷（single 模式）并在状态栏打开图片工具栏开关 */
async function openSharedVolumeWithToolbar(page: Page, title: string): Promise<void> {
  const vol = await resolveSharedVolume(page.request, title);
  await openVolumeInReader(page, vol.row.id, title);
  const toggle = toolbarToggle(page);
  await expect(toggle).toHaveAttribute('data-active', 'false');
  await toggle.click();
  await expect(toggle).toHaveAttribute('data-active', 'true');
}

/** 打开共享动图卷（single 模式）并在状态栏打开图片工具栏开关 */
async function openAnimVolumeWithToolbar(page: Page): Promise<void> {
  await openSharedVolumeWithToolbar(page, ANIM_TITLE);
}

/** 切换显示模式（状态栏第一个下拉是显示模式） */
async function selectDisplayMode(
  page: Page,
  mode: 'single' | 'double' | 'scroll' | 'row_fill',
): Promise<void> {
  const displaySelect = page.locator('select').first();
  await expect(displaySelect).toBeVisible({ timeout: 3000 });
  await displaySelect.selectOption(mode);
}

/**
 * 等本屏全部已挂载图片各呈现一个工具栏层，返回比对通过的图片数量。
 *
 * 工具栏层是图片内部图层：已挂载图片在解冻后按全局开关写入自身工具栏开关，故按「图片数 = 工具栏
 * 层数」比对；滚动窗口同样按当前挂载的图片数比对。
 */
async function expectToolbarsOnAllMountedImages(page: Page, label: string): Promise<number> {
  await expect
    .poll(
      async () => {
        const images = await page.locator('[data-testid="smart-image"]').count();
        const toolbars = await page.locator('[data-testid="smart-image-toolbar"]').count();
        return images > 0 && images === toolbars ? images : -1;
      },
      { timeout: 10000, message: `${label}：已挂载图片应各有一个工具栏层` },
    )
    .toBeGreaterThan(0);
  return page.locator('[data-testid="smart-image"]').count();
}

/**
 * 断言当前屏未就绪（加载中 / 加载失败）的图片都不呈现任何图层，并校验工具栏层只落在已就绪图片上。
 *
 * 统一呈现门：图片未就绪时任何图层都不呈现——工具栏层、下载按钮、播放命中层与外部图层宿主一律
 * 不出现（工具栏不可见）；页面上工具栏层总数应等于已就绪图片数（开关开启时每张已就绪图片各呈现
 * 一个工具栏层）。未就绪图片的盒子可能为 0 尺寸，故按元素数量判定，不按可见性判定。
 */
async function expectNoLayersOnUnreadyImages(
  page: Page,
  state: 'loading' | 'failed',
  label: string,
): Promise<void> {
  const stateText = state === 'loading' ? '加载中' : '加载失败';
  const images = page.locator(`[data-testid="smart-image"][data-load-state="${state}"]`);
  await expect
    .poll(async () => images.count(), { timeout: 8000, message: `${label}：应出现${stateText}的图片` })
    .toBeGreaterThan(0);

  const count = await images.count();
  for (let index = 0; index < count; index += 1) {
    const image = images.nth(index);
    await expect(
      image.locator('[data-testid="smart-image-toolbar"]'),
      `${label}：${stateText}图片不应呈现工具栏层`,
    ).toHaveCount(0);
    await expect(
      image.locator('[data-testid="smart-image-download"]'),
      `${label}：${stateText}图片不应呈现下载按钮`,
    ).toHaveCount(0);
    await expect(
      image.locator('[data-testid="smart-image-play-layer"]'),
      `${label}：${stateText}图片不应呈现播放命中层`,
    ).toHaveCount(0);
    await expect(
      image.locator('[data-testid="smart-image-layer-host"]'),
      `${label}：${stateText}图片不应呈现外部图层`,
    ).toHaveCount(0);
  }

  // 工具栏层只出现在已就绪图片上
  await expect
    .poll(
      async () => {
        const ready = await page.locator('[data-testid="smart-image"][data-load-state="ready"]').count();
        const toolbars = await page.locator('[data-testid="smart-image-toolbar"]').count();
        return toolbars === ready ? ready : -1;
      },
      { timeout: 5000, message: `${label}：工具栏层只应出现在已就绪图片上` },
    )
    .toBeGreaterThanOrEqual(0);
}

/**
 * 断言行填充只挂载经批量取页初始化完成的页：本次布局落定后，行填充容器内不存在未就绪（加载中 /
 * 加载失败）的页视图，出现的每个 `row-fill-page` 都带一个已就绪图片。
 *
 * 行填充先经批量取页把页放进图片保管并等初始化结束，再一次性挂载整屏页视图；批量取页失败
 * （如命中已在别处失败的页）时布局失败、保持现场，不挂载任何页。故「落定」= 已挂载页视图的
 * 图片全部就绪，或（无页挂载时）布局消息转失败；未就绪页视图持续存在即超时失败。
 */
async function expectRowFillOnlyMountedReadyPages(page: Page, label: string): Promise<void> {
  const mountedImages = page.locator('[data-testid="row-fill-container"] [data-testid="smart-image"]');
  const readyImages = page.locator(
    '[data-testid="row-fill-container"] [data-testid="smart-image"][data-load-state="ready"]',
  );
  const failedLayoutMessage = page
    .locator('[data-testid="reader-message"][data-status="failed"]')
    .filter({ hasText: '计算布局' });

  await expect
    .poll(
      async () => {
        const mounted = await mountedImages.count();
        const ready = await readyImages.count();
        if (mounted > 0 && mounted === ready) return 'mounted';
        if (mounted === 0 && (await failedLayoutMessage.count()) > 0) return 'layout-failed';
        return '';
      },
      { timeout: 15000, message: `${label}：行填充布局应落定，且已挂载页视图的图片应全部就绪` },
    )
    .toMatch(/^(mounted|layout-failed)$/);

  // 出现的每一页都带一个已就绪图片（页视图与图片一一对应）
  const pages = page.locator('[data-testid="row-fill-page"]');
  const pageCount = await pages.count();
  for (let index = 0; index < pageCount; index += 1) {
    await expect(
      pages.nth(index).locator('[data-testid="smart-image"][data-load-state="ready"]'),
      `${label}：第 ${index} 个行填充页应为已就绪图片`,
    ).toHaveCount(1);
  }
}

/** 点一次工具栏的下载按钮，取回浏览器下载的文件名与字节 */
async function downloadOnce(page: Page, button: Locator): Promise<{ name: string; bytes: Buffer }> {
  const [download] = await Promise.all([page.waitForEvent('download'), button.click()]);
  const path = await download.path();
  expect(path, '下载应落盘（浏览器下载事件应携带文件）').not.toBeNull();
  return { name: download.suggestedFilename(), bytes: await readFile(path!) };
}

test.describe('能力门槛（ImageDecoder 检测）', () => {
  test.beforeAll(async ({ request }) => {
    await ensureSharedRoots(request);
  });

  /**
   * 正常 - 入口能力检测通过时应用正常进入
   * 场景：Chromium 默认支持 ImageDecoder，直接打开画廊
   * 预期：画廊正常渲染（volume-card 可见），能力说明页不出现
   * 覆盖：App 入口 'ImageDecoder' in window 检测 → 走正常渲染分支
   */
  test('正常 - 支持 ImageDecoder 时应用正常进入画廊', async ({ page }) => {
    await page.goto('/');
    await page.waitForLoadState('networkidle');
    await expect(page.locator('[data-testid="volume-card"]').first()).toBeVisible({ timeout: 10000 });
    await expect(page.locator('[data-testid="capability-gate"]')).not.toBeVisible();
  });

  /**
   * 异常 - 浏览器不支持 ImageDecoder 时显示能力说明页
   * 场景：addInitScript 删除 window.ImageDecoder 后打开应用
   * 预期：capability-gate 可见，应用主体（画廊/侧边栏）不渲染
   * 覆盖：入口硬拦截分支（无继续入口）
   */
  test('异常 - 不支持 ImageDecoder 时显示能力说明页且应用主体不渲染', async ({ page }) => {
    await page.addInitScript(() => {
      // 模拟不支持 WebCodecs 的浏览器
      // @ts-expect-error 删除只读接口
      delete window.ImageDecoder;
    });
    await page.goto('/');
    await page.waitForLoadState('networkidle');
    const gate = page.locator('[data-testid="capability-gate"]');
    await expect(gate).toBeVisible({ timeout: 10000 });
    await expect(gate).toContainText('不支持动图显示');
    await expect(page.locator('[data-testid="volume-card"]')).toHaveCount(0);
    await expect(page.locator('[data-testid="reader-view"]')).toHaveCount(0);
  });
});

test.describe('单页模式动图显示（SmartImage 播放层进度呈现）', () => {
  test.beforeAll(async ({ request }) => {
    await ensureSharedRoots(request);
  });

  /**
   * 正常 - 单页动图自动播放且播放层常在、进度条随帧推进
   * 场景：打开动图测试卷（第 1 页 = 动画 GIF），默认 single 模式（未开启手动播放）
   * 预期：smart-image data-kind=animated，canvas data-state=playing；播放层
   *       smart-image-play-layer 常在（已就绪动图即存在，与「允许手动播放」开关无关），
   *       层内播放按钮不显示（播放中且开关不允许）；进度条 smart-image-play-progress
   *       常显且几何合规（距画面底缘 2px、水平居中、宽 = min(60% 显示宽度, 280px)、
   *       高 4px），填充宽度随播放推进（多轮采样出现非零与 ≥2 种宽度 = 0..1 循环
   *       推进回绕归 0，非静态残留）
   * 覆盖：播放层求值（已就绪动图即常在，不受开关影响）+ 进度呈现（常显、帧推进直写、
   *       回绕归 0）+ 播放按钮条件显示（仅暂停且开关允许）
   */
  test('正常 - 单页动图自动播放且播放层常在、进度条随帧推进', async ({ page, perfBaseline }) => {
    await openAnimVolume(page);

    const smartImage = page.locator('[data-testid="smart-image"][data-kind="animated"]');
    await expect(smartImage).toBeVisible({ timeout: 5000 });
    await expect(smartImage.locator('canvas[data-state="playing"]')).toBeVisible({ timeout: 5000 });

    // 播放层常在（开关无关）；层内播放按钮不显示（播放中且开关不允许）
    await expect(smartImage.locator('[data-testid="smart-image-play-layer"]')).toHaveCount(1, { timeout: 5000 });
    await expect(smartImage.locator('[data-testid="smart-image-play-badge"]')).toHaveCount(0);

    // 进度条常显 + 几何（距画面底缘 2px、水平居中、比例上限、高 4px）
    const progress = smartImage.locator('[data-testid="smart-image-play-progress"]');
    await expect(progress).toBeVisible({ timeout: 5000 });
    await expectRibbonShape(progress);

    // 宽度随播放推进：跨多轮循环采样（2 帧 100ms GIF，一轮 200ms；采样 12 次 × 100ms
    // 覆盖 6 轮），收集填充宽度集合——出现非零且出现 ≥2 种宽度 = 进度随播放循环从 0
    // 走满 100% 再归零（循环推进），而非静态残留
    await waitForPerf(page, 300, perfBaseline);
    const samples = await sampleRibbonWidths(progress, 12);
    expect(samples.some((w) => w > 0), '采样中应出现非零进度宽度（播放推进）').toBe(true);
    expect(new Set(samples).size, '采样应出现 ≥2 种宽度（循环推进 0→100→0）').toBeGreaterThanOrEqual(2);
  });

  /**
   * 正常 - 单页动画 WebP 页自动播放且播放层进度条可见
   * 场景：动画卷第 1 页（GIF）按 ArrowRight 翻到第 2 页（动画 WebP）
   * 预期：smart-image data-kind=animated + canvas data-state=playing，
   *       播放层与层内进度条可见
   * 覆盖：动画 WebP 检测与播放器路径 + 播放层进度呈现
   */
  test('正常 - 单页动画 WebP 页自动播放且播放层进度条可见', async ({ page, perfBaseline }) => {
    await openAnimVolume(page);

    await page.keyboard.press('ArrowRight');
    await waitForPerf(page, 600, perfBaseline);

    const smartImage = page.locator('[data-testid="smart-image"][data-kind="animated"]');
    await expect(smartImage).toBeVisible({ timeout: 5000 });
    await expect(smartImage.locator('canvas[data-state="playing"]')).toBeVisible({ timeout: 5000 });
    await expect(smartImage.locator('[data-testid="smart-image-play-progress"]')).toBeVisible({ timeout: 5000 });
  });

  /**
   * 异常 - 单页静态图不呈现播放层与进度条
   * 场景：打开普通静态卷（PNG 页），single 模式
   * 预期：smart-image data-kind=static（<img> 渲染），播放层与层内进度条不呈现
   * 覆盖：静态路径不进播放器，播放层求值只含已就绪动图
   */
  test('异常 - 单页静态图按静态渲染且不呈现播放层与进度条', async ({ page }) => {
    await openNormalVolume(page);

    const smartImage = page.locator('[data-testid="smart-image"][data-kind="static"]');
    await expect(smartImage).toBeVisible({ timeout: 5000 });
    await expect(smartImage.locator('img')).toBeVisible({ timeout: 5000 });
    await expect(smartImage.locator('[data-testid="smart-image-play-layer"]')).toHaveCount(0);
    await expect(smartImage.locator('[data-testid="smart-image-play-progress"]')).toHaveCount(0);
  });

  /**
   * 异常 - 静态 GIF（单帧）按普通图处理
   * 场景：动画卷翻到第 3 页（static.gif，单帧 GIF）
   * 预期：smart-image data-kind=static（<img> 渲染），无 canvas、无 data-state，
   *       播放层与层内进度条不呈现
   * 覆盖：GIF 字节级检测——图像描述符数 = 1 → 静态路径
   */
  test('异常 - 静态 GIF 单帧按普通图处理', async ({ page }) => {
    await openAnimVolume(page);

    // 翻到第 3 页（static.gif）：逐次确认页码落地再按下一次（忙时到达的触发会被丢弃）
    await page.keyboard.press('ArrowRight');
    await expect(page.locator('[data-testid="pager-label"]')).toHaveText(/2\s*\/\s*3/, { timeout: 5000 });
    await page.keyboard.press('ArrowRight');
    await expect(page.locator('[data-testid="pager-label"]')).toHaveText(/3\s*\/\s*3/, { timeout: 5000 });

    const smartImage = page.locator('[data-testid="smart-image"][data-kind="static"]');
    await expect(smartImage).toBeVisible({ timeout: 5000 });
    await expect(smartImage.locator('img')).toBeVisible({ timeout: 5000 });
    await expect(smartImage.locator('canvas')).toHaveCount(0);
    await expect(smartImage.locator('[data-testid="smart-image-play-progress"]')).toHaveCount(0);
  });

  /**
   * 正常 - 翻页离开动图页后播放停止（组件卸载），返回后恢复
   * 场景：第 1 页动图播放中按 ArrowRight 翻到第 2 页（仍是动图），再翻回
   * 预期：翻页瞬间旧组件卸载；回到动图页后 data-state=playing 恢复播放、
   *       播放层与层内进度条恢复呈现
   * 覆盖：翻走卸载（旧实例清理）→ 返回新实例加载后经 resume 指令自动播放并重挂播放层
   */
  test('正常 - 翻页离开动图页后返回播放层与进度条恢复', async ({ page, perfBaseline }) => {
    await openAnimVolume(page);

    const canvas = page.locator('[data-testid="smart-image"] canvas[data-state="playing"]');
    await expect(canvas).toBeVisible({ timeout: 5000 });

    // 翻到第 2 页（动画 WebP）再翻回第 1 页
    await page.keyboard.press('ArrowRight');
    await waitForPerf(page, 500, perfBaseline);
    await page.keyboard.press('ArrowLeft');
    await waitForPerf(page, 500, perfBaseline);

    const smartImage = page.locator('[data-testid="smart-image"][data-kind="animated"]');
    await expect(smartImage.locator('canvas[data-state="playing"]')).toBeVisible({ timeout: 5000 });
    await expect(smartImage.locator('[data-testid="smart-image-play-progress"]')).toBeVisible({ timeout: 5000 });
  });
});

test.describe('行填充模式动图（SmartImage 交互）', () => {
  test.beforeAll(async ({ request }) => {
    await ensureSharedRoots(request);
  });

  /**
   * 正常 - 行填充动图初始暂停且点击依次播放/暂停/继续播放
   * 场景：动图卷（anim.gif / anim.webp / static.gif）切到 row_fill 模式，
   *       SmartImage 初始暂停渲染全部 3 页（画面停首帧、正中显示播放图标）
   * 预期：2 个动图 data-kind=animated 且 canvas data-state=paused（初始暂停，画面停首帧）；
   *       播放命中层常驻（暂停与播放都在），点击画面正中（= 播放图标所在位置，点击由命中层
   *       消费）→ playing 且图标消失、命中层仍在 → 再点击 → paused（按帧停止，最多多推进
   *       一帧：等一个帧间隔后连续采样两次像素完全一致 = 画面不再变化）→ 再点击 → playing
   *       （继续推进，帧推进采样红/蓝交替）
   * 覆盖：SmartImage 按「允许手动播放」自持点击切换（paused → resume()；playing → pause()，
   *       与 ref 命令共用同一套播放状态驱动）；点击落在播放图标覆盖区域仍切换播放
   */
  test('正常 - 行填充动图初始暂停且点击依次播放/暂停/继续播放', async ({ page, perfBaseline }) => {
    await openAnimVolumeRowFill(page, perfBaseline);

    // 行填充渲染全部 3 页：2 个动图 + 1 个静态，多图并发渲染无异常
    const animatedImages = page.locator('[data-testid="smart-image"][data-kind="animated"]');
    await expect(animatedImages).toHaveCount(2, { timeout: 5000 });
    await expect(page.locator('[data-testid="smart-image"][data-kind="static"]')).toHaveCount(1, { timeout: 5000 });

    // 第一个动图（anim.gif）：初始暂停（画面停首帧），正中显示暂停态播放图标
    const gifCanvas = animatedImages.first().locator('canvas');
    await expect(gifCanvas).toHaveAttribute('data-state', 'paused', { timeout: 5000 });
    const gifBadge = animatedImages.first().locator('[data-testid="smart-image-play-badge"]');
    await expect(gifBadge).toHaveCount(1, { timeout: 5000 });

    // 播放命中层：可手动播放的就绪动图为常驻命中层（铺满整图，不随播放状态消失），点击由该层消费
    const gifPlayLayer = animatedImages.first().locator('[data-testid="smart-image-play-layer"]');
    await expect(gifPlayLayer).toHaveCount(1, { timeout: 5000 });

    // 点击画面正中（播放图标所在位置）→ 播放：图标随播放状态消失、命中层仍在
    const badgeBox = await gifBadge.boundingBox();
    expect(badgeBox).not.toBeNull();
    await page.mouse.click(badgeBox!.x + badgeBox!.width / 2, badgeBox!.y + badgeBox!.height / 2);
    await expect(gifCanvas).toHaveAttribute('data-state', 'playing', { timeout: 5000 });
    await expect(gifBadge).toHaveCount(0, { timeout: 5000 });
    await expect(gifPlayLayer).toHaveCount(1, { timeout: 5000 });

    // 再点击命中层 → 暂停（按帧停止：播放链在下一个帧检查点退出，最多多推进一帧）
    await gifPlayLayer.click();
    await expect(gifCanvas).toHaveAttribute('data-state', 'paused', { timeout: 5000 });

    // 冻结验证：先等一个帧间隔（100ms/帧）让在途帧画完（按性能基线缩放），再连续采样两次像素
    // （间隔 150ms，采样间隔固定）——完全一致 = 画面不再持续变化（无 rAF 推进）
    await waitForPerf(page, 150, perfBaseline);
    const frozenP1 = await readCanvasPixel(gifCanvas);
    await page.waitForTimeout(150);
    const frozenP2 = await readCanvasPixel(gifCanvas);
    expect(frozenP1, '暂停帧像素应可读').not.toBeNull();
    expect(frozenP2, '暂停后画面应冻结（两次采样像素一致）').toEqual(frozenP1);

    // 再点击命中层 → 继续播放（从暂停帧恢复推进，帧推进采样出现红/蓝交替）
    await gifPlayLayer.click();
    await expect(gifCanvas).toHaveAttribute('data-state', 'playing', { timeout: 5000 });
    const colors = new Set<string>();
    for (let i = 0; i < 4; i++) {
      const p = await readCanvasPixel(gifCanvas);
      if (p) colors.add(`${p[0]},${p[1]},${p[2]}`);
      await page.waitForTimeout(60);
    }
    expect(colors.size, '继续播放后帧应推进（采样出现红/蓝 ≥2 色）').toBeGreaterThanOrEqual(2);
  });

  /**
   * 正常 - 行填充动画 WebP 初始暂停且可点击播放/暂停
   * 场景：同一布局中第 2 个动图 = anim.webp（第 2 页）
   * 预期：canvas data-state=paused → 点击播放命中层 → playing → 点击命中层 → paused
   * 覆盖：动画 WebP 在行填充模式下的检测与交互（独立于 GIF 用例）
   */
  test('正常 - 行填充动画 WebP 初始暂停且可点击播放/暂停', async ({ page, perfBaseline }) => {
    await openAnimVolumeRowFill(page, perfBaseline);

    const animatedImages = page.locator('[data-testid="smart-image"][data-kind="animated"]');
    await expect(animatedImages).toHaveCount(2, { timeout: 5000 });

    // 页序 natord：第 1 个动图 = anim.gif，第 2 个 = anim.webp
    const webpCanvas = animatedImages.nth(1).locator('canvas');
    await expect(webpCanvas).toHaveAttribute('data-state', 'paused', { timeout: 5000 });
    const webpPlayLayer = animatedImages.nth(1).locator('[data-testid="smart-image-play-layer"]');

    await webpPlayLayer.click();
    await expect(webpCanvas).toHaveAttribute('data-state', 'playing', { timeout: 5000 });

    await webpPlayLayer.click();
    await expect(webpCanvas).toHaveAttribute('data-state', 'paused', { timeout: 5000 });
  });

  /**
   * 正常 - 行填充点击暂停后再次点击应从暂停帧继续播放（而非从头重播）
   * 场景：zzz_anim_multi 卷（6 页，2.gif 为 2 帧×500ms 慢动图）切到 row_fill 模式，
   *       点击该动图播放 → 等到帧1（蓝）出现后再等到帧0（红）出现时点击暂停 →
   *       暂停位置停在帧0 之后（播放链位置 = 帧0 已给、下一帧为帧1）
   * 预期：暂停后画面冻结在帧0（红）——即停在当前帧而非回首帧重绘；再次点击 → 立即推进到
   *       帧1（蓝），250ms 内画面变色（= 从暂停帧「继续」）；若为「从头重播」则先重绘帧0
   *       （红，画面无变化）、需停满一个帧时长（500ms）才到帧1，二分窗口可区分「继续」与「重播」
   * 覆盖：点击恢复经 resume() 从暂停帧继续（播放位置不归零）；500ms 帧时长为「识别目标帧 →
   *       点击暂停」与「恢复后即时推进」提供充足时间窗口
   */
  test('正常 - 行填充点击暂停后再次点击从暂停帧继续播放（而非从头重播）', async ({ page, perfBaseline }) => {
    await openSharedVolumeRowFill(page, ANIM_MULTI_TITLE, perfBaseline);

    // zzz_anim_multi：1.gif 静态、2.gif 慢动图（2 帧×500ms）→ 唯一动图即该页
    const gifCanvas = page.locator('[data-testid="smart-image"][data-kind="animated"]').first().locator('canvas');
    await expect(gifCanvas).toHaveAttribute('data-state', 'paused', { timeout: 5000 });
    const gifPlayLayer = page
      .locator('[data-testid="smart-image"][data-kind="animated"]')
      .first()
      .locator('[data-testid="smart-image-play-layer"]');

    // 点击播放命中层
    await gifPlayLayer.click();
    await expect(gifCanvas).toHaveAttribute('data-state', 'playing', { timeout: 5000 });

    // 等到帧1（蓝）出现，再等到帧0（红）再现时点击暂停 → 暂停位置 = 帧0 之后
    await expect
      .poll(async () => (await readCanvasPixel(gifCanvas))?.[2] ?? 0, { timeout: 5000, intervals: [10, 20, 30, 50] })
      .toBeGreaterThan(200);
    await expect
      .poll(async () => (await readCanvasPixel(gifCanvas))?.[0] ?? 0, { timeout: 5000, intervals: [10, 20, 30, 50] })
      .toBeGreaterThan(200);
    await gifPlayLayer.click();
    await expect(gifCanvas).toHaveAttribute('data-state', 'paused', { timeout: 5000 });

    // 暂停帧 = 帧0（红）：停在当前帧（非回首帧重绘的蓝）
    const frozen = await readCanvasPixel(gifCanvas);
    expect(frozen).not.toBeNull();
    expect(frozen![2], '暂停画面应为帧0（红），蓝通道低').toBeLessThan(60);

    // 再次点击命中层 → 从暂停帧继续：立即推进到帧1（蓝，250ms 内变色）；从头重播则需停满 500ms
    await gifPlayLayer.click();
    await expect(gifCanvas).toHaveAttribute('data-state', 'playing', { timeout: 5000 });
    await expect
      .poll(
        async () => {
          const p = await readCanvasPixel(gifCanvas);
          return p ? p[2]! > 200 && p[0]! < 60 : false;
        },
        { timeout: 250, intervals: [10, 20, 30, 50] },
      )
      .toBe(true);
  });

  /**
   * 正常 - 行填充动图首帧已绘制且 canvas 尺寸按图片比例
   * 场景：行填充模式 2 个动图（anim.gif 2×2、anim.webp 1×1）均初始暂停
   * 预期：canvas 位图宽高 = 图片实际尺寸（非默认 300×150），
   *       canvas.style.aspectRatio 已设置（非空、比例 ≈ 1:1），
   *       首帧像素非全黑（首帧画面真实绘制，非黑块）
   * 覆盖：首帧绘制在 canvas 挂载后执行（若在 setKind 之前同步绘制，canvasRef
   *       为 null → 全黑 + 300×150 + aspectRatio 为空）；像素采样 + 尺寸/比例双重断言
   */
  test('正常 - 行填充动图首帧已绘制且 canvas 尺寸按图片比例', async ({ page, perfBaseline }) => {
    await openAnimVolumeRowFill(page, perfBaseline);

    const animatedImages = page.locator('[data-testid="smart-image"][data-kind="animated"]');
    await expect(animatedImages).toHaveCount(2, { timeout: 5000 });

    for (let i = 0; i < 2; i++) {
      const canvas = animatedImages.nth(i).locator('canvas');
      await expect(canvas).toHaveAttribute('data-state', 'paused', { timeout: 5000 });

      // 像素采样 + 尺寸/比例探针（fixture 均 1:1 纯色帧）
      const probe = await canvas.evaluate((c: HTMLCanvasElement) => {
        const ctx = c.getContext('2d');
        if (!ctx) return { width: 0, height: 0, ratio: 0, aspectRatio: '', nonBlackRatio: 0 };
        const { width, height } = c;
        const data = ctx.getImageData(0, 0, width, height).data;
        let nonBlack = 0;
        const total = width * height;
        for (let k = 0; k < data.length; k += 4) {
          if (data[k]! > 16 || data[k + 1]! > 16 || data[k + 2]! > 16) nonBlack += 1;
        }
        return {
          width,
          height,
          ratio: height > 0 ? width / height : 0,
          aspectRatio: c.style.aspectRatio,
          nonBlackRatio: total > 0 ? nonBlack / total : 0,
        };
      });

      // 首帧已绘制：像素非全黑（未绘制时 canvas 全黑，断言必失败）
      expect(probe.nonBlackRatio, `第 ${i} 个动图首帧应已绘制（非全黑）`).toBeGreaterThan(0.5);
      // 尺寸按图片真实比例：fixture 均为 1:1，默认 300×150（2:1）必失败
      expect(probe.width, `第 ${i} 个动图 canvas 位图宽度应为图片实际宽度`).toBeGreaterThan(0);
      expect(probe.height).toBeGreaterThan(0);
      expect(Math.abs(probe.ratio - 1)).toBeLessThanOrEqual(0.1);
      // aspectRatio 已设置且解析比例 ≈ 1（未设置时为空字符串）
      expect(probe.aspectRatio, `第 ${i} 个动图应设置 canvas.style.aspectRatio`).toMatch(/^\d+\s*\/\s*\d+$/);
      const [aw, ah] = probe.aspectRatio.split('/').map((s) => parseFloat(s));
      expect(Math.abs(aw / ah - 1)).toBeLessThanOrEqual(0.1);
    }
  });

  /**
   * 异常 - 行填充模式点击静态图无状态变化且页面无报错
   * 场景：同一布局中 static.gif（单帧）按静态渲染；点击它
   * 预期：data-kind 保持 static、无 canvas / 无 data-state、img 仍显示、
   *       静态图不呈现播放层与进度条（点击前后一致）、页面无 pageerror
   *       （点击对静态图零副作用：不触发播放/暂停、无图层呈现变化）
   * 覆盖：SmartImage 手动播放点击仅对动图生效（静态图直接无操作）+ 错误静默处理
   */
  test('异常 - 行填充点击静态图无状态变化且页面无报错', async ({ page, perfBaseline }) => {
    const errors = collectPageErrors(page);

    await openAnimVolumeRowFill(page, perfBaseline);

    const staticImage = page.locator('[data-testid="smart-image"][data-kind="static"]');
    await expect(staticImage).toHaveCount(1, { timeout: 5000 });
    await expect(staticImage.locator('img')).toBeVisible({ timeout: 5000 });

    // 点击静态图：无副作用（无播放层与进度条 + 状态不变）；点击后的观察缓冲按性能基线缩放
    await expect(staticImage.locator('[data-testid="smart-image-play-layer"]')).toHaveCount(0);
    await staticImage.click();
    await waitForPerf(page, 300, perfBaseline);
    await expect(staticImage).toHaveAttribute('data-kind', 'static');
    await expect(staticImage.locator('canvas')).toHaveCount(0);
    await expect(staticImage.locator('img')).toBeVisible();
    await expect(staticImage.locator('[data-testid="smart-image-play-layer"]')).toHaveCount(0);
    await expect(staticImage.locator('[data-testid="smart-image-play-progress"]')).toHaveCount(0);

    // 页面无报错
    expect(errors).toHaveLength(0);
  });

  /**
   * 正常 - 行填充两个动图各自呈现并推进自己的进度条（暂停停住、互不牵动）
   * 场景：动图卷 row_fill 模式（2 动图 + 1 静态）：初始未点击播放 → 点击 anim.gif
   *       播放 → 点击 anim.webp 播放 → 再点击 anim.gif 暂停
   * 预期：初始暂停 → 两个动图各自进度条常显、填充停住（暂停停在当前帧进度）；点击 anim.gif
   *       播放 → 其填充采样推进（非零 + ≥2 种宽度），anim.webp 进度条仍常显且
   *       填充停住不变（暂停不受他图播放牵动）；点击 anim.webp 播放 → 其填充
   *       也推进；再点击 anim.gif 暂停 → 其填充停住（缓冲后连续两次采样一致），
   *       anim.webp 继续推进（每实例各自呈现自己的进度，无跨实例仲裁）
   * 覆盖：进度呈现每实例独立 + 常显（暂停停在当前帧进度）+ 帧推进直写填充宽度
   */
  test('正常 - 行填充两个动图各自呈现并推进自己的进度条（暂停停住、互不牵动）', async ({ page, perfBaseline }) => {
    await openAnimVolumeRowFill(page, perfBaseline);

    const animatedImages = page.locator('[data-testid="smart-image"][data-kind="animated"]');
    await expect(animatedImages).toHaveCount(2, { timeout: 5000 });
    const gifCanvas = animatedImages.first().locator('canvas');
    const webpCanvas = animatedImages.nth(1).locator('canvas');
    const gifPlayLayer = animatedImages.first().locator('[data-testid="smart-image-play-layer"]');
    const webpPlayLayer = animatedImages.nth(1).locator('[data-testid="smart-image-play-layer"]');
    const gifProgress = animatedImages.first().locator('[data-testid="smart-image-play-progress"]');
    const webpProgress = animatedImages.nth(1).locator('[data-testid="smart-image-play-progress"]');

    // 预置确认：初始暂停未点击播放 → 两动图进度条各自常显、填充停住（暂停停在当前帧
    // 进度——anim.gif 经打开卷的 single 模式起播过、切换显示模式时暂停，本体按标签组复用
    // 携带暂停进度；anim.webp 从未播放、进度为 0。两图取值互不牵动，断言各自停住即可）
    await expect(gifCanvas).toHaveAttribute('data-state', 'paused', { timeout: 5000 });
    await expect(webpCanvas).toHaveAttribute('data-state', 'paused', { timeout: 5000 });
    await expect(gifProgress).toBeVisible({ timeout: 5000 });
    await expect(webpProgress).toBeVisible({ timeout: 5000 });
    const gifBefore = await sampleRibbonWidths(gifProgress, 1);
    const webpBefore = await sampleRibbonWidths(webpProgress, 1);

    // 点击 anim.gif 播放 → 直读事实：gif 填充推进；webp 填充停住不变（暂停不受他图播放牵动）
    await gifPlayLayer.click();
    await expect(gifCanvas).toHaveAttribute('data-state', 'playing', { timeout: 5000 });
    const gifAdvancing = await sampleRibbonWidths(gifProgress, 6);
    expect(gifAdvancing.some((w) => w > 0), 'anim.gif 进度填充应随播放推进（非零宽度）').toBe(true);
    expect(new Set(gifAdvancing).size, 'anim.gif 进度填充宽度应推进（≥2 种宽度）').toBeGreaterThanOrEqual(2);
    expect(await sampleRibbonWidths(webpProgress, 1), 'anim.webp 未播放，填充应停住不变').toEqual(webpBefore);

    // 点击 anim.webp 播放 → 其填充也推进
    await webpPlayLayer.click();
    await expect(webpCanvas).toHaveAttribute('data-state', 'playing', { timeout: 5000 });
    const webpAdvancing = await sampleRibbonWidths(webpProgress, 6);
    expect(webpAdvancing.some((w) => w > 0), 'anim.webp 进度填充应随播放推进（非零宽度）').toBe(true);
    expect(new Set(webpAdvancing).size, 'anim.webp 进度填充宽度应推进（≥2 种宽度）').toBeGreaterThanOrEqual(2);

    // 再点击 anim.gif 暂停 → 缓冲一个帧间隔（按帧停止，最多多推进一帧；按性能基线缩放）
    // 后连续两次采样一致 = 填充停住；anim.webp 继续推进（无跨实例仲裁）
    await gifPlayLayer.click();
    await expect(gifCanvas).toHaveAttribute('data-state', 'paused', { timeout: 5000 });
    await waitForPerf(page, 200, perfBaseline);
    const frozenA = await sampleRibbonWidths(gifProgress, 1);
    const frozenB = await sampleRibbonWidths(gifProgress, 1);
    expect(frozenA, 'anim.gif 暂停后进度填充应停住（连续两次采样一致）').toEqual(frozenB);
    const webpStill = await sampleRibbonWidths(webpProgress, 6);
    expect(webpStill.some((w) => w > 0), 'anim.gif 暂停不影响 anim.webp 的进度推进').toBe(true);
    expect(new Set(webpStill).size, 'anim.webp 进度填充宽度应继续推进（≥2 种宽度）').toBeGreaterThanOrEqual(2);
  });

  /**
   * 正常 - 行填充全部动图初始暂停未点击播放时进度条常显且停住
   * 场景：动图卷 row_fill 模式，所有动图保持初始「暂停」态（画面停首帧），从未点击播放
   * 预期：2 个动图 canvas data-state 均为 paused；进度条常显（每个动图各呈现一个进度
   *       轨道），填充停住——暂停停在当前帧进度（常显不依赖播放中；打开卷的 single
   *       模式起播过的动图按本体地址复用携带暂停进度，其余为 0）
   * 覆盖：进度呈现常显时机——已就绪动图即常显，暂停停在当前帧进度
   */
  test('正常 - 行填充全部动图初始暂停未点击播放时进度条常显且停住', async ({ page, perfBaseline }) => {
    await openAnimVolumeRowFill(page, perfBaseline);

    const animatedImages = page.locator('[data-testid="smart-image"][data-kind="animated"]');
    await expect(animatedImages).toHaveCount(2, { timeout: 5000 });
    // 全部动图初始暂停
    await expect(async () => {
      const states = await animatedImages.locator('canvas').evaluateAll((cs) =>
        cs.map((c) => c.getAttribute('data-state')),
      );
      expect(states).toEqual(['paused', 'paused']);
    }).toPass({ timeout: 5000 });

    // 进度条常显：每个动图各呈现一个进度轨道，填充停住（连续两次采样一致）
    await expect(animatedImages.locator('[data-testid="smart-image-play-progress"]')).toHaveCount(2, { timeout: 5000 });
    for (const index of [0, 1]) {
      const pausedA = await sampleRibbonWidths(
        animatedImages.nth(index).locator('[data-testid="smart-image-play-progress"]'),
        1,
      );
      const pausedB = await sampleRibbonWidths(
        animatedImages.nth(index).locator('[data-testid="smart-image-play-progress"]'),
        1,
      );
      expect(pausedA, `第 ${index} 个动图暂停时进度填充应停住（连续两次采样一致）`).toEqual(pausedB);
    }
  });
});

test.describe('双页模式动图回归', () => {
  test.beforeAll(async ({ request }) => {
    await ensureSharedRoots(request);
  });

  /**
   * 正常 - 双页模式动图页经 SmartImage 显示并自动播放且两侧各自显示进度条
   * 场景：动画卷切到 double 模式（第 1 页跨页 = anim.gif + anim.webp）
   * 预期：两页各渲染一个 SmartImage（data-kind=animated + canvas）且 canvas 自动播放（帧推进）；
   *       两侧动图各自显示自己的进度条（进度呈现按实例独立，不归拢到状态栏）——
   *       每侧进度条常显、几何合规且填充随播放推进（非零 + ≥2 种宽度）
   * 覆盖：DoubleMode 统一走 SmartImage + 挂载后 resume 播放指令；进度呈现由播放层
   *       自持——每实例各自呈现自己的进度，无跨实例仲裁
   */
  test('正常 - 双页模式动图页经 SmartImage 显示并自动播放且两侧各自显示进度条', async ({ page }) => {
    await openAnimVolume(page);

    const displaySelect = page.locator('select').first();
    await expect(displaySelect).toBeVisible({ timeout: 3000 });
    await displaySelect.selectOption('double');
    await expect(displaySelect).toHaveValue('double');

    // 跨页两页 = anim.gif + anim.webp：字节检测为动图 → 各渲染一个 canvas
    const animatedImages = page.locator(
      '[data-testid="reader-view"] [data-testid="smart-image"][data-kind="animated"]',
    );
    const canvases = animatedImages.locator('canvas');
    await expect(canvases).toHaveCount(2, { timeout: 5000 });
    // 加载就绪后自动播放（挂载后由 DoubleMode 经 ref 下发 resume 指令）
    await expect(canvases.first()).toHaveAttribute('data-state', 'playing', { timeout: 5000 });
    await expect(canvases.nth(1)).toHaveAttribute('data-state', 'playing', { timeout: 5000 });
    // 帧实际推进（非仅状态标注）
    await waitForStablePlayback(canvases.first());

    // 双页反转：两侧动图各自显示自己的进度条，各自推进（直读每侧填充宽度）
    for (const index of [0, 1]) {
      const progress = animatedImages.nth(index).locator('[data-testid="smart-image-play-progress"]');
      await expect(progress).toBeVisible({ timeout: 5000 });
      await expectRibbonShape(progress);
      const widths = await sampleRibbonWidths(progress, 6);
      expect(widths.some((w) => w > 0), `第 ${index} 侧进度填充应随播放推进（非零宽度）`).toBe(true);
      expect(new Set(widths).size, `第 ${index} 侧进度填充宽度应推进（≥2 种宽度）`).toBeGreaterThanOrEqual(2);
    }
  });
});

test.describe('横向连页模式动图（ScrollMode）', () => {
  test.beforeAll(async ({ request }) => {
    await ensureSharedRoots(request);
  });

/**
   * 正常 - scroll 中心槽动图自动播放且侧槽动图保持暂停
   * 场景：动图卷（anim.gif / anim.webp / static.gif）切到 scroll 模式，
   *       中心槽 = 第 1 页 anim.gif（tier 0），侧槽 = 第 2 页 anim.webp（tier 1，tier>0）
   * 预期：中心槽 animated canvas data-state=playing（新屏初始化对中心页发 resume 指令自动播放）；
   *       侧槽 animated canvas data-state=paused（初始暂停，不调用任何方法）；
   *       第 3 页 static.gif 按静态渲染
   * 覆盖：ScrollMode 中心槽自动播放 + 侧槽初始暂停 + 静态页不受影响
   */
  test('正常 - scroll 中心槽动图自动播放且侧槽动图保持暂停', async ({ page }) => {
    await openAnimVolumeScroll(page);

    // 窗口 9（默认）：中心 = anim.gif，侧槽 = anim.webp（动画）+ static.gif（静态）
    const centerCanvas = page.locator(
      '[data-testid="scroll-center-cell"] [data-testid="smart-image"][data-kind="animated"] canvas',
    );
    await expect(centerCanvas).toHaveAttribute('data-state', 'playing', { timeout: 5000 });

    const sideAnimatedCanvas = page.locator(
      '[data-testid="scroll-side-cell"] [data-testid="smart-image"][data-kind="animated"] canvas',
    );
    await expect(sideAnimatedCanvas).toHaveCount(1, { timeout: 5000 });
    await expect(sideAnimatedCanvas).toHaveAttribute('data-state', 'paused', { timeout: 5000 });

    // 静态页（static.gif）在侧槽按静态渲染，无 canvas / 无 data-state
    const sideStatic = page.locator(
      '[data-testid="scroll-side-cell"] [data-testid="smart-image"][data-kind="static"]',
    );
    await expect(sideStatic).toHaveCount(1, { timeout: 5000 });
    await expect(sideStatic.locator('img')).toBeVisible({ timeout: 5000 });
    await expect(sideStatic.locator('canvas')).toHaveCount(0);
  });

  /**
   * 正常 - scroll 中心槽播放与侧槽暂停的进度条各自常显且几何贴画面底缘
   * 场景：动图卷 scroll 模式：中心槽 anim.gif 自动播放、侧槽 anim.webp 初始暂停；
   *       侧槽 SmartImage 为「自然尺寸 × scale」精确盒（盒=图、居中于槽位，
   *       适配留白留在槽位空隙）
   * 预期：中心槽进度条可见且填充随播放推进（非零 + ≥2 种宽度），几何 = 距画面底缘
   *       2px、水平居中、宽 = min(60% 显示宽度, 280px)（中心画面宽 → 命中 280px 上限）；
   *       侧槽暂停动图进度条同样常显、填充停零（从未播放），几何同一套式——
   *       进度条贴画面（精确盒）底缘，不落在槽位与画面之间的留白内（先自证留白存在：
   *       侧槽画面底缘高于槽位底缘 > 4px，贴画面与贴槽位可区分）
   * 覆盖：进度呈现位置契约（贴图片显示区域底缘、不随图片缩放、比例上限）+ 暂停常显
   *       停零 + 横向连页精确盒下进度条归属画面不在留白内
   */
  test('正常 - scroll 中心槽播放与侧槽暂停的进度条各自常显且几何贴画面底缘', async ({ page }) => {
    await openAnimVolumeScroll(page);

    // 中心槽动图播放：进度条常显、几何合规、填充推进
    const centerImage = page.locator(
      '[data-testid="scroll-center-cell"] [data-testid="smart-image"][data-kind="animated"]',
    );
    await expect(centerImage.locator('canvas')).toHaveAttribute('data-state', 'playing', { timeout: 5000 });
    const centerProgress = centerImage.locator('[data-testid="smart-image-play-progress"]');
    await expect(centerProgress).toBeVisible({ timeout: 5000 });
    await expectRibbonShape(centerProgress);
    const centerWidths = await sampleRibbonWidths(centerProgress, 6);
    expect(centerWidths.some((w) => w > 0), '中心槽进度填充应随播放推进（非零宽度）').toBe(true);
    expect(new Set(centerWidths).size, '中心槽进度填充宽度应推进（≥2 种宽度）').toBeGreaterThanOrEqual(2);

    // 侧槽动图：暂停但进度条常显，填充停零（从未播放）
    const sideAnimated = page.locator(
      '[data-testid="scroll-side-cell"] [data-testid="smart-image"][data-kind="animated"]',
    );
    await expect(sideAnimated).toHaveCount(1, { timeout: 5000 });
    await expect(sideAnimated.locator('canvas')).toHaveAttribute('data-state', 'paused', { timeout: 5000 });
    const sideProgress = sideAnimated.locator('[data-testid="smart-image-play-progress"]');
    await expect(sideProgress).toBeVisible({ timeout: 5000 });

    // 自证侧槽留白存在（盒=图居中于槽位）：画面底缘高于槽位底缘 > 4px——
    // 否则「贴画面底缘」与「贴槽位底缘」不可区分，几何断言失去判定力
    const sideAnchor = await sideAnimated.evaluate((el) => {
      const cell = el.closest('[data-testid="scroll-side-cell"]');
      if (!(cell instanceof HTMLElement)) return null;
      const cellBottom = cell.getBoundingClientRect().bottom;
      const imageBottom = el.getBoundingClientRect().bottom;
      return { cellBottom, imageBottom, slack: cellBottom - imageBottom };
    });
    expect(sideAnchor, '侧槽图片应位于槽位内（经槽位定位）').not.toBeNull();
    expect(
      sideAnchor!.slack,
      `侧槽应存在适配留白（画面底缘高于槽位底缘 > 4px），实际 ${sideAnchor!.slack}px`,
    ).toBeGreaterThan(4);

    // 几何同一套式：进度条贴画面（精确盒）底缘，不在槽位留白内
    await expectRibbonShape(sideProgress);
    const [sideWidth] = await sampleRibbonWidths(sideProgress, 1);
    expect(sideWidth, '侧槽暂停动图进度填充应停零（从未播放）').toBe(0);
  });

/**
   * 正常 - scroll 翻页过渡结束后新中心槽恢复播放且原中心槽保持暂停
   * 场景：scroll 模式中心 = anim.gif 播放中，按 ArrowRight 翻到第 2 页（anim.webp 变中心）
   * 预期：过渡结束新中心槽 data-state=playing 且帧持续推进（红/蓝交替采样 ≥2 色 =
   *       动画真在播放，非停帧残留）；原中心 anim.gif 变侧槽后 data-state=paused
   *       （画面停在暂停时的当前帧）
   * 覆盖：换页开始时窗口内全部 pause()（画面停在当前帧）→ 过渡播完、换页方法返回后由新屏
   *       初始化对中心页 resume() 继续播放；中心↔侧槽角色切换后侧槽保持暂停
   * 稳定性：状态断言（playing）不受帧时序影响；帧推进采样 4 次间隔 60ms，窗口 240ms
   *         > 帧周期 200ms，必跨红/蓝帧边界（不依赖采样落在特定帧，无 flaky）
   * 说明：素材卷翻页后的新中心（anim.webp）在翻页前是侧槽初始暂停（从未播放，画面即
   *       帧 0），resume 从 frameIndex=0 推进 = 从头播，无可观察差异；e2e 验证
   *       「过渡结束后动画恢复播放（playing + 帧推进）」这一可观察行为
   */
  test('正常 - scroll 翻页过渡结束后新中心槽恢复播放且原中心槽保持暂停', async ({ page }) => {
    await openAnimVolumeScroll(page);

    const centerCanvas = page.locator(
      '[data-testid="scroll-center-cell"] [data-testid="smart-image"][data-kind="animated"] canvas',
    );
    await expect(centerCanvas).toHaveAttribute('data-state', 'playing', { timeout: 5000 });

    // 翻页：过渡期（1.5s）内所有动图暂停，结束后新中心槽恢复播放
    await page.keyboard.press('ArrowRight');

    const newCenter = page.locator(
      '[data-testid="scroll-center-cell"] [data-testid="smart-image"][data-kind="animated"] canvas',
    );
    await expect(newCenter).toHaveAttribute('data-state', 'playing', { timeout: 5000 });

    // 帧推进证据：连续采样（间隔 60ms），红/蓝帧交替出现 → 动画在播放而非停帧
    const colors = new Set<string>();
    for (let i = 0; i < 4; i++) {
      const p = await readCanvasPixel(newCenter);
      if (p) colors.add(`${p[0]},${p[1]},${p[2]}`);
      await page.waitForTimeout(60);
    }
    expect(colors.size).toBeGreaterThanOrEqual(2);

    // 原中心槽（anim.gif）变侧槽：保持暂停（画面停在暂停时的当前帧）
    const sideAnimatedCanvas = page.locator(
      '[data-testid="scroll-side-cell"] [data-testid="smart-image"][data-kind="animated"] canvas',
    );
    await expect(sideAnimatedCanvas).toHaveCount(1, { timeout: 5000 });
    await expect(sideAnimatedCanvas).toHaveAttribute('data-state', 'paused', { timeout: 5000 });
  });

/**
   * 正常 - scroll 跳页（J 键对话框）后新中心槽恢复播放且原中心槽保持暂停
   * 场景：scroll 模式中心 = anim.gif，按 J 打开跳页对话框输入 2 跳转到第 2 页
   * 预期：跳页走 goToPage 触发过渡期（窗口内全部 pause 停当前帧）→ 结束后新中心槽
   *       （anim.webp）playing 且帧推进；原中心 anim.gif 侧槽 paused
   * 覆盖：goToPage 路径的换页 pause / 换屏完成后新屏初始化的 resume()（与翻页 ArrowRight 触发路径区分）
   * 稳定性：同"翻页过渡结束后"用例（playing 状态 + 帧推进采样，不依赖帧时序）
   */
  test('正常 - scroll 跳页（J 键对话框）后新中心槽恢复播放且原中心槽保持暂停', async ({ page }) => {
    await openAnimVolumeScroll(page);

    const centerCanvas = page.locator(
      '[data-testid="scroll-center-cell"] [data-testid="smart-image"][data-kind="animated"] canvas',
    );
    await expect(centerCanvas).toHaveAttribute('data-state', 'playing', { timeout: 5000 });

    // J 键跳页对话框：跳转到第 2 页（anim.webp）
    await page.keyboard.press('j');
    const jumpInput = page.locator('[data-testid="jump-input"]');
    await expect(jumpInput).toBeVisible({ timeout: 3000 });
    await jumpInput.fill('2');
    await jumpInput.press('Enter');
    await expect(jumpInput).not.toBeVisible({ timeout: 1000 });

    // 过渡结束后新中心槽播放：playing + 帧推进
    const newCenter = page.locator(
      '[data-testid="scroll-center-cell"] [data-testid="smart-image"][data-kind="animated"] canvas',
    );
    await expect(newCenter).toHaveAttribute('data-state', 'playing', { timeout: 5000 });
    const colors = new Set<string>();
    for (let i = 0; i < 4; i++) {
      const p = await readCanvasPixel(newCenter);
      if (p) colors.add(`${p[0]},${p[1]},${p[2]}`);
      await page.waitForTimeout(60);
    }
    expect(colors.size).toBeGreaterThanOrEqual(2);

    // 原中心槽（anim.gif）变侧槽：保持暂停
    const sideAnimatedCanvas = page.locator(
      '[data-testid="scroll-side-cell"] [data-testid="smart-image"][data-kind="animated"] canvas',
    );
    await expect(sideAnimatedCanvas).toHaveCount(1, { timeout: 5000 });
    await expect(sideAnimatedCanvas).toHaveAttribute('data-state', 'paused', { timeout: 5000 });
  });

  /**
   * 异常 - scroll 翻页过渡期间窗口内所有动图暂停
   * 场景：scroll 模式中心 anim.gif 播放中，按 ArrowRight 翻页；页面内逐帧采样覆盖整段过渡
   * 预期：过渡期（页码仍是旧页且本屏处于冻结）的每一帧里，窗口内全部图片都处于冻结、
   *       没有任何 canvas 在播；过渡结束（页码写入新页）后新中心槽恢复 playing
   * 覆盖：换屏期间的冻结（换页前对模式持有的全部页对象逐个冻结、出场即冻结使过渡期新挂载的对象
   *       同样定格）
   * 稳定性：不断言过渡时长、不放大过渡窗口——采样按帧取中间状态，判据是「过渡期每一帧都冻结」
   */
  test('异常 - scroll 翻页过渡期间窗口内所有动图暂停', async ({ page }) => {
    await openAnimVolumeScroll(page);

    const animatedCanvas = page.locator(
      '[data-testid="smart-image"][data-kind="animated"] canvas',
    );
    await expect(animatedCanvas).toHaveCount(2, { timeout: 5000 });
    await expect(animatedCanvas.first()).toHaveAttribute('data-state', 'playing', { timeout: 5000 });

    await startScrollTransitionProbe(page);
    await page.keyboard.press('ArrowRight');
    await expect(page.locator('[data-testid="pager-label"]')).toHaveText(/2\s*\/\s*3/, { timeout: 5000 });
    const samples = await stopScrollTransitionProbe(page);

    // 过渡期帧：页码仍是第 1 页且本屏已冻结
    const during = transitionSamples(samples, /^1\s*\/\s*3$/);
    expect(during.length, '应采到过渡期帧（页码仍为旧页且本屏已冻结）').toBeGreaterThanOrEqual(2);
    for (const sample of during) {
      expect(sample.frozenCount, '过渡期每一帧窗口内图片都应处于冻结').toBe(sample.imageCount);
      expect(sample.playingCount, '过渡期不应有任何动图在播').toBe(0);
    }

    // 过渡结束后恢复：新中心槽（anim.webp）重新播放
    const newCenter = page.locator(
      '[data-testid="scroll-center-cell"] [data-testid="smart-image"][data-kind="animated"] canvas',
    );
    await expect(newCenter).toHaveAttribute('data-state', 'playing', { timeout: 5000 });
  });

  /**
   * 正常 - scroll 换屏过渡期新挂载的图片应该一挂载即冻结
   * 场景：zzz_anim_restart 卷（12 页，窗口 9）scroll 模式在第 1 页，观察 DOM 里新插入的图片
   *       对象，按 ArrowRight 翻一页——第 6 页在这一次换屏中挂载进窗口
   * 预期：本次换屏期间新挂载的图片对象被观察到处于冻结（`data-frozen` 为真，或随后解冻时
   *       旧值为真即「挂载即冻结」）；过渡期帧里也没有任何 canvas 在播
   * 覆盖：冻结是图片对象自己的出场状态——新挂载的实例一出现即定格，不依赖换屏窗口广播
   */
  test('正常 - scroll 换屏过渡期新挂载的图片应该一挂载即冻结', async ({ page, perfBaseline }) => {
    await openAnimRestartVolumeScroll(page, perfBaseline);
    await waitForPerf(page, 500, perfBaseline); // 等首屏图片加载与尺寸缓存落定

    await startImageMountObserver(page);
    await startScrollTransitionProbe(page);
    await page.keyboard.press('ArrowRight');
    await expect(page.locator('[data-testid="pager-label"]')).toHaveText(/2\s*\/\s*12/, { timeout: 5000 });
    const mounts = await stopImageMountObserver(page);
    const samples = await stopScrollTransitionProbe(page);

    expect(mounts.length, '本次换屏应有新挂载的图片对象').toBeGreaterThan(0);
    expect(
      mounts.some((m) => m.frozen),
      `新挂载的图片对象应一挂载即冻结（观察 ${mounts.length} 个挂载，均未处于冻结）`,
    ).toBe(true);

    // 过渡期帧里同样没有任何动图在播
    for (const sample of transitionSamples(samples, /^1\s*\/\s*12$/)) {
      expect(sample.playingCount, '过渡期不应有任何动图在播').toBe(0);
    }
  });

/**
   * 正常 - scroll 模式静态页按静态渲染且侧槽动图保持暂停
   * 场景：动图卷 scroll 模式翻到第 3 页（static.gif 单帧）
   * 预期：中心槽 data-kind=static + <img> 渲染、无 canvas；侧槽动图仍保持暂停
   * 覆盖：静态图（含单帧 GIF）在 scroll 模式下走 SmartImage 静态路径，行为不变
   */
  test('正常 - scroll 模式静态页按静态渲染且侧槽动图保持暂停', async ({ page }) => {
    await openAnimVolumeScroll(page);

    // 翻两页到第 3 页（static.gif）：逐次确认页码落地再按下一次（忙时到达的触发会被丢弃）
    await page.keyboard.press('ArrowRight');
    await expect(page.locator('[data-testid="pager-label"]')).toHaveText(/2\s*\/\s*3/, { timeout: 5000 });
    await page.keyboard.press('ArrowRight');
    await expect(page.locator('[data-testid="pager-label"]')).toHaveText(/3\s*\/\s*3/, { timeout: 5000 });

    // 中心槽 = 静态页：data-kind=static + img，无 canvas / 无 data-state
    const centerStatic = page.locator(
      '[data-testid="scroll-center-cell"] [data-testid="smart-image"][data-kind="static"]',
    );
    await expect(centerStatic).toBeVisible({ timeout: 5000 });
    await expect(centerStatic.locator('img')).toBeVisible({ timeout: 5000 });
    await expect(centerStatic.locator('canvas')).toHaveCount(0);

    // 侧槽动图（anim.gif / anim.webp）仍保持暂停
    const sideAnimatedCanvas = page.locator(
      '[data-testid="scroll-side-cell"] [data-testid="smart-image"][data-kind="animated"] canvas',
    );
    await expect(sideAnimatedCanvas).toHaveCount(2, { timeout: 5000 });
    await expect(async () => {
      const states = await sideAnimatedCanvas.evaluateAll((cs) =>
        cs.map((c) => c.getAttribute('data-state')),
      );
      expect(states).toEqual(['paused', 'paused']);
    }).toPass({ timeout: 5000 });
  });

  /**
   * 正常 - scroll 中心槽动图播放时进度条推进，过渡期进度条随冻结不呈现，过渡结束恢复
   * 场景：scroll 模式中心槽 anim.gif 播放中（进度条可见 + 填充推进），按 ArrowRight 翻页；
   *       页面内逐帧采样覆盖整段过渡
   * 预期：中心槽播放 → 进度条可见且填充推进；过渡开始时窗口内全部图片冻结——冻结期间
   *       播放层不呈现（统一呈现门），进度条随之不呈现（过渡期每一帧均如此）；
   *       过渡结束新中心槽 resume() 恢复播放 → 进度条恢复呈现且填充推进
   * 覆盖：进度条随播放层呈现（冻结期间不呈现任何图层）+ 播放恢复后进度恢复推进
   */
  test('正常 - scroll 中心槽动图播放时进度条推进，过渡期进度条随冻结不呈现，过渡结束恢复', async ({ page }) => {
    await openAnimVolumeScroll(page);

    const centerCanvas = page.locator(
      '[data-testid="scroll-center-cell"] [data-testid="smart-image"][data-kind="animated"] canvas',
    );
    await expect(centerCanvas).toHaveAttribute('data-state', 'playing', { timeout: 5000 });

    // 中心槽播放 → 进度条可见且填充推进
    const centerProgress = page.locator(
      '[data-testid="scroll-center-cell"] [data-testid="smart-image-play-progress"]',
    );
    await expect(centerProgress).toBeVisible({ timeout: 5000 });
    const widths = await sampleRibbonWidths(centerProgress, 6);
    expect(widths.some((w) => w > 0), '进度填充应有非零宽度（中心槽播放推进）').toBe(true);
    expect(new Set(widths).size, '进度填充宽度应随播放推进（≥2 种宽度）').toBeGreaterThanOrEqual(2);

    // 过渡期：窗口内全部图片冻结，播放层（含进度条）不呈现——页面内逐帧采样覆盖整段过渡
    await startScrollTransitionProbe(page);
    await page.keyboard.press('ArrowRight');
    await expect(page.locator('[data-testid="pager-label"]')).toHaveText(/2\s*\/\s*3/, { timeout: 5000 });
    const samples = await stopScrollTransitionProbe(page);
    const during = transitionSamples(samples, /^1\s*\/\s*3$/);
    expect(during.length, '应采到过渡期帧（页码仍为旧页且本屏已冻结）').toBeGreaterThanOrEqual(2);
    for (const sample of during) {
      expect(sample.progressVisible, '过渡期每一帧中心槽进度条都应随冻结不呈现').toBe(false);
    }

    // 过渡结束 → 新中心槽（anim.webp）恢复播放 → 进度条恢复呈现且填充推进
    const newCenter = page.locator(
      '[data-testid="scroll-center-cell"] [data-testid="smart-image"][data-kind="animated"] canvas',
    );
    await expect(newCenter).toHaveAttribute('data-state', 'playing', { timeout: 5000 });
    await expect(centerProgress).toBeVisible({ timeout: 5000 });
    const restored = await sampleRibbonWidths(centerProgress, 6);
    expect(restored.some((w) => w > 0), '过渡结束后进度填充应恢复推进（非零宽度）').toBe(true);
    expect(new Set(restored).size, '恢复后进度填充宽度应推进（≥2 种宽度）').toBeGreaterThanOrEqual(2);
  });

  /**
   * 异常 - scroll 中心槽为静态页时中心无进度条且侧槽动图进度条常显停住
   * 场景：scroll 模式翻到第 3 页（static.gif）成为中心槽，侧槽 2 个动图保持暂停
   * 预期：中心槽 data-kind=static（静态页不呈现播放层与进度条）；侧槽动图保持暂停
   *       但各自常显进度条、填充停住（暂停停在当前帧进度——侧槽两页此前都当过中心
   *       槽被自动播放、翻走时暂停，本体按标签组复用携带暂停进度）
   * 覆盖：静态图不呈现播放层（求值只含已就绪动图）+ 侧槽暂停动图进度条常显停住
   */
  test('异常 - scroll 中心槽为静态页时中心无进度条且侧槽动图进度条常显停住', async ({ page }) => {
    await openAnimVolumeScroll(page);

    // 翻两页到第 3 页（static.gif）为中心槽：逐次确认页码落地再按下一次（忙时到达的触发会被丢弃）
    await page.keyboard.press('ArrowRight');
    await expect(page.locator('[data-testid="pager-label"]')).toHaveText(/2\s*\/\s*3/, { timeout: 5000 });
    await page.keyboard.press('ArrowRight');
    await expect(page.locator('[data-testid="pager-label"]')).toHaveText(/3\s*\/\s*3/, { timeout: 5000 });

    const centerStatic = page.locator(
      '[data-testid="scroll-center-cell"] [data-testid="smart-image"][data-kind="static"]',
    );
    await expect(centerStatic).toBeVisible({ timeout: 5000 });
    await expect(centerStatic.locator('img')).toBeVisible({ timeout: 5000 });
    // 中心槽静态页：无播放层与进度条
    await expect(centerStatic.locator('[data-testid="smart-image-play-layer"]')).toHaveCount(0);
    await expect(centerStatic.locator('[data-testid="smart-image-play-progress"]')).toHaveCount(0);

    // 侧槽动图（保持暂停）：进度条常显、填充停住（连续两次采样一致）
    const sideAnimatedImages = page.locator(
      '[data-testid="scroll-side-cell"] [data-testid="smart-image"][data-kind="animated"]',
    );
    await expect(sideAnimatedImages).toHaveCount(2, { timeout: 5000 });
    await expect(sideAnimatedImages.locator('canvas')).toHaveCount(2, { timeout: 5000 });
    await expect(async () => {
      const states = await sideAnimatedImages.locator('canvas').evaluateAll((cs) =>
        cs.map((c) => c.getAttribute('data-state')),
      );
      expect(states).toEqual(['paused', 'paused']);
    }).toPass({ timeout: 5000 });
    const sideProgresses = sideAnimatedImages.locator('[data-testid="smart-image-play-progress"]');
    await expect(sideProgresses).toHaveCount(2, { timeout: 5000 });
    for (const index of [0, 1]) {
      const pausedA = await sampleRibbonWidths(
        sideAnimatedImages.nth(index).locator('[data-testid="smart-image-play-progress"]'),
        1,
      );
      const pausedB = await sampleRibbonWidths(
        sideAnimatedImages.nth(index).locator('[data-testid="smart-image-play-progress"]'),
        1,
      );
      expect(pausedA, `侧槽第 ${index} 个动图暂停时进度填充应停住（连续两次采样一致）`).toEqual(pausedB);
    }
  });

  /**
   * 正常 - scroll 恢复进度打开动图卷时中心槽动图自动播放
   * 场景：scroll 模式打开动图卷（第 1 页 anim.gif 中心槽播放）→ ArrowRight 翻到
   *       第 2 页（anim.webp 播放中，setPage 同步落库进度 lastPage=1）→ Esc 关闭 →
   *       重新打开 /read/<id>（scroll 模式保持，openVolume 恢复进度 lastPage=1）
   * 预期：打开卷初始渲染本屏范围 [0,0]，恢复目标页先以侧槽挂载并完成加载，随后
   *       goToPage 恢复进度使其成为中心槽——中心槽 anim.webp canvas data-state=playing
   *       （轮询确认）且中心槽进度条可见
   * 覆盖：本屏渲染范围由模式自己持有并按翻页方法推进 + 新屏初始化按中心页索引从
   *       imageHandlesRef 取句柄 resume（绕开中心槽 ref 时序）
   * 稳定性：playing / 进度条可见均用 expect 轮询（非固定 sleep）；画廊回归用 volume-card 可见
   */
  test('正常 - scroll 恢复进度打开动图卷时中心槽动图自动播放', async ({ page }) => {
    // 第一次打开：scroll 模式，翻到第 2 页（anim.webp）并确认播放（进度 lastPage=1 落库）
    await openAnimVolumeScroll(page);
    const centerCanvas = centerAnimatedCanvas(page);
    await expect(centerCanvas).toHaveAttribute('data-state', 'playing', { timeout: 5000 });
    await page.keyboard.press('ArrowRight');
    // 确认翻页真正生效（pager-label 变 2/3）：仅断言 playing 无法区分页0（anim.gif）
    // 与页1（anim.webp）——翻页不生效则恢复进度前置（lastPage=1）不成立
    await expect(page.locator('[data-testid="pager-label"]')).toHaveText(/2\s*\/\s*3/, { timeout: 3000 });
    await expect(centerCanvas).toHaveAttribute('data-state', 'playing', { timeout: 5000 });

    // 关闭阅读器（进度已由 setPage 同步落库 localStorage）
    await page.keyboard.press('Escape');
    await expect(page.locator('[data-testid="volume-card"]').first()).toBeVisible({ timeout: 5000 });

    // 重新打开（scroll 模式保持）：恢复进度 lastPage=1 → 中心槽动图自动播放 + 进度条可见
    const volId = await getAnimVolumeId(page);
    await page.goto(`/read/${volId}`);
    await page.waitForLoadState('networkidle');
    await expect(page.locator('[data-testid="reader-info-btn"]')).toHaveAttribute('title', ANIM_TITLE, { timeout: 5000 });
    await expect(centerCanvas).toHaveAttribute('data-state', 'playing', { timeout: 5000 });
    await expect(
      page.locator('[data-testid="scroll-center-cell"] [data-testid="smart-image-play-progress"]'),
    ).toBeVisible({ timeout: 5000 });
  });

  /**
   * 正常 - scroll 换卷到有进度的动图卷时新卷中心槽动图自动播放
   * 场景：scroll 打开动图卷翻到第 2 页（进度 lastPage=1 落库）→ ArrowUp 换卷到前一
   *       正常卷（静态卷）→ ArrowDown 换卷回动图卷（ReaderView navigate + ScrollMode
   *       按 key=volumeId 重挂载 + openVolume 恢复进度 lastPage=1）
   * 预期：换卷回动图卷后新卷中心槽 anim.webp 自动播放 + 中心槽进度条可见
   * 覆盖：换卷场景（ScrollMode 卸载重挂载 + 恢复进度）下的中心槽自动播放（三层根因
   *       同时出现在打开卷与换卷，均需修复）
   * 稳定性：换卷路径先触发失败卷落位标记（动图卷 prev 在失败卷未标记时是 zzz_broken_*；
   *       标记后 prev = 前一正常卷，ArrowUp/ArrowDown 路径稳定）；换卷完成用
   *       reader-info-btn 的 title 属性轮询确认；playing/进度条可见轮询
   */
  test('正常 - scroll 换卷到有进度的动图卷时新卷中心槽动图自动播放', async ({ page, request }) => {
    // 触发失败卷落位标记：保证动图卷的 prev 邻居链稳定（未标记时 prev 为 zzz_broken_*，
    // 标记后 prev = 前一正常卷，ArrowUp/ArrowDown 路径稳定）
    const api = apiFromRequest(request);
    for (const title of ['zzz_broken_image', 'zzz_broken_zip']) {
      const broken = await resolveSharedVolume(request, title);
      await api.getJson(`/api/volumes/${broken.row.id}/thumbnails/0`);
    }

    // 前置：scroll 打开动图卷翻到第 2 页（进度 lastPage=1 落库）
    await openAnimVolumeScroll(page);
    const centerCanvas = centerAnimatedCanvas(page);
    await expect(centerCanvas).toHaveAttribute('data-state', 'playing', { timeout: 5000 });
    await page.keyboard.press('ArrowRight');
    // 确认翻页真正生效（同恢复进度用例：pager-label 变 2/3，恢复进度前置才成立）
    await expect(page.locator('[data-testid="pager-label"]')).toHaveText(/2\s*\/\s*3/, { timeout: 3000 });
    await expect(centerCanvas).toHaveAttribute('data-state', 'playing', { timeout: 5000 });

    // 换卷离开：ArrowUp 切到前一正常卷（静态卷），等待加载完成（title 非空且非动图卷）
    await page.keyboard.press('ArrowUp');
    await expect(async () => {
      const t = await page.locator('[data-testid="reader-info-btn"]').getAttribute('title');
      expect(t).toBeTruthy();
      expect(t).not.toBe(ANIM_TITLE);
    }).toPass({ timeout: 10000 });
    await expect(page.locator('[data-testid="pager-label"]')).toBeVisible({ timeout: 5000 });

    // 换卷回动图卷（恢复进度 lastPage=1）
    await page.keyboard.press('ArrowDown');
    await expect(page.locator('[data-testid="reader-info-btn"]')).toHaveAttribute('title', ANIM_TITLE, { timeout: 10000 });

    // 新卷中心槽动图自动播放 + 中心槽进度条可见
    await expect(centerCanvas).toHaveAttribute('data-state', 'playing', { timeout: 5000 });
    await expect(
      page.locator('[data-testid="scroll-center-cell"] [data-testid="smart-image-play-progress"]'),
    ).toBeVisible({ timeout: 5000 });
  });

  /**
   * 正常 - scroll 无进度（startPage=0）打开动图卷中心槽动图自动播放且翻页后播放恢复（回归对照）
   * 场景：无历史进度（Playwright 每用例新 context → localStorage 为空）直接 scroll 打开动图卷，
   *       随后 ArrowRight 翻页
   * 预期：startPage=0 打开 → 中心槽 anim.gif 自动播放；翻页过渡结束
   *       新中心槽 anim.webp 自动播放且中心槽进度条保持可见
   * 覆盖：startPage=0 打开与翻页后播放恢复两条路径（模式自己推进范围 + 新屏初始化起播）
   */
  test('正常 - scroll 无进度打开动图卷中心槽自动播放且翻页后播放恢复（回归对照）', async ({ page }) => {
    await openAnimVolumeScroll(page);

    const centerCanvas = centerAnimatedCanvas(page);
    // 第 1 页 anim.gif 中心槽自动播放（startPage=0 打开既有行为）+ 进度条可见
    await expect(centerCanvas).toHaveAttribute('data-state', 'playing', { timeout: 5000 });
    await expect(
      page.locator('[data-testid="scroll-center-cell"] [data-testid="smart-image-play-progress"]'),
    ).toBeVisible({ timeout: 5000 });

    // 翻页（ArrowRight）→ 过渡结束新中心槽（anim.webp）播放恢复 + 进度条保持可见
    await page.keyboard.press('ArrowRight');
    await expect(page.locator('[data-testid="pager-label"]')).toHaveText(/2\s*\/\s*3/, { timeout: 3000 });
    await expect(centerCanvas).toHaveAttribute('data-state', 'playing', { timeout: 5000 });
    await expect(
      page.locator('[data-testid="scroll-center-cell"] [data-testid="smart-image-play-progress"]'),
    ).toBeVisible({ timeout: 5000 });
  });

  /**
   * 异常 - scroll 恢复进度打开动图卷时侧槽动图保持暂停
   * 场景：同恢复进度流程（中心槽 anim.webp 播放中），窗口内其他侧槽动图（anim.gif）
   * 预期：中心槽 playing + 中心槽进度条可见的同时，侧槽动图 canvas data-state 全部
   *       paused——播放只作用于中心槽，未造成"全窗口动图一起播"的过度修复
   * 覆盖：恢复进度场景下侧槽仍保持初始暂停（新屏初始化只对中心页发 resume 指令）
   */
  test('异常 - scroll 恢复进度打开动图卷时侧槽动图保持暂停', async ({ page }) => {
    // 前置：翻到第 2 页（进度 lastPage=1 落库）→ 关闭
    await openAnimVolumeScroll(page);
    const centerCanvas = centerAnimatedCanvas(page);
    await expect(centerCanvas).toHaveAttribute('data-state', 'playing', { timeout: 5000 });
    await page.keyboard.press('ArrowRight');
    // 确认翻页真正生效（同恢复进度用例：pager-label 变 2/3，恢复进度前置才成立）
    await expect(page.locator('[data-testid="pager-label"]')).toHaveText(/2\s*\/\s*3/, { timeout: 3000 });
    await expect(centerCanvas).toHaveAttribute('data-state', 'playing', { timeout: 5000 });
    await page.keyboard.press('Escape');
    await expect(page.locator('[data-testid="volume-card"]').first()).toBeVisible({ timeout: 5000 });

    // 重新打开（恢复进度 lastPage=1）：中心槽播放（修复生效）
    const volId = await getAnimVolumeId(page);
    await page.goto(`/read/${volId}`);
    await page.waitForLoadState('networkidle');
    await expect(page.locator('[data-testid="reader-info-btn"]')).toHaveAttribute('title', ANIM_TITLE, { timeout: 5000 });
    await expect(centerCanvas).toHaveAttribute('data-state', 'playing', { timeout: 5000 });
    await expect(
      page.locator('[data-testid="scroll-center-cell"] [data-testid="smart-image-play-progress"]'),
    ).toBeVisible({ timeout: 5000 });

    // 侧槽动图（anim.gif）保持暂停：中心槽播放不扩散到侧槽
    const sideAnimatedCanvas = page.locator(
      '[data-testid="scroll-side-cell"] [data-testid="smart-image"][data-kind="animated"] canvas',
    );
    await expect(sideAnimatedCanvas).toHaveCount(1, { timeout: 5000 });
    await expect(async () => {
      const states = await sideAnimatedCanvas.evaluateAll((cs) =>
        cs.map((c) => c.getAttribute('data-state')),
      );
      expect(states.length).toBeGreaterThanOrEqual(1);
      expect(states.every((s) => s === 'paused')).toBe(true);
    }).toPass({ timeout: 5000 });
  });

  /**
   * 正常 - scroll 翻走后再翻回旧页 应该从上次暂停处继续播放（而非从头）
   * 场景：zzz_anim_restart 卷（第 2 页 = 慢动图 2 帧×500ms）scroll 模式：
   *       中心槽慢动图播放，采样到蓝帧（帧1）后立即翻走（第 3 页静态）——换屏暂停按帧停止，
   *       在途帧画完即停（最多多推进一帧 → 停在帧0 红）；再翻回第 2 页，页面内逐帧采样覆盖
   *       整段过渡
   * 预期：翻走时暂停停在帧0（红，蓝帧之后多推进的一帧）；侧槽期间画面冻结在红帧；翻回后过渡期
   *       （页码仍是旧页且本屏冻结）的帧里中心槽画面仍保持暂停帧（未重绘回蓝帧）；过渡结束
   *       resume → playing + 250ms 内即推进到帧1（蓝）——从头重播则需停满 500ms
   * 覆盖：暂停按帧停止（在途帧画完即停，最多多一帧）→ 解冻后 resume 从暂停处继续（frameIndex
   *       不归零）——窗口内页不随翻页卸载，SmartImage 实例跨翻页保留暂停状态
   */
  test('正常 - scroll 翻走后再翻回旧页 应该从上次暂停处继续播放（而非从头）', async ({ page, perfBaseline }) => {
    await openAnimRestartVolumeScroll(page, perfBaseline);

    // 翻到第 2 页（慢动图中心槽，500ms/帧）
    await page.keyboard.press('ArrowRight');
    const centerCanvas = page.locator(
      '[data-testid="scroll-center-cell"] [data-testid="smart-image"][data-kind="animated"] canvas',
    );
    await expect(centerCanvas).toHaveAttribute('data-state', 'playing', { timeout: 5000 });

    // 等蓝帧（帧1）出现后立即翻走：蓝帧 500ms 窗口内暂停 → 第 2 页停在蓝帧
    let sawBlue = false;
    for (let i = 0; i < 40; i++) {
      const p = await readCanvasPixel(centerCanvas);
      if (p && p[2]! > 200 && p[0]! < 60 && p[1]! < 60) {
        sawBlue = true;
        break;
      }
      await page.waitForTimeout(50);
    }
    expect(sawBlue, '采样应捕获蓝帧（帧1）').toBe(true);
    await page.keyboard.press('ArrowRight'); // 翻到第 3 页（静态），第 2 页变侧槽
    await expect(page.locator('[data-testid="pager-label"]')).toHaveText(/3\s*\/\s*12/, { timeout: 3000 });

    // 侧槽第 2 页：暂停按帧停止（最多多推进一帧）——蓝帧之后在途帧（帧0 红）画完即停；
    // 先等一帧（500ms/帧）让这一帧落地（按性能基线缩放），再取暂停后的稳定画面
    const sideCanvas = page.locator(
      '[data-testid="scroll-side-cell"] [data-testid="smart-image"][data-kind="animated"] canvas',
    );
    await waitForPerf(page, 600, perfBaseline);
    const pausedPixel = await readCanvasPixel(sideCanvas);
    expect(pausedPixel, '侧槽 canvas 像素应可读').not.toBeNull();
    expect(
      pausedPixel![2],
      `暂停帧应为帧0（红，蓝帧之后多推进的一帧），实际 ${pausedPixel}`,
    ).toBeLessThan(60);

    // 侧槽期间画面冻结：400ms 后像素不变（无 rAF 推进）
    await page.waitForTimeout(400);
    expect(await readCanvasPixel(sideCanvas)).toEqual(pausedPixel);

    // 翻回第 2 页：过渡期（页码仍是第 3 页且本屏冻结）中心槽画面应保持暂停帧（红），
    // 而非重绘回蓝帧或复位到首帧
    await startScrollTransitionProbe(page);
    await page.keyboard.press('ArrowLeft');
    await expect(page.locator('[data-testid="pager-label"]')).toHaveText(/2\s*\/\s*12/, { timeout: 3000 });
    const samples = await stopScrollTransitionProbe(page);
    const during = transitionSamples(samples, /^3\s*\/\s*12$/);
    expect(during.length, '应采到过渡期帧').toBeGreaterThanOrEqual(2);
    for (const sample of during) {
      if (sample.centerPixel === null) continue; // 该帧中心槽尚未换成第 2 页（仍是静态页，无 canvas）
      expect(
        sample.centerPixel,
        `过渡期中心槽应保持暂停帧（${pausedPixel}），实际像素 ${sample.centerPixel}`,
      ).toEqual(pausedPixel);
    }
    // 过渡结束前至少有一帧读到了中心槽（第 2 页）画面，否则上面的循环没有证据
    expect(
      during.some((s) => s.centerPixel !== null),
      '过渡期应采到中心槽（第 2 页）的画面',
    ).toBe(true);

    // 过渡结束 → resume → playing；从暂停处继续（帧号不归零）→ 250ms 内推进到帧1（蓝）；
    // 从头重播则先重绘帧0（红，画面无变化）、需停满 500ms 才到帧1
    await expect(centerCanvas).toHaveAttribute('data-state', 'playing', { timeout: 5000 });
    await expect
      .poll(async () => (await readCanvasPixel(centerCanvas))?.[2] ?? 0, {
        timeout: 250,
        intervals: [10, 20, 30, 50],
      })
      .toBeGreaterThan(200);
    // 继续推进：帧推进采样出现红/蓝 ≥2 色
    const colors = new Set<string>();
    for (let i = 0; i < 6; i++) {
      const p = await readCanvasPixel(centerCanvas);
      if (p) colors.add(`${p[0]},${p[1]},${p[2]}`);
      await page.waitForTimeout(100);
    }
    expect(colors.size, '恢复播放后帧应推进（采样出现红/蓝 ≥2 色）').toBeGreaterThanOrEqual(2);
  });

  /**
   * 正常 - scroll 翻页后窗口新页加载完成 不应打断中心动图播放
   * 场景：zzz_anim_restart 卷（12 页，第 2 页 = 慢动图 2 帧×500ms）scroll 模式翻一页到
   *       动图中心页；新进入窗口的侧页（第 6 页，index 5）经瞬态路由延迟 400ms——
   *       其 onLoad 落在过渡期（200ms）之后。侧页加载完成只更新尺寸缓存，不触发任何
   *       播放指令
   * 预期：翻页后对中心槽 canvas 每 100ms 采样像素 ×15（1500ms），同色最长连续段 ≤ 6 次
   *       采样——蓝段被打断重播时会拉长到 ≥7 次；当前最长段 = 帧时长 500ms ≈ 5 次采样
   * 覆盖：播放指令只由换页起点（暂停窗口内全部句柄）与新屏初始化（中心页 resume）发出，
   *       窗口新页加载完成不打断中心动图播放
   */
  test('正常 - scroll 翻页后窗口新页加载完成 不应打断中心动图播放', async ({ page, perfBaseline }) => {
    await openAnimRestartVolumeScroll(page, perfBaseline);

    // 新进入窗口的侧页（第 6 页，index 5）延迟 400ms：晚于过渡期（200ms）结束
    const restoreRoute = await routeTransientFailure(page, '**/pages/5*', { delayMs: 400 });

    // 翻一页到动图中心页（第 2 页，慢动图）
    await page.keyboard.press('ArrowRight');
    await expect(page.locator('[data-testid="pager-label"]')).toHaveText(/2\s*\/\s*12/, { timeout: 3000 });

    // 对中心槽 canvas 每 100ms 采样像素 ×15（1500ms ≈ 过渡期 + 1.5 轮播放）
    const canvas = page.locator('[data-testid="scroll-center-cell"] canvas').first();
    const samples: Array<[number, number, number] | null> = [];
    for (let i = 0; i < 15; i++) {
      samples.push(await readCanvasPixel(canvas));
      await page.waitForTimeout(100);
    }

    // 同色最长连续段（黑帧/未知帧保持前色，翻页瞬时 canvas 重挂载不破坏连续性）：
    // ≤6 = 无回滚（正常红段 = 过渡期停帧 + 首帧短显，蓝段 = 500ms ≈ 5 次）；
    // ≥7 = 侧页 onLoad 打断重播叠加
    let maxRun = 0;
    let run = 0;
    let prev: string | null = null;
    for (const p of samples) {
      const c = p && p[0]! > 200 && p[1]! < 60 && p[2]! < 60
        ? 'R'
        : p && p[2]! > 200 && p[0]! < 60 && p[1]! < 60
          ? 'B'
          : prev;
      run = c === prev ? run + 1 : 1;
      prev = c;
      if (run > maxRun) maxRun = run;
    }
    expect(
      maxRun,
      `同色最长连续段应 ≤ 6 次采样（无回滚；≥7 = 侧页 onLoad 打断重播），实际 ${maxRun} 次`,
    ).toBeLessThanOrEqual(6);

    await restoreRoute();
  });

  /**
   * 异常 - 连翻到尚未加载完成的中心页 应该加载完成后自动继续播放
   * 场景：zzz_anim_restart 卷 scroll 模式，目标动图页（第 9 页，index 8）请求经瞬态路由延迟
   *       6000ms；窗口为 9 页，该页打开时已在窗口内挂载（请求已发出、延迟中）——逐次按
   *       ArrowRight 翻到第 9 页（0→8，每次确认页码落地再按下一次：忙时到达的触发会被丢弃），
   *       其成为中心槽时仍在加载中（用例自证）
   * 预期：新屏初始化对未就绪中心页发 resume() → SmartImage 置播放状态 → 加载完成后自动
   *       继续播放（新实例 frameIndex=0，即从首帧开始）：最终中心槽 canvas data-state=
   *       playing 且帧推进（红/蓝交替 ≥2 色）——播放指令未被丢弃（若未就绪时指令静默
   *       丢弃，中心页永远 paused）
   * 覆盖：SmartImage 播放指令契约（未就绪置播放状态、加载完成后自动兑现）
   */
  test('异常 - 连翻到尚未加载完成的中心页 应该加载完成后自动继续播放', async ({ page, perfBaseline }) => {
    // 目标动图页（第 9 页，index 8）请求延迟 6000ms：窗口 9 页 → 打开时该页已挂载并发出请求，
    // 逐次翻到第 9 页需约 2s，加载完成晚于其成为中心槽后的过渡期结束
    const restoreRoute = await routeTransientFailure(page, '**/pages/8*', { delayMs: 6000 });
    await openAnimRestartVolumeScroll(page, perfBaseline);

    // 逐次翻到第 9 页（0→8）：每次等页码落地再按下一次
    const pagerLabel = page.locator('[data-testid="pager-label"]');
    for (let target = 2; target <= 9; target++) {
      await page.keyboard.press('ArrowRight');
      await expect(pagerLabel).toHaveText(new RegExp(`^${target}\\s*/\\s*12$`), { timeout: 5000 });
    }
    // 前提自证：第 9 页成为中心槽时仍在加载中
    await expect(
      page.locator('[data-testid="scroll-center-cell"] [data-testid="smart-image"][data-load-state="loading"]'),
    ).toHaveCount(1, { timeout: 3000 });

    // 播放指令未被丢弃：加载完成后自动继续播放（playing + 帧推进红/蓝交替）
    const centerCanvas = page.locator(
      '[data-testid="scroll-center-cell"] [data-testid="smart-image"][data-kind="animated"] canvas',
    );
    await expect(centerCanvas).toHaveAttribute('data-state', 'playing', { timeout: 5000 });
    // 采样窗口须大于一轮（该卷帧时长 500ms）：窗口过短只会落在同一帧上，测不到帧推进
    const colors = new Set<string>();
    for (let i = 0; i < 14; i++) {
      const p = await readCanvasPixel(centerCanvas);
      if (p) colors.add(`${p[0]},${p[1]},${p[2]}`);
      await page.waitForTimeout(100);
    }
    expect(colors.size).toBeGreaterThanOrEqual(2);

    await restoreRoute();
  });
});

// ---- 播放调度回归（链式现场解码 + 串行节拍）----
// 素材：共享大尺寸动图卷 zzz_anim_big（2000×2000 2 帧红/蓝，100ms/帧），由共享动图组物化；
// LZW 数据按 ≤255 字节切分子块（length 字段仅 1 字节，单子块对大图截断溢出成非法 GIF）

test.describe('播放调度（链式现场解码 + 串行节拍）', () => {
  test.beforeAll(async ({ request }) => {
    await ensureSharedRoots(request);
  });

  /** 打开共享慢解码大动图卷（zzz_anim_big：2000×2000 2 帧红/蓝，100ms/帧，single 模式）。
   *  卷由共享动图组物化（mtime 1996-01-01，为动图组最旧、全部已物化卷末位）。 */
  async function openBigAnimVolume(page: Page): Promise<void> {
    const vol = await resolveSharedVolume(page.request, ANIM_BIG_TITLE);
    await page.goto(`/read/${vol.row.id}`);
    await page.waitForLoadState('networkidle');
    await expect(page.locator('[data-testid="reader-info-btn"]')).toHaveAttribute('title', ANIM_BIG_TITLE, { timeout: 5000 });
  }

  /**
   * 正常 - rAF 节拍降频时动图播放间隔保持帧时长（播放与刷新率解耦）
   * 场景：addInitScript 将 requestAnimationFrame/cancelAnimationFrame 重写为
   *       500ms 一次的 setTimeout 模拟（异常刷新率环境），打开动图卷（anim.gif
   *       100ms/帧）single 模式自动播放，播放稳定后页面内 5ms 轮询采样 2s
   * 预期：播放节拍由 setTimeout 绝对时间线驱动、与 rAF 节拍频率无关——完整帧间隔全部落在
   *       [60,150]ms（跟随 100ms 帧时长，而非 500ms 的 rAF 周期；上限按性能基线放大）；
   *       平均节拍相对基线不退化（漂移 ≤15%）、单发不超过基线节拍 3 倍；rAF 注入对播放无副作用
   * 覆盖：SmartImage 播放节拍与显示器刷新率解耦
   */
  test('正常 - rAF 节拍降频时动图播放间隔保持帧时长（播放与刷新率解耦）', async ({ page, perfBaseline }) => {
    // 重写 rAF 为极慢频率（500ms 一次）：播放节拍不经 rAF，注入无副作用
    await page.addInitScript(() => {
      const timers = new Map<number, ReturnType<typeof setTimeout>>();
      let idCounter = 1;
      window.requestAnimationFrame = (cb: FrameRequestCallback) => {
        const id = idCounter++;
        timers.set(
          id,
          setTimeout(() => {
            timers.delete(id);
            cb(performance.now());
          }, 500),
        );
        return id;
      };
      window.cancelAnimationFrame = (id: number) => {
        const t = timers.get(id);
        if (t !== undefined) {
          clearTimeout(t);
          timers.delete(id);
        }
      };
    });

    await openAnimVolume(page);
    const canvas = page.locator('[data-testid="smart-image"] canvas[data-state="playing"]');
    await expect(canvas).toBeVisible({ timeout: 5000 });
    // 预热缓冲：目标窗口须落在稳态节拍上（跳过首帧 decode 波动期）
    await waitForStablePlayback(canvas);

    // 采样 2s：100ms/帧 → 预期 ~20 次帧变化
    const events = await samplePixelChanges(canvas, 2000);
    // 解耦契约：节拍跟随帧时长（100ms），不跟随 500ms 的 rAF 周期（上限按基线放大）
    expectFrameIntervalsRange(events, 60, scaleMs(150, perfBaseline), 10, 'rAF 降频下播放间隔');
    // 稳定性契约：目标窗口平均节拍相对基线不退化、单发不超过基线节拍 3 倍
    expectFrameIntervalsStable(perfBaseline, events, 10, 'rAF 降频下播放间隔');
  });

  /**
   * 正常 - 慢解码大动图播放不跳帧不乱序
   * 场景：共享动图卷 zzz_anim_big（2000x2000 2 帧红/蓝动画 GIF，100ms/帧，LZW 多子块编码，
   *       由共享动图组物化），single 模式自动播放，播放稳定后 5ms 轮询采样 2.5s
   * 预期：播放链解码完成后才调度下一次（同一时刻只有一次 decode 在途）——完整帧间隔数量
   *       ≥10、平均节拍相对基线不退化（漂移 ≤15%）、单发间隔不超过基线节拍 3 倍、
   *       帧事件红/蓝严格交替（不乱序）
   * 覆盖：播放链现场解码 + 解码完成后才调度下一次——慢解码不并发、不乱序
   * 稳定性：判据相对本次运行的性能基线（机器性能差异被基线吸收，不设固定绝对阈值）；
   *       正式采样前经预热缓冲等待播放节拍稳定（≥2 次帧推进且最近间隔 ≥50ms）——
   *       跳过首帧解码耗时波动期（该期间帧间隔可能短于帧时长，属播放契约的自然行为）
   * 尺寸依据：2000x2000 的 decode 耗时（约 37ms）小于帧时长（100ms）——现场解码下
   *       帧间隔保持帧时长；若环境 decode 过慢（超帧时长）则帧间隔拉长（减速），可调大尺寸
   */
  test('正常 - 慢解码大动图播放不跳帧不乱序', async ({ page, perfBaseline }) => {
    await openBigAnimVolume(page);

    const canvas = page.locator('[data-testid="smart-image"] canvas[data-state="playing"]');
    await expect(canvas).toBeVisible({ timeout: 10000 });

    // 预热缓冲：跳过首帧解码耗时波动期（该期间帧间隔可能短于帧时长，属播放契约的
    // 自然行为，不丢帧不乱序）——等播放节拍稳定（≥2 次帧推进且最近间隔 ≥50ms）
    // 后再开始采样
    await waitForStablePlayback(canvas);

    // 采样 2.5s：慢解码下帧间隔 ≈100ms（decode 耗时远小于帧时长）→ ~25 次帧变化
    const events = await samplePixelChanges(canvas, 2500);
    expectFrameIntervalsStable(perfBaseline, events, 10, '慢解码下播放间隔');
    // 帧序不乱：颜色事件严格红/蓝交替（并发乱序绘制时同色帧会连续出现——
    // 同色不产生新事件，此断言为乱序情形的兜底保护）
    const keys = events.map((e) => e.key);
    for (let i = 1; i < keys.length; i++) {
      expect(keys[i], `帧序应红/蓝交替（第 ${i} 次变化），实际 ${keys[i]}`).not.toBe(keys[i - 1]);
    }
  });

  /**
   * 异常 - 播放中快速暂停并立即恢复时播放不乱序不跳帧
   * 场景：共享动图卷 zzz_anim_big（2000x2000 2 帧红/蓝动画 GIF，100ms/帧，LZW 多子块编码，
   *       由共享动图组物化），row_fill 模式打开（初始暂停），点击
   *       播放稳定后暂停并立即恢复（两次连续点击，decode 在途期间完成 pause→resume），
   *       恢复后节拍稳定时 5ms 轮询采样 2.5s
   * 预期：暂停丢弃在途解码结果（画面冻结）、恢复后从同一帧号重新解码（不丢帧不跳帧）——
   *       完整帧间隔数量 ≥10、平均节拍相对基线不退化（漂移 ≤15%）、单发间隔不超过
   *       基线节拍 3 倍、帧事件红/蓝严格交替（不乱序）
   * 覆盖：播放链唯一状态检查（playing）丢弃在途解码结果 + 暂停不改帧号（恢复后从同一
   *       帧号重新解码）——暂停→恢复竞态下帧序与节拍保持
   */
  test('异常 - 播放中快速暂停并立即恢复时播放不乱序不跳帧', async ({ page, perfBaseline }) => {
    await openBigAnimVolume(page);

    const displaySelect = page.locator('select').first();
    await expect(displaySelect).toBeVisible({ timeout: 3000 });
    await displaySelect.selectOption('row_fill');
    await waitForPerf(page, 1500, perfBaseline); // 等行填充布局与图片加载落地

    const canvas = page.locator('[data-testid="smart-image"][data-kind="animated"] canvas');
    await expect(canvas).toHaveAttribute('data-state', 'paused', { timeout: 10000 });
    const playLayer = page.locator('[data-testid="smart-image-play-layer"]');

    // 点击播放命中层 → 稳定 → 暂停并立即恢复（decode 在途期间完成 pause→resume）
    await playLayer.click();
    await expect(canvas).toHaveAttribute('data-state', 'playing', { timeout: 5000 });
    await waitForPerf(page, 400, perfBaseline);
    await playLayer.click();
    await expect(canvas).toHaveAttribute('data-state', 'paused', { timeout: 5000 });
    await playLayer.click();
    await expect(canvas).toHaveAttribute('data-state', 'playing', { timeout: 5000 });
    // 缓冲跳过恢复后首帧立即推进（startLoop 首次调度 delay≈0），采样落在稳定节拍上
    await waitForPerf(page, 400, perfBaseline);

    // 采样 2.5s：恢复后帧间隔 ≈100ms → ~25 次帧变化
    const events = await samplePixelChanges(canvas, 2500);
    expectFrameIntervalsStable(perfBaseline, events, 10, '暂停恢复后播放间隔');
    // 帧序不乱：颜色事件严格红/蓝交替（暂停丢弃在途解码结果、恢复从同一帧号重新解码后帧序保持）
    const keys = events.map((e) => e.key);
    for (let i = 1; i < keys.length; i++) {
      expect(keys[i], `帧序应红/蓝交替（第 ${i} 次变化），实际 ${keys[i]}`).not.toBe(keys[i - 1]);
    }
  });
});

test.describe('动图调试开关', () => {
  test.beforeAll(async ({ request }) => {
    await ensureSharedRoots(request);
  });

  /** 打开设置面板并勾选「调试层」（checkbox，保存后持久化到 localStorage）；保存后的落盘缓冲按性能基线缩放 */
  async function enableDebugSetting(page: Page, perfBaseline: PerfBaseline) {
    await page.goto('/');
    await page.waitForLoadState('networkidle');
    await page.locator('button[aria-label="设置"]').click();
    const debugCheckbox = page.locator('input[aria-label="调试层"]');
    await expect(debugCheckbox).toBeVisible({ timeout: 3000 });
    await debugCheckbox.check();
    await page.getByRole('button', { name: '保存' }).click();
    await expect(debugCheckbox).not.toBeVisible({ timeout: 1000 });
    // persist 落盘后重载页面生效（zustand persist → localStorage）
    await waitForPerf(page, 300, perfBaseline);
  }

  /**
   * 正常 - 开启动图调试信息后动图画面显示调试数据
   * 场景：设置面板勾选「调试层」并保存，打开动图卷（anim.gif 2 帧 100ms/帧）single 模式自动播放
   * 预期：smart-image-debug 调试层可见且文本含帧号/总帧数（2 帧动图，`/2`）、playing 状态
   *       与 ms 指标字样；指标随播放更新（间隔 300ms 采样两次文本不同——解码耗时/帧号随
   *       帧推进变化）；静态页同样呈现调试层（翻到第 3 页 static.gif 后文本转为静态行：
   *       kind=static、load=ready、size、bytes，不含帧 / 解码 / 进度行）
   * 覆盖：设置 smartimage.debug 开启 → SmartImage 对静态与动图同一判定渲染调试层，
   *       动图每帧直写指标文本、静态图只写身份 / 状态 / 尺寸 / 字节行
   */
  test('正常 - 开启动图调试信息后动图画面显示调试数据', async ({ page, perfBaseline }) => {
    await enableDebugSetting(page, perfBaseline);
    await openAnimVolume(page);

    const debug = page.locator('[data-testid="smart-image-debug"]');
    await expect(debug).toBeVisible({ timeout: 5000 });

    // 文本含五项指标：帧号/总帧数（2 帧动图）、playing 状态、ms 指标
    await expect(async () => {
      const text = (await debug.textContent()) ?? '';
      expect(text, `调试层应含帧号/总帧数（实际 ${text}）`).toMatch(/\d+\s*\/\s*2/);
      expect(text, '调试层应含 playing 状态').toContain('playing');
      expect(text, '调试层应含 ms 指标').toContain('ms');
    }).toPass({ timeout: 5000 });

    // 指标随播放更新：间隔 300ms 采样两次文本不同（解码耗时浮点每帧变化）
    const t1 = await debug.textContent();
    await page.waitForTimeout(300);
    const t2 = await debug.textContent();
    expect(t1, '调试层文本应随播放更新（两次采样不同）').not.toBe(t2);

    // 静态页同样呈现调试层：翻到第 3 页（static.gif）后文本转为静态行（身份 / 状态 / 尺寸 /
    // 字节），不含动图指标与进度行——逐次确认页码落地再按下一次
    await page.keyboard.press('ArrowRight');
    await expect(page.locator('[data-testid="pager-label"]')).toHaveText(/2\s*\/\s*3/, { timeout: 5000 });
    await page.keyboard.press('ArrowRight');
    await expect(page.locator('[data-testid="pager-label"]')).toHaveText(/3\s*\/\s*3/, { timeout: 3000 });
    await expect(debug).toHaveCount(1);
    await expect(async () => {
      const lines = parseImageDebugLines((await debug.textContent()) ?? '');
      expect(imageDebugLineValue(lines, 'kind')).toBe('static');
      expect(imageDebugLineValue(lines, 'load')).toBe('ready');
      expect(imageDebugLineValue(lines, 'size')).toMatch(/^\d+ x \d+$/);
      expect(imageDebugLineValue(lines, 'bytes')).toMatch(/^\d+$/);
      for (const animatedOnly of ['decode', 'interval', 'frame', 'duration', 'state', 'progress']) {
        expect(imageDebugLineValue(lines, animatedOnly), `静态图不应有 ${animatedOnly} 行`).toBeNull();
      }
    }).toPass({ timeout: 5000 });
  });

  /**
   * 异常 - 默认关闭时动图画面不显示调试信息
   * 场景：不勾选「调试层」（默认关闭）直接打开动图卷（anim.gif）single 模式自动播放
   * 预期：smart-image-debug 不存在（零开销：不采集指标、不渲染调试层）；动图播放不受
   *       影响（canvas data-state=playing 正常）
   * 覆盖：开关默认关闭 → 调试层不渲染且播放路径零改动
   */
  test('异常 - 默认关闭时动图画面不显示调试信息', async ({ page }) => {
    await openAnimVolume(page);

    await expect(page.locator('[data-testid="smart-image-debug"]')).toHaveCount(0);
    // 播放路径不受影响：动图正常自动播放
    await expect(
      page.locator('[data-testid="smart-image"][data-kind="animated"] canvas[data-state="playing"]'),
    ).toBeVisible({ timeout: 5000 });
  });

  /**
   * 正常 - 阅读器内开启调试层保存后动图页立即呈现调试数据（不刷新页面）
   * 场景：动图卷 single 模式打开（anim.gif 自动播放），在阅读器内打开设置弹层勾选「调试层」并保存
   * 预期：保存后调试层立即出现在当前动图上（不依赖刷新）、文本含 decode / interval / frame /
   *       duration / state 五项指标；页面未重载（保存前写入的页面标记仍在）
   * 覆盖：设置保存 → 模块更新回调刷新运行态 → 已挂载的图片立即按开关呈现调试层与指标文本
   */
  test('正常 - 阅读器内开启调试层保存后动图页立即呈现调试数据', async ({ page }) => {
    await openAnimVolume(page);
    await expect(
      page.locator('[data-testid="smart-image"][data-kind="animated"] canvas[data-state="playing"]'),
    ).toBeVisible({ timeout: 5000 });
    await expect(page.locator('[data-testid="smart-image-debug"]')).toHaveCount(0);

    // 页面标记：保存后仍在 = 没有整页重载（重载会重建 window）
    await page.evaluate(() => {
      (window as unknown as Record<string, unknown>).__jianceE2eOpenedAt = 'no-reload';
    });

    await page.locator('button[aria-label="设置"]').click();
    const debugCheckbox = page.locator('input[aria-label="调试层"]');
    await expect(debugCheckbox).toBeVisible({ timeout: 3000 });
    await debugCheckbox.check();
    await page.getByRole('button', { name: '保存' }).click();
    await expect(debugCheckbox).not.toBeVisible({ timeout: 3000 });

    // 调试层随开关立即呈现
    const debug = page.locator('[data-testid="smart-image-debug"]');
    await expect(debug).toBeVisible({ timeout: 5000 });
    await expect(async () => {
      const text = (await debug.textContent()) ?? '';
      expect(text, `调试层应含 decode 指标（实际 ${text}）`).toContain('decode:');
      expect(text, `调试层应含 interval 指标（实际 ${text}）`).toContain('interval:');
      expect(text, `调试层应含帧号/总帧数（实际 ${text}）`).toMatch(/frame:\s*\d+\s*\/\s*2/);
      expect(text, `调试层应含 duration 指标（实际 ${text}）`).toContain('duration:');
      expect(text, `调试层应含播放状态（实际 ${text}）`).toMatch(/state:\s*(playing|paused)/);
    }).toPass({ timeout: 5000 });

    expect(
      await page.evaluate(() => (window as unknown as Record<string, unknown>).__jianceE2eOpenedAt ?? null),
      '调试层应在不刷新页面的前提下生效',
    ).toBe('no-reload');
  });

  /**
   * 正常 - 静态图在调试开启且已加载时应该呈现调试图层并显示身份 / 状态 / 尺寸 / 字节行
   * 场景：普通静态卷（sample-folder，100×150 PNG）single 模式打开，在阅读器内打开设置弹层
   *       勾选「调试层」并保存
   * 预期：smart-image-debug 出现（不刷新页面），文本按行解析为：labels 含卷与页
   *       （volumeId / pageIndex）、kind=static、load=ready、size=100 x 150、bytes 为正数；
   *       不含动图专属行（decode / interval / frame / duration / state / progress）
   * 覆盖：静态图与动图同一判定渲染调试层；调试图层呈现身份 / 状态 / 尺寸 / 字节四组，
   *       按图形种类的适用性分行
   */
  test('正常 - 静态图在调试开启且已加载时应该呈现调试层并显示身份、状态、尺寸与字节行', async ({ page }) => {
    await openNormalVolume(page);
    await expect(page.locator('[data-testid="smart-image"][data-kind="static"] img')).toBeVisible({ timeout: 5000 });

    await page.locator('button[aria-label="设置"]').click();
    const debugCheckbox = page.locator('input[aria-label="调试层"]');
    await expect(debugCheckbox).toBeVisible({ timeout: 3000 });
    await debugCheckbox.check();
    await page.getByRole('button', { name: '保存' }).click();
    await expect(debugCheckbox).not.toBeVisible({ timeout: 3000 });

    const debug = page.locator('[data-testid="smart-image-debug"]');
    await expect(debug).toHaveCount(1, { timeout: 5000 });
    await expect(async () => {
      const lines = parseImageDebugLines((await debug.textContent()) ?? '');
      const labels = imageDebugLineValue(lines, 'labels');
      expect(labels, `身份行应含卷：${labels}`).toMatch(/volumeId=\d+/);
      expect(labels, `身份行应含页：${labels}`).toMatch(/pageIndex=\d+/);
      expect(imageDebugLineValue(lines, 'kind')).toBe('static');
      expect(imageDebugLineValue(lines, 'load')).toBe('ready');
      expect(imageDebugLineValue(lines, 'size')).toBe('100 x 150');
      expect(Number(imageDebugLineValue(lines, 'bytes'))).toBeGreaterThan(0);
      for (const animatedOnly of ['decode', 'interval', 'frame', 'duration', 'state', 'progress']) {
        expect(imageDebugLineValue(lines, animatedOnly), `静态图不应有 ${animatedOnly} 行`).toBeNull();
      }
    }).toPass({ timeout: 5000 });
    await expect(page.locator('[data-testid="smart-image"][data-kind="static"] img')).toBeVisible();
  });

  /**
   * 正常 - 动图调试信息应该保留既有五行标签与相对顺序并追加单轮循环进度
   * 场景：开启动图调试信息后打开动图卷（anim.gif 2 帧 100ms/帧）single 模式自动播放
   * 预期：文本按行解析后，既有五行 decode / interval / frame / duration / state 的标签、
   *       相对顺序与取值格式不变；progress 行追加在 state 之后，取值 0..1 且随播放推进
   *       出现 ≥2 种取值；身份 / 状态 / 尺寸 / 字节行位于这些指标行之前
   * 覆盖：动图指标行沿用既有行标签、取值格式与相对顺序，单轮循环进度追加在其后
   */
  test('正常 - 动图调试信息应该保留既有五行标签与相对顺序并追加单轮循环进度', async ({ page, perfBaseline }) => {
    await enableDebugSetting(page, perfBaseline);
    await openAnimVolume(page);

    const debug = page.locator('[data-testid="smart-image-debug"]');
    await expect(debug).toHaveCount(1, { timeout: 5000 });
    const readLines = async () => parseImageDebugLines((await debug.textContent()) ?? '');

    await expect(async () => {
      const lines = await readLines();
      const order = lines.map((line) => line.label);
      const animatedLabels = order.filter((label) =>
        ['decode', 'interval', 'frame', 'duration', 'state', 'progress'].includes(label),
      );
      expect(animatedLabels, '既有五行保留原相对顺序，progress 追加在其后').toEqual([
        'decode',
        'interval',
        'frame',
        'duration',
        'state',
        'progress',
      ]);
      // 身份 / 状态 / 尺寸 / 字节行在动图指标行之前
      const firstMetric = order.indexOf('decode');
      for (const fact of ['labels', 'kind', 'load', 'size', 'bytes']) {
        expect(order.indexOf(fact), `${fact} 行应在指标行之前`).toBeLessThan(firstMetric);
      }
      // 既有五行的取值格式不变
      expect(imageDebugLineValue(lines, 'decode')).toMatch(/^[\d.]+ ms$/);
      expect(imageDebugLineValue(lines, 'interval')).toMatch(/^[\d.]+ ms$/);
      expect(imageDebugLineValue(lines, 'frame')).toMatch(/^\d+\/2$/);
      expect(imageDebugLineValue(lines, 'duration')).toMatch(/^[\d.]+ ms$/);
      expect(imageDebugLineValue(lines, 'state')).toMatch(/^(playing|paused)$/);
      const progress = Number(imageDebugLineValue(lines, 'progress'));
      expect(progress, '单轮循环进度应在 0..1').toBeGreaterThanOrEqual(0);
      expect(progress).toBeLessThanOrEqual(1);
    }).toPass({ timeout: 5000 });

    // 进度随播放推进：多次采样出现 ≥2 种取值（2 帧动图，采样窗口覆盖多轮）
    const progresses = new Set<string>();
    for (let index = 0; index < 6; index += 1) {
      progresses.add(imageDebugLineValue(await readLines(), 'progress') ?? '');
      await page.waitForTimeout(100);
    }
    expect(progresses.size, '单轮循环进度应随播放推进变化').toBeGreaterThanOrEqual(2);
  });

  /**
   * 异常 - 调试关闭时静态图应该不呈现调试图层
   * 场景：不勾选「调试层」（默认关闭）打开普通静态卷（PNG 页）single 模式
   * 预期：静态图正常呈现（img 可见），smart-image-debug 不存在
   * 覆盖：调试层求值 = 调试开关开启（静态图与动图同一判定）；关闭时不渲染调试层
   */
  test('异常 - 调试关闭时静态图应该不呈现调试图层', async ({ page }) => {
    await openNormalVolume(page);
    await expect(page.locator('[data-testid="smart-image"][data-kind="static"] img')).toBeVisible({ timeout: 5000 });
    await expect(page.locator('[data-testid="smart-image-debug"]')).toHaveCount(0);
  });
});

test.describe('动图暂停播放图标（SmartImage 渲染层）', () => {
  test.beforeAll(async ({ request }) => {
    await ensureSharedRoots(request);
  });

  /**
   * 正常 - 动图加载完成未播放（初始暂停）时画面显示播放图标，点击命中层播放后消失
   * 场景：动图卷 row_fill 模式（2 动图初始暂停 + 1 静态）；逐个点击动图的播放命中层开始播放
   * 预期：2 个动图（anim.gif/anim.webp）画面均显示播放图标（smart-image-play-badge）；
   *       点击第一个动图命中层播放（data-state=playing）→ 其图标消失（剩 1 个）；
   *       点击第二个动图命中层播放 → 图标全部消失
   * 覆盖：播放角标层是常驻命中层（已就绪动图 + 允许手动播放 + 未冻结），层内图标只在暂停时呈现
   */
  test('正常 - 动图初始暂停时画面显示播放图标且点击播放后消失', async ({ page, perfBaseline }) => {
    await openAnimVolumeRowFill(page, perfBaseline);

    const animatedImages = page.locator('[data-testid="smart-image"][data-kind="animated"]');
    await expect(animatedImages).toHaveCount(2, { timeout: 5000 });

    // 加载完成未播放（初始 paused）→ 每个动图画面显示播放图标
    const badges = page.locator('[data-testid="smart-image-play-badge"]');
    await expect(badges).toHaveCount(2, { timeout: 5000 });

    // 点击第一个动图（anim.gif）的命中层播放 → 其图标消失（anim.webp 仍暂停 → 剩 1 个）
    const gifCanvas = animatedImages.first().locator('canvas');
    await expect(gifCanvas).toHaveAttribute('data-state', 'paused', { timeout: 5000 });
    await animatedImages.first().locator('[data-testid="smart-image-play-layer"]').click();
    await expect(gifCanvas).toHaveAttribute('data-state', 'playing', { timeout: 5000 });
    await expect(badges).toHaveCount(1, { timeout: 5000 });

    // 点击第二个动图（anim.webp）的命中层播放 → 图标全部消失
    const webpCanvas = animatedImages.nth(1).locator('canvas');
    await animatedImages.nth(1).locator('[data-testid="smart-image-play-layer"]').click();
    await expect(webpCanvas).toHaveAttribute('data-state', 'playing', { timeout: 5000 });
    await expect(badges).toHaveCount(0, { timeout: 5000 });
  });

  /**
   * 异常 - 静态图路径不渲染播放图标
   * 场景：普通静态卷（PNG 页）single 模式打开
   * 预期：smart-image data-kind=static（<img> 渲染，非 canvas 播放器路径），
   *       smart-image-play-badge 不存在
   * 覆盖：静态路径（不含播放器，无播放状态）不渲染播放图标
   */
  test('异常 - 静态图路径不渲染播放图标', async ({ page }) => {
    await openNormalVolume(page);

    const staticImage = page.locator('[data-testid="smart-image"][data-kind="static"]');
    await expect(staticImage).toBeVisible({ timeout: 5000 });
    await expect(staticImage.locator('img')).toBeVisible({ timeout: 5000 });
    await expect(page.locator('[data-testid="smart-image-play-badge"]')).toHaveCount(0);
  });

  /**
   * 异常 - 横向连页模式不显示播放图标
   * 场景：动图卷切到 scroll 模式——中心槽（anim.gif）自动播放、侧槽（anim.webp）
   *       保持暂停（窗口 9 槽内 3 页全部渲染，侧槽动图存在且处于 paused）
   * 预期：smart-image-play-badge 不存在（badge count=0）——中心槽播放中本就不显示，
   *       侧槽动图即使暂停也不显示（横向连页未开启「允许手动播放」，不渲染暂停态播放图标）
   * 覆盖：播放图标随「允许手动播放」开关渲染；横向连页模式行为 = 不显示播放图标
   */
  test('异常 - 横向连页模式不显示播放图标', async ({ page }) => {
    await openAnimVolumeScroll(page);

    // scroll 模式：中心槽动图自动播放（data-state=playing）；侧槽动图暂停亦不显示图标
    await expect(
      page.locator('[data-testid="smart-image"][data-kind="animated"] canvas[data-state="playing"]'),
    ).toBeVisible({ timeout: 5000 });
    await expect(page.locator('[data-testid="smart-image-play-badge"]')).toHaveCount(0);
  });

  /**
   * 正常 - 未播放动图点击播放命中层后开始播放且命中层始终存在
   * 场景：动图卷 row_fill 模式，第一个动图（anim.gif）初始暂停
   * 预期：点击播放命中层 → canvas data-state=playing、播放图标消失、命中层仍在（1 个）；
   *       再点击命中层 → data-state=paused、播放图标重新出现、命中层仍在
   * 覆盖：命中层不随播放状态消失（已就绪动图 + 允许手动播放 + 未冻结即存在），
   *       层内图标只在暂停时呈现；播放中的图片可经命中层点回暂停
   */
  test('正常 - 未播放动图点击播放命中层后开始播放且命中层始终存在', async ({ page, perfBaseline }) => {
    await openAnimVolumeRowFill(page, perfBaseline);

    const image = page.locator('[data-testid="smart-image"][data-kind="animated"]').first();
    const canvas = image.locator('canvas');
    const playLayer = image.locator('[data-testid="smart-image-play-layer"]');
    const badge = image.locator('[data-testid="smart-image-play-badge"]');
    await expect(canvas).toHaveAttribute('data-state', 'paused', { timeout: 5000 });
    await expect(playLayer).toHaveCount(1, { timeout: 5000 });
    await expect(badge).toHaveCount(1, { timeout: 5000 });

    await playLayer.click();
    await expect(canvas).toHaveAttribute('data-state', 'playing', { timeout: 5000 });
    await expect(badge).toHaveCount(0, { timeout: 5000 });
    await expect(playLayer).toHaveCount(1, { timeout: 5000 });

    await playLayer.click();
    await expect(canvas).toHaveAttribute('data-state', 'paused', { timeout: 5000 });
    await expect(badge).toHaveCount(1, { timeout: 5000 });
    await expect(playLayer).toHaveCount(1, { timeout: 5000 });
  });

  /**
   * 正常 - 工具栏开启时点击播放命中层不触发播放而关闭工具栏后恢复
   * 场景：动图卷 row_fill 模式，第一个动图初始暂停
   * 预期：未开工具栏时点击命中层可播放（基准）并点回暂停；开启工具栏后工具栏层位于全部
   *       图层之上、整图命中，点击同一位置由工具栏层消费 → canvas 仍 paused；关闭工具栏后
   *       再点同一位置 → 恢复响应（playing）
   * 覆盖：工具栏层是最高图层且整图命中（点击不向下传递）；工具栏不承担播放 / 暂停动作，
   *       关闭后下层（图片内容与播放命中层）恢复接收点击
   */
  test('正常 - 工具栏开启时点击播放命中层不触发播放而关闭后恢复', async ({ page, perfBaseline }) => {
    await openAnimVolumeRowFill(page, perfBaseline);

    const image = page.locator('[data-testid="smart-image"][data-kind="animated"]').first();
    const canvas = image.locator('canvas');
    const playLayer = image.locator('[data-testid="smart-image-play-layer"]');
    const toolbar = image.locator('[data-testid="smart-image-toolbar"]');
    const toggle = toolbarToggle(page);
    await expect(canvas).toHaveAttribute('data-state', 'paused', { timeout: 5000 });

    // 基准：未开工具栏时点击命中层正中 → 播放，再点回暂停
    const box = await playLayer.boundingBox();
    expect(box).not.toBeNull();
    const centerX = box!.x + box!.width / 2;
    const centerY = box!.y + box!.height / 2;
    await page.mouse.click(centerX, centerY);
    await expect(canvas).toHaveAttribute('data-state', 'playing', { timeout: 5000 });
    await playLayer.click();
    await expect(canvas).toHaveAttribute('data-state', 'paused', { timeout: 5000 });

    // 开启工具栏：工具栏层铺满整图、位于最上层，点击同一位置被它消费 → 不触发播放
    await toggle.click();
    await expect(toggle).toHaveAttribute('data-active', 'true');
    await expect(toolbar).toHaveCount(1, { timeout: 5000 });
    await expect(toolbar).toBeVisible();
    await page.mouse.click(centerX, centerY);
    await waitForPerf(page, 300, perfBaseline); // 点击后的观察缓冲（等潜在副作用落地）
    await expect(canvas).toHaveAttribute('data-state', 'paused');

    // 关闭工具栏：下层恢复接收点击，同一位置再点 → 播放
    await toggle.click();
    await expect(toggle).toHaveAttribute('data-active', 'false');
    await expect(toolbar).toHaveCount(0, { timeout: 5000 });
    await page.mouse.click(centerX, centerY);
    await expect(canvas).toHaveAttribute('data-state', 'playing', { timeout: 5000 });
  });
});

test.describe('手动播放交互范围（仅开启「允许手动播放」的显示模式点击生效）', () => {
  test.beforeAll(async ({ request }) => {
    await ensureSharedRoots(request);
  });

  /**
   * 异常 - 单页模式未开启手动播放，点击动图画面不切换播放且无播放图标
   * 场景：动图卷 single 模式，中心页 anim.gif 由模式发 resume 指令自动播放中
   * 预期：播放层常在（已就绪动图即存在，与「允许手动播放」开关无关）且层内进度条
   *       常显推进；点击画面正中由播放层消费且无动作——canvas data-state 仍为
   *       playing（不会切到暂停）；画面无播放图标（smart-image-play-badge 不存在）
   * 覆盖：点击绑定——允许与否只决定按钮显示与点击切换，播放层呈现、命中与进度条
   *       不受开关影响；单页不开启手动播放
   */
  test('异常 - 单页模式点击动图不切换播放且无播放图标', async ({ page, perfBaseline }) => {
    await openAnimVolume(page);

    const image = page.locator('[data-testid="smart-image"][data-kind="animated"]');
    const canvas = image.locator('canvas');
    await expect(canvas).toHaveCount(1, { timeout: 5000 });
    await expect(canvas).toHaveAttribute('data-state', 'playing', { timeout: 5000 });
    await expect(page.locator('[data-testid="smart-image-play-badge"]')).toHaveCount(0);

    // 播放层常在（开关无关）且进度条常显推进：点击由该层消费、无动作
    await expect(image.locator('[data-testid="smart-image-play-layer"]')).toHaveCount(1, { timeout: 5000 });
    const progress = image.locator('[data-testid="smart-image-play-progress"]');
    await expect(progress).toBeVisible({ timeout: 5000 });
    const widths = await sampleRibbonWidths(progress, 6);
    expect(widths.some((w) => w > 0), '未开启手动播放时进度填充仍应随播放推进').toBe(true);
    expect(new Set(widths).size, '进度填充宽度应推进（≥2 种宽度）').toBeGreaterThanOrEqual(2);

    // 点击画面正中：不切换播放状态（仍 playing），无图标出现，进度条不受点击影响
    const box = await canvas.boundingBox();
    expect(box).not.toBeNull();
    await page.mouse.click(box!.x + box!.width / 2, box!.y + box!.height / 2);
    await waitForPerf(page, 200, perfBaseline); // 点击后的观察缓冲（等潜在副作用落地）
    await expect(canvas).toHaveAttribute('data-state', 'playing');
    await expect(page.locator('[data-testid="smart-image-play-badge"]')).toHaveCount(0);
    await expect(progress).toBeVisible();
  });

  /**
   * 异常 - 横向连页模式未开启手动播放，点击动图不切换播放且无播放图标
   * 场景：动图卷 scroll 模式：中心槽 anim.gif 自动播放、侧槽 anim.webp 初始暂停
   * 预期：播放层常在（已就绪动图即存在，与「允许手动播放」开关无关）且层内进度条
   *       常显——中心槽推进、侧槽停零；点击中心槽（播放中）画面由播放层消费且无
   *       动作——仍 playing（不切到暂停）；侧槽暂停动图保持 paused（不受影响）；
   *       全画面无播放图标（smart-image-play-badge 不存在）
   * 覆盖：点击绑定——允许与否只决定按钮显示与点击切换，播放层呈现、命中与进度条
   *       不受开关影响；横向连页不开启手动播放
   */
  test('异常 - 横向连页模式点击动图不切换播放且无播放图标', async ({ page, perfBaseline }) => {
    await openAnimVolumeScroll(page);

    const centerImage = page.locator(
      '[data-testid="scroll-center-cell"] [data-testid="smart-image"][data-kind="animated"]',
    );
    const centerCanvas = centerImage.locator('canvas');
    const sideImage = page.locator(
      '[data-testid="scroll-side-cell"] [data-testid="smart-image"][data-kind="animated"]',
    );
    const sideCanvas = sideImage.locator('canvas');
    await expect(centerCanvas).toHaveAttribute('data-state', 'playing', { timeout: 5000 });
    await expect(sideCanvas).toHaveCount(1, { timeout: 5000 });
    await expect(sideCanvas).toHaveAttribute('data-state', 'paused', { timeout: 5000 });
    await expect(page.locator('[data-testid="smart-image-play-badge"]')).toHaveCount(0);

    // 播放层常在（开关无关）：中心槽进度推进，侧槽进度停零（从未播放）
    await expect(centerImage.locator('[data-testid="smart-image-play-layer"]')).toHaveCount(1, { timeout: 5000 });
    await expect(sideImage.locator('[data-testid="smart-image-play-layer"]')).toHaveCount(1, { timeout: 5000 });
    const centerWidths = await sampleRibbonWidths(
      centerImage.locator('[data-testid="smart-image-play-progress"]'),
      6,
    );
    expect(centerWidths.some((w) => w > 0), '未开启手动播放时中心槽进度填充仍应推进').toBe(true);
    expect(new Set(centerWidths).size, '中心槽进度填充宽度应推进（≥2 种宽度）').toBeGreaterThanOrEqual(2);
    const [sideWidth] = await sampleRibbonWidths(
      sideImage.locator('[data-testid="smart-image-play-progress"]'),
      1,
    );
    expect(sideWidth, '侧槽暂停动图进度填充应停零（从未播放）').toBe(0);

    // 点击中心槽播放中画面：不切换（仍 playing），侧槽暂停动图保持不变
    const box = await centerCanvas.boundingBox();
    expect(box).not.toBeNull();
    await page.mouse.click(box!.x + box!.width / 2, box!.y + box!.height / 2);
    await waitForPerf(page, 200, perfBaseline); // 点击后的观察缓冲（等潜在副作用落地）
    await expect(centerCanvas).toHaveAttribute('data-state', 'playing');
    await expect(sideCanvas).toHaveAttribute('data-state', 'paused');
    await expect(page.locator('[data-testid="smart-image-play-badge"]')).toHaveCount(0);
    await expect(centerImage.locator('[data-testid="smart-image-play-progress"]')).toBeVisible();
  });
});

test.describe('图片工具栏（图片内部图层）', () => {
  test.beforeAll(async ({ request }) => {
    await ensureSharedRoots(request);
  });

  /**
   * 正常 - 状态栏工具栏开关默认关闭且点击开启后当前页出现工具栏再点关闭消失
   * 场景：打开动图卷（single 模式，第 1 页 anim.gif 自动播放）
   * 预期：开关按钮默认不激活（data-active=false）且图片无工具栏层；点击开关 → 按钮激活、
   *       当前页图片出现工具栏层与下载按钮；再点击 → 按钮失活、工具栏层消失
   * 覆盖：工具栏是图片内部图层（求值 = 开关开启且未冻结）；全局运行态默认关闭、状态栏按钮
   *       只呈现当前值并交回切换动作
   */
  test('正常 - 状态栏工具栏开关默认关闭且点击开启后当前页出现工具栏再点关闭消失', async ({ page }) => {
    await openAnimVolume(page);

    const toggle = toolbarToggle(page);
    const toolbar = page.locator('[data-testid="smart-image-toolbar"]');
    await expect(toggle).toHaveAttribute('data-active', 'false');
    await expect(page.locator('[data-testid="smart-image"][data-load-state="ready"]')).toHaveCount(1, { timeout: 5000 });
    await expect(toolbar).toHaveCount(0);

    await toggle.click();
    await expect(toggle).toHaveAttribute('data-active', 'true');
    await expect(toolbar).toHaveCount(1, { timeout: 5000 });
    await expect(toolbar).toBeVisible();
    await expect(page.locator('[data-testid="smart-image-download"]')).toBeVisible();

    await toggle.click();
    await expect(toggle).toHaveAttribute('data-active', 'false');
    await expect(toolbar).toHaveCount(0, { timeout: 5000 });
  });

  /**
   * 正常 - 各显示模式下所有已挂载图片都呈现工具栏层
   * 场景：动图卷开启工具栏后依次切换单页 / 双页 / 横向连页 / 行填充
   * 预期：每种模式下「已挂载图片数 = 工具栏层数」且至少一张；单页 1 张、双页本屏两页、
   *       横向连页按窗口内挂载数比对、行填充整卷 3 页全部挂载
   * 覆盖：工具栏开关是全局运行态——已挂载图片按它写入自身开关、新挂载的图片读取当前值；
   *       呈现不依赖图形种类（静态页与动图同样呈现）
   */
  test('正常 - 各显示模式下所有已挂载图片都呈现工具栏层', async ({ page, perfBaseline }) => {
    await openAnimVolumeWithToolbar(page);
    const displaySelect = page.locator('select').first();
    await expect(displaySelect).toBeVisible({ timeout: 3000 });

    const singleCount = await expectToolbarsOnAllMountedImages(page, '单页模式');
    expect(singleCount, '单页模式应挂载 1 张图片').toBe(1);

    await displaySelect.selectOption('double');
    await waitForPerf(page, 800, perfBaseline); // 等双页布局与本屏挂载落地
    const doubleCount = await expectToolbarsOnAllMountedImages(page, '双页模式');
    expect(doubleCount, '双页模式本屏应挂载 2 张图片').toBe(2);

    await displaySelect.selectOption('scroll');
    await waitForPerf(page, 1000, perfBaseline); // 等横向连页窗口挂载落地
    const scrollCount = await expectToolbarsOnAllMountedImages(page, '横向连页模式');
    expect(scrollCount, '横向连页窗口内应挂载图片').toBeGreaterThan(0);

    await displaySelect.selectOption('row_fill');
    await waitForPerf(page, 1500, perfBaseline); // 等行填充布局与整卷挂载落地
    const rowFillCount = await expectToolbarsOnAllMountedImages(page, '行填充模式');
    expect(rowFillCount, '行填充模式整卷 3 页应全部挂载').toBe(3);
  });

  /**
   * 正常 - 切页切显示模式切卷保持开关状态而离开阅读器后复位为关闭
   * 场景：动图卷开启工具栏 → 翻页 → 切到行填充 → 经卷导航浮窗跳到相邻动图卷 →
   *       返回画廊后再次进入原卷
   * 预期：翻页 / 切显示模式 / 切卷后开关保持激活且新挂载的图片都呈现工具栏层；
   *       离开阅读器即复位为默认关闭，再次进入时开关不激活、图片无工具栏层
   * 覆盖：全局运行态在阅读器会话内保持（不随换页 / 换模式 / 换卷重置），离开阅读器时复位；
   *       状态栏只切换全局值，不逐图下发
   */
  test('正常 - 切页切显示模式切卷保持开关状态而离开阅读器后复位为关闭', async ({ page, perfBaseline }) => {
    const anim = await resolveSharedVolume(page.request, ANIM_TITLE);
    await openAnimVolumeWithToolbar(page);
    await expectToolbarsOnAllMountedImages(page, '打开动图卷后');

    // 切页：翻到第 2 页（动画 WebP），开关保持激活、新页图片呈现工具栏
    await page.keyboard.press('ArrowRight');
    await expect(page.locator('[data-testid="pager-label"]')).toHaveText(/2\s*\/\s*3/, { timeout: 5000 });
    await expect(toolbarToggle(page)).toHaveAttribute('data-active', 'true');
    await expectToolbarsOnAllMountedImages(page, '切页后');

    // 切显示模式：行填充（本屏按当前页起铺），开关保持激活
    await page.locator('select').first().selectOption('row_fill');
    await waitForPerf(page, 1500, perfBaseline); // 等行填充布局与挂载落地
    await expect(toolbarToggle(page)).toHaveAttribute('data-active', 'true');
    expect(await expectToolbarsOnAllMountedImages(page, '切到行填充后')).toBeGreaterThan(0);

    // 切卷：经卷导航浮窗跳到相邻动图卷，开关保持激活、新卷图片呈现工具栏
    const target = await resolveSharedVolume(page.request, ANIM_MULTI_TITLE);
    await page.mouse.move(0, 300);
    await expect(page.locator('[data-testid="volume-navigator"]')).toBeVisible({ timeout: 5000 });
    const targetCard = page.locator(`[data-testid="navigator-card"][data-volume-id="${target.row.id}"]`);
    await expect(targetCard).toHaveCount(1, { timeout: 5000 });
    await targetCard.click();
    await expect(page.locator('[data-testid="reader-info-btn"]')).toHaveAttribute('title', ANIM_MULTI_TITLE, { timeout: 8000 });
    await expect(toolbarToggle(page)).toHaveAttribute('data-active', 'true');
    await expectToolbarsOnAllMountedImages(page, '切卷后');

    // 离开阅读器回画廊：全局运行态复位为默认关闭
    await page.locator('[aria-label="返回画廊"]').click();
    const card = page.locator(`[data-testid="volume-card"][data-vol-id="${anim.row.id}"]`);
    await expect(card).toBeVisible({ timeout: 5000 });
    await expect(page.locator('[data-testid="reader-view"]')).toHaveCount(0);

    // 再次进入原卷：开关为关、已挂载图片无工具栏层
    await card.dblclick();
    await expect(page.locator('[data-testid="reader-info-btn"]')).toHaveAttribute('title', ANIM_TITLE, { timeout: 8000 });
    await expect(toolbarToggle(page)).toHaveAttribute('data-active', 'false');
    await expect(page.locator('[data-testid="smart-image"]').first()).toBeVisible({ timeout: 5000 });
    await waitForPerf(page, 500, perfBaseline); // 等重新进入的图片挂载落地后再断言无工具栏层
    await expect(page.locator('[data-testid="smart-image-toolbar"]')).toHaveCount(0);
  });

  /**
   * 正常 - 工具栏开关与自动翻译开关互不影响
   * 场景：动图卷 single 模式，先开工具栏再开自动翻译，随后交替关闭
   * 预期：打开自动翻译后工具栏仍激活且各图仍呈现工具栏层；关闭工具栏后自动翻译仍激活；
   *       重新打开工具栏后自动翻译仍激活；关闭自动翻译后工具栏仍激活
   * 覆盖：两个开关各由自己的所有者持有（图片模块全局运行态 / 阅读器图层可见性），
   *       状态栏只呈现并分别切换，互不改写对方
   */
  test('正常 - 工具栏开关与自动翻译开关互不影响', async ({ page }) => {
    await openAnimVolumeWithToolbar(page);

    const translate = page.locator('[data-testid="translate-toggle"]');
    const toolbar = toolbarToggle(page);
    await expect(translate).toHaveAttribute('data-active', 'false');

    await translate.click();
    await expect(translate).toHaveAttribute('data-active', 'true');
    await expect(toolbar).toHaveAttribute('data-active', 'true');
    await expectToolbarsOnAllMountedImages(page, '打开自动翻译后');

    await toolbar.click();
    await expect(toolbar).toHaveAttribute('data-active', 'false');
    await expect(translate).toHaveAttribute('data-active', 'true');
    await expect(page.locator('[data-testid="smart-image-toolbar"]')).toHaveCount(0);

    await toolbar.click();
    await expect(toolbar).toHaveAttribute('data-active', 'true');
    await expect(translate).toHaveAttribute('data-active', 'true');
    await expectToolbarsOnAllMountedImages(page, '重新打开工具栏后');

    await translate.click();
    await expect(translate).toHaveAttribute('data-active', 'false');
    await expect(toolbar).toHaveAttribute('data-active', 'true');
    await expectToolbarsOnAllMountedImages(page, '关闭自动翻译后');
  });

  /**
   * 正常 - 切换缩放方式前后工具栏控件的显示尺寸保持不变
   * 场景：动图卷 single 模式开启工具栏，缩放方式由贴合窗口切到贴合高度
   * 预期：图片显示盒随缩放方式变化，但下载按钮的 boundingBox 宽高前后一致（固定显示尺寸）
   * 覆盖：工具栏控件不采用原图像素坐标、不随图片缩放，按固定显示尺寸呈现
   */
  test('正常 - 切换缩放方式前后工具栏控件的显示尺寸保持不变', async ({ page, perfBaseline }) => {
    await openAnimVolumeWithToolbar(page);

    const download = page.locator('[data-testid="smart-image-download"]');
    await expect(download).toBeVisible({ timeout: 5000 });
    const before = await download.boundingBox();
    expect(before, '下载按钮应可测量').not.toBeNull();
    expect(before!.width, '下载按钮宽度应为固定显示尺寸').toBeGreaterThan(0);
    expect(before!.height, '下载按钮高度应为固定显示尺寸').toBeGreaterThan(0);

    const zoomSelect = page.locator('select').nth(1);
    await expect(zoomSelect).toBeVisible({ timeout: 3000 });
    await zoomSelect.selectOption('fit_height');
    await waitForPerf(page, 500, perfBaseline); // 等缩放方式切换后的布局重算落地

    const after = await download.boundingBox();
    expect(after, '缩放方式切换后下载按钮应仍可测量').not.toBeNull();
    expect(after!.width, '下载按钮宽度不应随缩放方式变化').toBeCloseTo(before!.width, 1);
    expect(after!.height, '下载按钮高度不应随缩放方式变化').toBeCloseTo(before!.height, 1);
  });

  /**
   * 正常 - 点击下载得到当前页原图字节且文件名为短哈希加字节检测扩展名
   * 场景：动图卷 single 模式开启工具栏，在第 1 页（anim.gif）与第 2 页（动画 WebP）各下载一次
   * 预期：浏览器下载事件的文件名 = 8 位小写十六进制 + 按字节检测的扩展名（gif / webp），
   *       两页文件名不同；下载内容与 GET /api/volumes/:id/pages/:n 的字节完全一致
   * 覆盖：工具栏唯一控件动作——取原图原始字节经浏览器下载；扩展名按原始字节检测、
   *       文件名主体按图片地址短哈希生成
   */
  test('正常 - 点击下载得到当前页原图字节且文件名为短哈希加字节检测扩展名', async ({ page }) => {
    const anim = await resolveSharedVolume(page.request, ANIM_TITLE);
    await openAnimVolumeWithToolbar(page);

    const download = page.locator('[data-testid="smart-image-download"]');
    await expect(download).toBeVisible({ timeout: 5000 });

    // 第 1 页 = anim.gif
    const first = await downloadOnce(page, download);
    expect(first.name, `文件名应为 8 位小写十六进制 + 扩展名（实际 ${first.name}）`).toMatch(
      /^[0-9a-f]{8}\.(gif|webp|png|jpg|bin)$/,
    );
    expect(first.name.endsWith('.gif'), `GIF 页的扩展名应按字节检测为 gif（实际 ${first.name}）`).toBe(true);
    const firstApi = await page.request.get(`${BASE_URL}/api/volumes/${anim.row.id}/pages/0`);
    expect(firstApi.ok()).toBe(true);
    expect(first.bytes.equals(await firstApi.body()), '第 1 页下载内容应等于原图字节').toBe(true);

    // 第 2 页 = 动画 WebP：翻页后扩展名随之变化，内容为第 2 页原图字节
    await page.keyboard.press('ArrowRight');
    await expect(page.locator('[data-testid="pager-label"]')).toHaveText(/2\s*\/\s*3/, { timeout: 5000 });
    await expect(page.locator('[data-testid="smart-image"][data-load-state="ready"]')).toHaveCount(1, { timeout: 5000 });
    const second = await downloadOnce(page, download);
    expect(second.name, `WebP 页的扩展名应按字节检测为 webp（实际 ${second.name}）`).toMatch(
      /^[0-9a-f]{8}\.(gif|webp|png|jpg|bin)$/,
    );
    expect(second.name.endsWith('.webp'), `WebP 页的扩展名应按字节检测为 webp（实际 ${second.name}）`).toBe(true);
    expect(second.name, '不同页的图片地址短哈希应不同（文件名不同）').not.toBe(first.name);
    const secondApi = await page.request.get(`${BASE_URL}/api/volumes/${anim.row.id}/pages/1`);
    expect(secondApi.ok()).toBe(true);
    expect(second.bytes.equals(await secondApi.body()), '第 2 页下载内容应等于原图字节').toBe(true);
  });

  /**
   * 异常 - 图片加载中四个显示模式均不呈现任何图层
   * 场景：动图卷 zzz_anim_restart（12 页）single 模式开启工具栏，对页图片请求注入 2.5s 延迟后
   *       依次翻页 / 切双页 / 切横向连页 / 切行填充——前三种模式挂载出停在加载中的新页；行填充
   *       布局经批量取页（不在注入范围）完成，只挂载初始化完成的页
   * 预期：单页 / 双页 / 横向连页下加载中的图片都不呈现任何图层（工具栏层、下载按钮、播放命中层
   *       与外部图层宿主均不存在，工具栏不可见），不再有未就绪的禁用态；页面上工具栏层只出现在
   *       已就绪图片上（层数 = 已就绪图片数）；行填充不挂载未就绪页视图（出现的页图片均已就绪）；
   *       请求放行后图片全部就绪，工具栏按开关出现且下载可用
   * 覆盖：统一呈现门——图片已加载且未冻结才呈现图层，加载中不呈现任何图层；门内工具栏求值
   *       = 开关开启且未冻结；行填充只挂载已初始化完成的页
   */
  test('异常 - 图片加载中四个显示模式均不呈现任何图层', async ({ page }) => {
    await openSharedVolumeWithToolbar(page, ANIM_RESTART_TITLE);
    await expect(page.locator('[data-testid="smart-image"][data-load-state="ready"]')).toHaveCount(1, {
      timeout: 5000,
    });
    await expect(page.locator('[data-testid="smart-image-toolbar"]')).toHaveCount(1, { timeout: 5000 });

    const restore = await routeTransientFailure(page, '**/api/volumes/*/pages/*', { delayMs: 2500 });
    try {
      // 单页：翻页 → 新页挂载并停在加载中
      await page.keyboard.press('ArrowRight');
      await expect(page.locator('[data-testid="pager-label"]')).toHaveText(/2\s*\/\s*12/, { timeout: 5000 });
      await expectNoLayersOnUnreadyImages(page, 'loading', '单页模式');

      await selectDisplayMode(page, 'double');
      await expectNoLayersOnUnreadyImages(page, 'loading', '双页模式');

      await selectDisplayMode(page, 'scroll');
      await expectNoLayersOnUnreadyImages(page, 'loading', '横向连页模式');

      // 行填充：布局经批量取页完成，只挂载初始化完成的页（不出现未就绪的页视图）
      await selectDisplayMode(page, 'row_fill');
      await expectRowFillOnlyMountedReadyPages(page, '行填充模式');
    } finally {
      await restore();
    }

    // 请求放行后：图片全部就绪，工具栏按开关出现（每张已挂载图片各一层）且下载可用
    await expect(page.locator('[data-testid="smart-image"][data-load-state="loading"]')).toHaveCount(0, {
      timeout: 15000,
    });
    const mountedCount = await expectToolbarsOnAllMountedImages(page, '请求放行后');
    const downloadButtons = page.locator('[data-testid="smart-image-download"]');
    await expect(downloadButtons).toHaveCount(mountedCount, { timeout: 5000 });
    for (let index = 0; index < mountedCount; index += 1) {
      await expect(downloadButtons.nth(index), '加载完成后下载按钮应可用').toBeEnabled();
    }
  });

  /**
   * 异常 - 图片加载失败四个显示模式均不呈现任何图层
   * 场景：动图卷 zzz_anim_restart（12 页）single 模式开启工具栏，对页图片请求注入 500 错误后
   *       依次翻页 / 切双页 / 切横向连页 / 切行填充——前三种模式挂载出加载失败的新页；行填充
   *       布局经批量取页（不在注入范围）完成，只挂载初始化完成的页
   * 预期：单页 / 双页 / 横向连页下加载失败的图片都不呈现任何图层（工具栏层、下载按钮、播放
   *       命中层与外部图层宿主均不存在，工具栏不可见），不再有未就绪的禁用态；页面上工具栏层
   *       只出现在已就绪图片上；行填充不挂载未就绪页视图（批量取页命中的页已失败时布局失败、
   *       保持现场，出现的页图片均已就绪）；重新进入阅读器（整页重载清空图片管理器里的失败
   *       本体）后图片正常加载，工具栏按开关出现且下载可用
   * 覆盖：统一呈现门——加载失败不呈现任何图层；失败本体不自动重试，重新挂载同一地址仍为
   *       失败态，故正例经整页重载重新取用；行填充只挂载已初始化完成的页
   */
  test('异常 - 图片加载失败四个显示模式均不呈现任何图层', async ({ page }) => {
    await openSharedVolumeWithToolbar(page, ANIM_RESTART_TITLE);
    await expect(page.locator('[data-testid="smart-image"][data-load-state="ready"]')).toHaveCount(1, {
      timeout: 5000,
    });

    const restore = await routeTransientFailure(page, '**/api/volumes/*/pages/*', { status: 500 });
    try {
      // 单页：翻页 → 新页挂载并加载失败
      await page.keyboard.press('ArrowRight');
      await expect(page.locator('[data-testid="pager-label"]')).toHaveText(/2\s*\/\s*12/, { timeout: 5000 });
      await expectNoLayersOnUnreadyImages(page, 'failed', '单页模式');

      await selectDisplayMode(page, 'double');
      await expectNoLayersOnUnreadyImages(page, 'failed', '双页模式');

      await selectDisplayMode(page, 'scroll');
      await expectNoLayersOnUnreadyImages(page, 'failed', '横向连页模式');

      // 行填充：布局经批量取页完成，只挂载初始化完成的页（不出现未就绪的页视图）
      await selectDisplayMode(page, 'row_fill');
      await expectRowFillOnlyMountedReadyPages(page, '行填充模式');
    } finally {
      await restore();
    }

    // 重新进入阅读器（整页重载重置图片管理器）：图片正常加载，工具栏按开关出现且下载可用。
    // 显示模式沿用离开前的设置，故按「当前屏已挂载图片全部就绪且各有工具栏层」判定
    await openSharedVolumeWithToolbar(page, ANIM_RESTART_TITLE);
    await expect
      .poll(
        async () => page.locator('[data-testid="smart-image"][data-load-state="ready"]').count(),
        { timeout: 8000, message: '重新进入后图片应正常加载' },
      )
      .toBeGreaterThan(0);
    const mountedCount = await expectToolbarsOnAllMountedImages(page, '重新进入后');
    const downloadButtons = page.locator('[data-testid="smart-image-download"]');
    await expect(downloadButtons).toHaveCount(mountedCount, { timeout: 5000 });
    for (let index = 0; index < mountedCount; index += 1) {
      await expect(downloadButtons.nth(index), '重新加载后下载按钮应可用').toBeEnabled();
    }
  });

  /**
   * 正常 - 页面隐藏与恢复后动图不冻结且工具栏与播放命中层保持呈现
   * 场景：动图卷 row_fill 模式开启工具栏（3 页全部挂载、2 个动图暂停），派发页面隐藏与恢复可见
   * 预期：隐藏与恢复后都没有图片处于冻结态（data-frozen=true 数量为 0）；工具栏层、播放命中层
   *       与播放图标都保持呈现（图层不因页面隐藏被清除）
   * 覆盖：页面隐藏不冻结图片、不清除图层；是否显示与播放只由宿主显式下发
   */
  test('正常 - 页面隐藏与恢复后动图不冻结且工具栏与播放命中层保持呈现', async ({ page, perfBaseline }) => {
    await openAnimVolumeRowFill(page, perfBaseline);
    await toolbarToggle(page).click();
    await expect(toolbarToggle(page)).toHaveAttribute('data-active', 'true');

    const images = page.locator('[data-testid="smart-image"]');
    const toolbars = page.locator('[data-testid="smart-image-toolbar"]');
    const playLayers = page.locator('[data-testid="smart-image-play-layer"]');
    const badges = page.locator('[data-testid="smart-image-play-badge"]');
    await expectToolbarsOnAllMountedImages(page, '页面隐藏前');
    await expect(images).toHaveCount(3);

    // 页面隐藏
    await page.evaluate(() => {
      Object.defineProperty(document, 'hidden', { configurable: true, get: () => true });
      document.dispatchEvent(new Event('visibilitychange'));
    });
    await waitForPerf(page, 300, perfBaseline); // 等可见性变更被消费落地
    await expect(page.locator('[data-testid="smart-image"][data-frozen="true"]')).toHaveCount(0);
    await expect(toolbars).toHaveCount(3);
    await expect(playLayers).toHaveCount(2);
    await expect(badges).toHaveCount(2);

    // 恢复可见
    await page.evaluate(() => {
      delete (document as unknown as Record<string, unknown>).hidden;
      document.dispatchEvent(new Event('visibilitychange'));
    });
    await waitForPerf(page, 300, perfBaseline); // 等可见性变更被消费落地
    await expect(page.locator('[data-testid="smart-image"][data-frozen="true"]')).toHaveCount(0);
    await expect(toolbars).toHaveCount(3);
    await expect(playLayers).toHaveCount(2);
    await expect(badges).toHaveCount(2);
  });
});
