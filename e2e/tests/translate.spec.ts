/**
 * Copyright 2026 Arayuz
 * SPDX-License-Identifier: AGPL-3.0-only
 */

/**
 * 自动翻译（识别 / 翻译功能点）e2e
 *
 * 覆盖功能域：识别功能点提交图片内容取文字区域、翻译功能点提交文本批次取译文、
 * 译文图层（挂在图片的像素坐标宿主内；开关 / T 键同一入口的显示与隐藏、翻页丢弃与重建、
 * 双页每图各自一层、识别与译文分阶段落定、失败层呈现）
 *
 * 关键点：
 * - 识别：图片为空或非法 → 400；引擎未就绪（模型未就绪）→ 503
 * - 翻译：空文本批次 → 200 + 空译文列表；引擎未就绪 → 503；请求体缺字段 → 400
 * - 图层：data-testid="translation-layer"，阶段在 data-phase（`RECOGNIZED` 已识别待翻译 /
 *   `READY` 已就绪 / `FAILED` 失败），内部为 translation-box / translation-text；
 *   图层挂在 data-testid="smart-image-layer-host" 内（宿主宽高 = 原图自然尺寸、按显示尺寸整体缩放）
 * - 开关：状态栏按钮与 T 键是同一个开关（aria-pressed 同一状态），打开即呈现译文图层、关闭即隐藏；
 *   关闭只隐藏不删结果，重新打开直接复用（不重新识别）
 * - 消息：每图一条，文案「自动翻译」（键为图片实例标识、不含页号），状态进行中 / 完成 / 失败
 * - 容器内无模型，交互用例经网络拦截模拟后端响应
 * - 提交识别前页图按原尺寸重编码压缩：高熵大图压缩为同尺寸 JPEG（体积下降），
 *   小图无收益时回退原字节
 * - 两个功能点入参均不依赖页 / 卷身份，后端契约用例不触碰共享卷数据
 */
import {
  test,
  expect,
  ensureSharedRoots,
  resolveSharedVolume,
  openVolumeInReader,
  createPrivateRoot,
  cleanupPrivateRoot,
  cleanupAllPrivateRoots,
  BASE_URL,
  type Page,
} from '../fixtures';
import { buildNoisePng } from '../fixtures/data/builders';

test.beforeAll(async ({ request }) => {
  await ensureSharedRoots(request);
});

test.describe('Recognition API', () => {
  test('异常 - 识别图片非法时应该返回 400', async ({ request }) => {
    const res = await request.post(`${BASE_URL}/api/recognition`, {
      data: Buffer.from('not an image'),
      headers: { 'Content-Type': 'application/octet-stream' },
    });
    expect(res.status()).toBe(400);
    const body = await res.json();
    expect(body.error).toBeDefined();
  });

  test('异常 - 识别图片体为空时应该返回 400', async ({ request }) => {
    const res = await request.post(`${BASE_URL}/api/recognition`, {
      data: Buffer.alloc(0),
      headers: { 'Content-Type': 'application/octet-stream' },
    });
    expect(res.status()).toBe(400);
    const body = await res.json();
    expect(body.error).toBeDefined();
  });

  test('异常 - 识别引擎未就绪时应该返回 503 降级错误', async ({ request }) => {
    // 合法 1×1 PNG：图片校验通过后走引擎未就绪路径
    const png = Buffer.from(
      'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAAC0lEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==',
      'base64',
    );
    const res = await request.post(`${BASE_URL}/api/recognition`, {
      data: png,
      headers: { 'Content-Type': 'application/octet-stream' },
    });
    expect(res.status()).toBe(503);
    const body = await res.json();
    expect(body.error).toBeDefined();
  });
});

test.describe('Translation API', () => {
  test('正常 - 空文本批次翻译应该返回 200 与空译文列表', async ({ request }) => {
    const res = await request.post(`${BASE_URL}/api/translation`, {
      data: { texts: [], target_lang: 'zh' },
    });
    expect(res.status()).toBe(200);
    expect(await res.json()).toEqual([]);
  });

  test('异常 - 翻译引擎未就绪时应该返回 503 降级错误', async ({ request }) => {
    const res = await request.post(`${BASE_URL}/api/translation`, {
      data: { texts: ['こんにちは'], target_lang: 'zh' },
    });
    expect(res.status()).toBe(503);
    const body = await res.json();
    expect(body.error).toBeDefined();
  });

  test('异常 - 翻译请求缺字段时应该返回 400', async ({ request }) => {
    const res = await request.post(`${BASE_URL}/api/translation`, { data: {} });
    expect(res.status()).toBe(400);
    const body = await res.json();
    expect(body.error).toBeDefined();
  });
});

const REGION_POLYGON = [
  [10, 10],
  [120, 10],
  [120, 40],
  [10, 40],
];

/** 识别接口桩响应：组织好的单元列表与整页语言标记；单元可给单个 `polygon` 或一组 `polygons`。 */
function recognitionBody(
  units: Array<{
    polygon?: number[][];
    polygons?: number[][][];
    text: string;
    direction?: 'vertical' | 'horizontal';
  }>,
): string {
  return JSON.stringify({
    units: units.map((unit) => ({
      polygons: unit.polygons ?? [unit.polygon ?? []],
      direction: unit.direction ?? 'horizontal',
      text: unit.text,
    })),
    language: 'ja',
  });
}

/** 识别桩：固定单元（单形状）与调用计数。 */
async function stubRecognition(page: Page, text: string): Promise<{ count: () => number }> {
  let calls = 0;
  await page.route('**/api/recognition', (route) => {
    calls += 1;
    return route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: recognitionBody([{ polygon: REGION_POLYGON, text }]),
    });
  });
  return { count: () => calls };
}

/** 翻译桩：按提交原文逐项加前缀返回。 */
async function stubTranslationByPrefix(page: Page, prefix: string): Promise<void> {
  await page.route('**/api/translation', (route) => {
    const body = route.request().postDataJSON() as { texts: string[] };
    return route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify(body.texts.map((text) => `${prefix}${text}`)),
    });
  });
}

test.describe('译文图层', () => {
  test('正常 - 开关打开应该呈现译文图层，关闭后隐藏、再打开复用已有结果', async ({ page, request }) => {
    const recognition = await stubRecognition(page, '原文A');
    await page.route('**/api/translation', (route) =>
      route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(['译文A']) }),
    );

    const vol = await resolveSharedVolume(request, 'test_comic_1');
    await openVolumeInReader(page, vol.row.id, vol.row.display_title);

    const toggle = page.locator('[data-testid="translate-toggle"]');
    const layer = page.locator('[data-testid="translation-layer"]');

    // 开关初始关闭：没有译文图层
    await expect(toggle).toHaveAttribute('aria-pressed', 'false');
    await expect(layer).toHaveCount(0);

    // 打开：译文图层出现、落在就绪阶段并覆盖译文
    await toggle.click();
    await expect(toggle).toHaveAttribute('aria-pressed', 'true');
    await expect(layer).toHaveCount(1);
    await expect(layer).toHaveAttribute('data-phase', 'READY', { timeout: 5000 });
    const box = layer.locator('[data-testid="translation-box"]');
    await expect(box).toHaveCount(1);
    await expect(box).toHaveText('译文A');
    expect(recognition.count()).toBe(1);

    // 图层呈现为图片的图层：挂在像素坐标宿主内，宿主宽高 = 原图自然尺寸、按显示尺寸整体缩放
    const host = page.locator('[data-testid="smart-image-layer-host"]');
    await expect(host).toHaveCount(1);
    await expect(page.locator('[data-testid="smart-image-layer-host"] [data-testid="translation-layer"]')).toHaveCount(1);
    const geometry = await host.evaluate((element) => {
      const root = element.closest('[data-testid="smart-image"]') as HTMLElement | null;
      const image = root?.querySelector('img') as HTMLImageElement | null;
      const hostRect = element.getBoundingClientRect();
      const rootRect = root?.getBoundingClientRect() ?? null;
      return {
        natural: { width: image?.naturalWidth ?? 0, height: image?.naturalHeight ?? 0 },
        hostStyle: {
          width: Number.parseFloat((element as HTMLElement).style.width),
          height: Number.parseFloat((element as HTMLElement).style.height),
        },
        hostRect: { x: hostRect.x, y: hostRect.y, width: hostRect.width, height: hostRect.height },
        rootRect: rootRect === null ? null : { x: rootRect.x, y: rootRect.y, width: rootRect.width, height: rootRect.height },
      };
    });
    expect(geometry.natural.width).toBeGreaterThan(0);
    expect(geometry.hostStyle).toEqual(geometry.natural);
    expect(geometry.rootRect).not.toBeNull();
    expect(Math.abs(geometry.hostRect.x - geometry.rootRect!.x)).toBeLessThanOrEqual(1);
    expect(Math.abs(geometry.hostRect.y - geometry.rootRect!.y)).toBeLessThanOrEqual(1);
    expect(Math.abs(geometry.hostRect.width - geometry.rootRect!.width)).toBeLessThanOrEqual(1);
    expect(Math.abs(geometry.hostRect.height - geometry.rootRect!.height)).toBeLessThanOrEqual(1);

    // 关闭：图层隐藏、开关状态复位、原图照常
    await toggle.click();
    await expect(toggle).toHaveAttribute('aria-pressed', 'false');
    await expect(layer).toHaveCount(0);
    await expect(page.locator('[data-testid="smart-image"]')).toBeVisible();

    // 再打开：结果复用，不重新识别
    await toggle.click();
    await expect(toggle).toHaveAttribute('aria-pressed', 'true');
    await expect(layer).toHaveCount(1);
    await expect(layer).toHaveAttribute('data-phase', 'READY');
    await expect(layer.locator('[data-testid="translation-box"]')).toHaveText('译文A');
    expect(recognition.count()).toBe(1);
  });

  test('正常 - T 键与状态栏按钮应该联动同一开关', async ({ page, request }) => {
    await stubRecognition(page, '原文A');
    await page.route('**/api/translation', (route) =>
      route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(['译文A']) }),
    );

    const vol = await resolveSharedVolume(request, 'test_comic_1');
    await openVolumeInReader(page, vol.row.id, vol.row.display_title);

    const toggle = page.locator('[data-testid="translate-toggle"]');
    const layer = page.locator('[data-testid="translation-layer"]');
    await expect(toggle).toHaveAttribute('aria-pressed', 'false');

    // T 键打开：按钮同步为按下（同一开关）
    await page.keyboard.press('T');
    await expect(toggle).toHaveAttribute('aria-pressed', 'true');
    await expect(toggle).toHaveAttribute('data-active', 'true');
    await expect(layer).toHaveCount(1);
    await expect(layer).toHaveAttribute('data-phase', 'READY', { timeout: 5000 });

    // 按钮关闭：状态同步为未按下、图层随之隐藏
    await toggle.click();
    await expect(toggle).toHaveAttribute('aria-pressed', 'false');
    await expect(toggle).toHaveAttribute('data-active', 'false');
    await expect(layer).toHaveCount(0);

    // 按钮打开
    await toggle.click();
    await expect(toggle).toHaveAttribute('aria-pressed', 'true');
    await expect(toggle).toHaveAttribute('data-active', 'true');
    await expect(layer).toHaveCount(1);
    await expect(layer).toHaveAttribute('data-phase', 'READY');

    // T 键关闭
    await page.keyboard.press('T');
    await expect(toggle).toHaveAttribute('aria-pressed', 'false');
    await expect(toggle).toHaveAttribute('data-active', 'false');
    await expect(layer).toHaveCount(0);
  });

  test('正常 - 识别完成而译文未到时图层应该呈现已识别阶段且不绘制译文', async ({ page, request }) => {
    // 翻译响应由用例放行：先挂起以观察「已识别待翻译」（RECOGNIZED），再放行收束用例
    let releaseTranslation: (() => void) | null = null;
    const gate = new Promise<void>((resolve) => {
      releaseTranslation = resolve;
    });
    await page.route('**/api/recognition', (route) =>
      route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: recognitionBody([{ polygon: REGION_POLYGON, text: '原文A' }]),
      }),
    );
    await page.route('**/api/translation', async (route) => {
      await gate;
      await route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify(['译文A']),
      });
    });

    const vol = await resolveSharedVolume(request, 'test_comic_1');
    await openVolumeInReader(page, vol.row.id, vol.row.display_title);
    await page.locator('[data-testid="translate-toggle"]').click();

    const layer = page.locator('[data-testid="translation-layer"]');
    const message = page.locator('[data-testid="reader-message"]');

    // 已识别待翻译：阶段 RECOGNIZED、没有译文可绘制；该图消息仍为进行中
    await expect(layer).toHaveAttribute('data-phase', 'RECOGNIZED', { timeout: 5000 });
    await expect(layer.locator('[data-testid="translation-box"]')).toHaveCount(0);
    await expect(message).toHaveCount(1);
    await expect(message.locator('[data-testid="reader-message-text"]')).toHaveText('自动翻译');
    await expect(message).toHaveAttribute('data-status', 'pending');

    // 放行翻译：阶段转就绪、译文出现，该图消息转完成
    releaseTranslation?.();
    await expect(layer).toHaveAttribute('data-phase', 'READY', { timeout: 5000 });
    await expect(layer.locator('[data-testid="translation-box"]')).toHaveText('译文A');
    await expect(message).toHaveAttribute('data-status', 'done', { timeout: 5000 });
  });

  test('正常 - 翻页后应该丢弃上一页译文并重建当前页译文图层', async ({ page, request }) => {
    let call = 0;
    await page.route('**/api/recognition', (route) => {
      call += 1;
      const text = call === 1 ? '第一页原文' : '第二页原文';
      return route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: recognitionBody([{ polygon: REGION_POLYGON, text }]),
      });
    });
    await stubTranslationByPrefix(page, '译:');

    const vol = await resolveSharedVolume(request, 'test_comic_1');
    await openVolumeInReader(page, vol.row.id, vol.row.display_title);
    await page.locator('[data-testid="translate-toggle"]').click();

    const layer = page.locator('[data-testid="translation-layer"]');
    await expect(layer).toHaveAttribute('data-phase', 'READY', { timeout: 5000 });
    await expect(layer.locator('[data-testid="translation-box"]')).toHaveText('译:第一页原文');

    // 翻页：上一页图层随图片一起丢弃，当前页重建自己的图层（单页模式仍只有一个图层）
    await page.keyboard.press('ArrowRight');
    await expect(layer.locator('[data-testid="translation-box"]')).toHaveText('译:第二页原文', {
      timeout: 5000,
    });
    await expect(layer).toHaveCount(1);
    await expect(layer).toHaveAttribute('data-phase', 'READY');
    await expect(
      page.locator('[data-testid="translation-layer"] [data-testid="translation-box"]', {
        hasText: '译:第一页原文',
      }),
    ).toHaveCount(0);
    expect(call).toBe(2);
    // 开关跨页保持：仍在打开状态
    await expect(page.locator('[data-testid="translate-toggle"]')).toHaveAttribute(
      'aria-pressed',
      'true',
    );
  });

  test('异常 - 识别失败时图层应该呈现失败阶段且原图照常', async ({ page, request }) => {
    await page.route('**/api/recognition', (route) =>
      route.fulfill({
        status: 503,
        contentType: 'application/json',
        body: JSON.stringify({ error: '识别引擎未就绪' }),
      }),
    );

    const vol = await resolveSharedVolume(request, 'test_comic_1');
    await openVolumeInReader(page, vol.row.id, vol.row.display_title);
    const toggle = page.locator('[data-testid="translate-toggle"]');
    await toggle.click();

    // 失败层：阶段 FAILED，没有译文可绘制
    const layer = page.locator('[data-testid="translation-layer"]');
    await expect(layer).toHaveAttribute('data-phase', 'FAILED', { timeout: 5000 });
    await expect(layer.locator('[data-testid="translation-box"]')).toHaveCount(0);

    // 原图照常显示
    const image = page.locator('[data-testid="smart-image"][data-kind="static"]');
    await expect(image).toBeVisible();
    await expect(image).toHaveAttribute('data-load-state', 'ready');

    // 该图一条失败消息：文案为「自动翻译」（每图持有一个消息对象，不含页号）
    const message = page.locator('[data-testid="reader-message"]');
    await expect(message).toHaveCount(1);
    await expect(message).toHaveAttribute('data-status', 'failed');
    await expect(message.locator('[data-testid="reader-message-text"]')).toHaveText('自动翻译');
    await expect(message.locator('[data-testid="reader-message-status"]')).toHaveText('失败');

    // 失败不影响开关本身
    await expect(toggle).toHaveAttribute('aria-pressed', 'true');
  });

  test('正常 - 双页模式应该对每张图分别识别并各自呈现译文图层', async ({ page, request }) => {
    let call = 0;
    await page.route('**/api/recognition', (route) => {
      call += 1;
      return route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: recognitionBody([{ polygon: REGION_POLYGON, text: `图${call}` }]),
      });
    });
    await stubTranslationByPrefix(page, '译:');

    const vol = await resolveSharedVolume(request, 'test_comic_1');
    await openVolumeInReader(page, vol.row.id, vol.row.display_title);
    // 切到双页显示模式（两张图各自识别）
    await page.locator('select').first().selectOption('double');
    // 等两张页图都加载完成（各自可映射）
    await expect
      .poll(() =>
        page
          .locator('[data-testid="reader-view"] img')
          .evaluateAll((els) => els.filter((e) => (e as HTMLImageElement).naturalWidth > 0).length),
      )
      .toBe(2);
    await page.locator('[data-testid="translate-toggle"]').click();

    // 消息按图一条：每图持有一个消息对象，两条文案相同
    const messages = page.locator('[data-testid="reader-message"]');
    await expect(messages).toHaveCount(2, { timeout: 5000 });
    await expect(messages.locator('[data-testid="reader-message-text"]')).toHaveText([
      '自动翻译',
      '自动翻译',
    ]);

    // 每张图一个译文图层、各自落在自己的像素宿主内，且都就绪
    const layers = page.locator('[data-testid="translation-layer"]');
    await expect(layers).toHaveCount(2, { timeout: 5000 });
    await expect(page.locator('[data-testid="smart-image-layer-host"]')).toHaveCount(2);
    await expect(page.locator('[data-testid="smart-image-layer-host"] [data-testid="translation-layer"]')).toHaveCount(2);
    await expect
      .poll(() => layers.evaluateAll((els) => els.map((el) => el.getAttribute('data-phase'))))
      .toEqual(['READY', 'READY']);

    const boxes = page.locator('[data-testid="translation-layer"] [data-testid="translation-box"]');
    await expect(boxes).toHaveCount(2, { timeout: 5000 });
    const texts = await boxes.allTextContents();
    expect(texts.slice().sort()).toEqual(['译:图1', '译:图2'].slice().sort());

    // 两张图的区域各自映射到自身显示位置（横向位置不同）
    const first = await boxes.nth(0).boundingBox();
    const second = await boxes.nth(1).boundingBox();
    expect(first).not.toBeNull();
    expect(second).not.toBeNull();
    expect(first!.x).not.toBe(second!.x);
  });

  test('正常 - 单元覆盖形状为多列时译文应该按形状依次填充且可见', async ({ page, request }) => {
    // 合成单元：一个单元带两列覆盖形状（无气泡文字块的形态）
    const columns = [
      [
        [10, 10],
        [70, 10],
        [70, 400],
        [10, 400],
      ],
      [
        [80, 10],
        [140, 10],
        [140, 400],
        [80, 400],
      ],
    ];
    await page.route('**/api/recognition', (route) =>
      route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: recognitionBody([
          {
            polygons: columns,
            direction: 'vertical',
            text: '一二三四五六七八九十一二三四五六七八九十一二三四',
          },
        ]),
      }),
    );
    await page.route('**/api/translation', (route) =>
      route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify(['甲乙丙丁戊己庚辛壬癸甲乙丙丁戊己庚辛壬癸甲乙丙丁']),
      }),
    );

    const vol = await resolveSharedVolume(request, 'test_comic_1');
    await openVolumeInReader(page, vol.row.id, vol.row.display_title);
    await page.locator('[data-testid="translate-toggle"]').click();

    const layer = page.locator('[data-testid="translation-layer"]');
    await expect(layer).toHaveAttribute('data-phase', 'READY', { timeout: 5000 });

    // 一个单元 = 一条译文框；文本按形状拆成两段（与覆盖形状一一对应）
    await expect(layer.locator('[data-testid="translation-box"]')).toHaveCount(1);
    const segments = layer.locator('[data-testid="translation-text"]');
    await expect(segments).toHaveCount(2, { timeout: 5000 });

    // 文字可见且按形状依次填充：拼接等于整段译文、第一段非空（顺序填充从第一个形状起）
    const texts = await segments.allTextContents();
    expect(texts.join('')).toBe('甲乙丙丁戊己庚辛壬癸甲乙丙丁戊己庚辛壬癸甲乙丙丁');
    expect(texts[0].length).toBeGreaterThan(0);

    // 每段的渲染尺寸 > 0，且文字矩形落在形状矩形之内（不被裁没、不溢出形状）
    const geometry = await segments.evaluateAll((elements) =>
      elements
        .filter((element) => (element.textContent || '').trim().length > 0)
        .map((element) => {
          const rect = element.getBoundingClientRect();
          const inner = element.firstElementChild as HTMLElement | null;
          const text = (inner ?? element).getBoundingClientRect();
          return {
            width: rect.width,
            height: rect.height,
            visible: rect.width > 0 && rect.height > 0,
            overflow: text.width > rect.width + 1.5 || text.height > rect.height + 1.5,
          };
        }),
    );
    expect(geometry.length).toBeGreaterThan(0);
    expect(geometry.every((item) => item.visible)).toBe(true);
    expect(geometry.every((item) => !item.overflow)).toBe(true);
  });

  /**
   * 正常 - 横向连页换屏前后译文覆盖层宿主应该与图片显示盒对齐
   * 场景：多页卷横向连页（scroll），打开译文图层后初始进入 → ArrowRight → ArrowRight →
   *       ArrowLeft 换屏，每次过渡稳定后采样每个像素宿主
   * 预期：宿主与所属图片显示盒视觉矩形重合（x / y / 宽 / 高 ±1px）；宿主缩放比例 =
   *       显示盒尺寸 / 自然尺寸（相对误差 ≤ 0.001），宽高 = 自然尺寸
   * 覆盖：docs/图片显示.md §3「坐标」（外部图层随图片整体缩放、比例由图片统一提供）；
   *       docs/自动翻译.md §3.1 不变量 I4（单元坐标以原图像素计、随图片缩放）
   */
  test('正常 - 横向连页换屏前后译文覆盖层宿主应该与图片显示盒对齐', async ({ page, request }) => {
    await stubRecognition(page, '原文A');
    await stubTranslationByPrefix(page, '译:');

    const PAGE_COUNT = 3;
    // 私有根造 3 页卷：初始进度确定为第 1 页、窗口下三页均挂载，且不触碰共享卷数据
    const root = await createPrivateRoot(request, 'priv-translate__scroll-align');
    try {
      root.addFolderVolume('scroll-align', { pages: PAGE_COUNT });
      await root.sync();
      const vol = await root.resolveVolume('scroll-align');
      await openVolumeInReader(page, vol.id, vol.display_title);

      const displaySelect = page.locator('select').first();
      await expect(displaySelect).toBeVisible({ timeout: 3000 });
      await displaySelect.selectOption('scroll');
      await expect(page.locator('[data-testid="smart-image"][data-load-state="ready"]')).toHaveCount(PAGE_COUNT, {
        timeout: 10000,
      });

      /** 等横向连页槽位的布局过渡结束（槽位 transform 归位） */
      async function waitScrollSettled() {
        await page.waitForTimeout(300);
        await expect
          .poll(
            () =>
              page
                .locator('[data-testid="scroll-center-cell"], [data-testid="scroll-side-cell"]')
                .evaluateAll((elements) =>
                  elements.length > 0 &&
                  elements.every((element) => {
                    const transform = getComputedStyle(element).transform;
                    return transform === 'none' || transform === 'matrix(1, 0, 0, 1, 0, 0)';
                  }),
                ),
            { timeout: 5000 },
          )
          .toBe(true);
      }

      /** 等译文图层像素宿主数量到达预期，且每个宿主内的译文图层都落在就绪阶段 */
      async function waitHostsReady(expectedHostCount: number) {
        await expect
          .poll(
            async () => {
              const hosts = page.locator('[data-testid="smart-image-layer-host"]');
              const hostCount = await hosts.count();
              if (hostCount !== expectedHostCount) return false;
              const phases = await page
                .locator('[data-testid="smart-image-layer-host"] [data-testid="translation-layer"]')
                .evaluateAll((elements) => elements.map((element) => element.getAttribute('data-phase')));
              return phases.length === hostCount && phases.every((phase) => phase === 'READY');
            },
            { timeout: 10000 },
          )
          .toBe(true);
      }

      /** 断言每个译文图层宿主与所属图片显示盒对齐，且缩放比例与自然尺寸口径一致 */
      async function expectHostsAligned() {
        const geometries = await page.locator('[data-testid="smart-image-layer-host"]').evaluateAll((elements) =>
          elements.map((element) => {
            const host = element as HTMLElement;
            const rootElement = host.closest('[data-testid="smart-image"]') as HTMLElement | null;
            const image = rootElement?.querySelector('img') as HTMLImageElement | null;
            const hostRect = host.getBoundingClientRect();
            const rootRect = rootElement?.getBoundingClientRect() ?? null;
            let scale: { x: number; y: number } | null = null;
            const inlineMatch = /^scale\(([^,]+),\s*([^)]+)\)$/.exec(host.style.transform);
            if (inlineMatch) {
              scale = { x: Number.parseFloat(inlineMatch[1]!), y: Number.parseFloat(inlineMatch[2]!) };
            } else {
              const matrixMatch = /^matrix\(([^)]+)\)$/.exec(getComputedStyle(host).transform);
              if (matrixMatch) {
                const parts = matrixMatch[1]!.split(',').map((part) => Number.parseFloat(part.trim()));
                scale = { x: parts[0]!, y: parts[3]! };
              }
            }
            return {
              natural: { width: image?.naturalWidth ?? 0, height: image?.naturalHeight ?? 0 },
              hostStyle: {
                width: Number.parseFloat(host.style.width),
                height: Number.parseFloat(host.style.height),
              },
              scale,
              hostRect: { x: hostRect.x, y: hostRect.y, width: hostRect.width, height: hostRect.height },
              rootRect:
                rootRect === null
                  ? null
                  : { x: rootRect.x, y: rootRect.y, width: rootRect.width, height: rootRect.height },
            };
          }),
        );
        expect(geometries.length).toBeGreaterThan(0);
        for (const geometry of geometries) {
          expect(geometry.natural.width).toBeGreaterThan(0);
          expect(geometry.natural.height).toBeGreaterThan(0);
          expect(geometry.hostStyle).toEqual(geometry.natural);
          expect(geometry.rootRect).not.toBeNull();
          expect(geometry.scale).not.toBeNull();
          const rootRect = geometry.rootRect!;
          expect(Math.abs(geometry.hostRect.x - rootRect.x)).toBeLessThanOrEqual(1);
          expect(Math.abs(geometry.hostRect.y - rootRect.y)).toBeLessThanOrEqual(1);
          expect(Math.abs(geometry.hostRect.width - rootRect.width)).toBeLessThanOrEqual(1);
          expect(Math.abs(geometry.hostRect.height - rootRect.height)).toBeLessThanOrEqual(1);
          const expectedScaleX = rootRect.width / geometry.natural.width;
          const expectedScaleY = rootRect.height / geometry.natural.height;
          expect(Math.abs(geometry.scale!.x - expectedScaleX) / expectedScaleX).toBeLessThanOrEqual(0.001);
          expect(Math.abs(geometry.scale!.y - expectedScaleY) / expectedScaleY).toBeLessThanOrEqual(0.001);
        }
      }

      // 初始进入横向连页（中心页 = 第 1 页）：只有中心页同步了译文图层
      await waitScrollSettled();
      await page.locator('[data-testid="translate-toggle"]').click();
      await waitHostsReady(1);
      await waitScrollSettled();
      await expectHostsAligned();

      // ArrowRight：原中心页变侧槽、原侧槽变中心页（第 1 页 → 第 2 页）
      await page.keyboard.press('ArrowRight');
      await expect(page.locator('[data-testid="pager-label"]')).toHaveText(`2 / ${PAGE_COUNT}`, { timeout: 5000 });
      await waitHostsReady(2);
      await waitScrollSettled();
      await expectHostsAligned();

      // 再次 ArrowRight：第 2 页 → 第 3 页
      await page.keyboard.press('ArrowRight');
      await expect(page.locator('[data-testid="pager-label"]')).toHaveText(`3 / ${PAGE_COUNT}`, { timeout: 5000 });
      await waitHostsReady(3);
      await waitScrollSettled();
      await expectHostsAligned();

      // ArrowLeft 反向换屏：第 3 页 → 第 2 页
      await page.keyboard.press('ArrowLeft');
      await expect(page.locator('[data-testid="pager-label"]')).toHaveText(`2 / ${PAGE_COUNT}`, { timeout: 5000 });
      await waitHostsReady(3);
      await waitScrollSettled();
      await expectHostsAligned();
    } finally {
      await cleanupPrivateRoot(request, root);
    }
  });
});

/** 解析 JPEG 尺寸（扫 SOF 段）；非 JPEG 或未找到 SOF 即抛错。 */
function jpegDimensions(bytes: Buffer): { width: number; height: number } {
  if (bytes[0] !== 0xff || bytes[1] !== 0xd8) throw new Error('不是 JPEG 字节');
  let i = 2;
  while (i + 9 < bytes.length) {
    if (bytes[i] !== 0xff) {
      i += 1;
      continue;
    }
    const marker = bytes[i + 1] as number;
    // SOF0..SOF15（排除 DHT 0xC4 / DAC 0xCC）：段内含精度(1) + 高(2) + 宽(2)
    if (marker >= 0xc0 && marker <= 0xcf && marker !== 0xc4 && marker !== 0xcc) {
      return { height: bytes.readUInt16BE(i + 5), width: bytes.readUInt16BE(i + 7) };
    }
    i += 2 + bytes.readUInt16BE(i + 2);
  }
  throw new Error('JPEG 未找到 SOF 段');
}

test.describe('页图压缩', () => {
  test.afterAll(async ({ request }) => {
    await cleanupAllPrivateRoots(request);
  });

  test('正常 - 提交识别前页图应该被压缩为同尺寸 JPEG', async ({ page, request }) => {
    const width = 600;
    const height = 400;
    const original = buildNoisePng(width, height);
    const root = await createPrivateRoot(request, 'priv-translate__compress');
    root.addZipVolume('compress-large', {
      entries: [{ name: 'priv-translate__compress__large.png', data: original }],
    });
    await root.sync();
    const vol = await root.resolveVolume('compress-large');

    let submitted: Buffer | null = null;
    await page.route('**/api/recognition', (route) => {
      submitted = route.request().postDataBuffer();
      return route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: recognitionBody([{ polygon: REGION_POLYGON, text: '原文A' }]),
      });
    });
    await page.route('**/api/translation', (route) =>
      route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(['译文A']) }),
    );

    await openVolumeInReader(page, vol.id, vol.display_title);
    await page.locator('[data-testid="translate-toggle"]').click();
    const layer = page.locator('[data-testid="translation-layer"]');
    await expect(layer).toHaveAttribute('data-phase', 'READY', { timeout: 5000 });
    await expect(layer.locator('[data-testid="translation-box"]')).toHaveText('译文A');

    expect(submitted).not.toBeNull();
    const body = submitted!;
    // 压缩为 JPEG 且分辨率与原图一致（保持分辨率以对齐区域坐标）
    expect(jpegDimensions(body)).toEqual({ width, height });
    // 压缩确有收益：体积下降
    expect(body.length).toBeLessThan(original.length);

    await cleanupPrivateRoot(request, root);
  });

  test('异常 - 压缩无收益时应该回退原字节提交', async ({ page, request }) => {
    const vol = await resolveSharedVolume(request, 'test_comic_1');
    const pageRes = await request.get(`${BASE_URL}/api/volumes/${vol.row.id}/pages/0`);
    const original = await pageRes.body();

    let submitted: Buffer | null = null;
    await page.route('**/api/recognition', (route) => {
      submitted = route.request().postDataBuffer();
      return route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: recognitionBody([{ polygon: REGION_POLYGON, text: '原文A' }]),
      });
    });
    await page.route('**/api/translation', (route) =>
      route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(['译文A']) }),
    );

    await openVolumeInReader(page, vol.row.id, vol.row.display_title);
    await page.locator('[data-testid="translate-toggle"]').click();
    const layer = page.locator('[data-testid="translation-layer"]');
    await expect(layer).toHaveAttribute('data-phase', 'READY', { timeout: 5000 });
    await expect(layer.locator('[data-testid="translation-box"]')).toHaveText('译文A');

    expect(submitted).not.toBeNull();
    // 小图重编码无收益 → 回退原页图字节，逐字节相同
    expect(submitted!.equals(original)).toBe(true);
  });
});
