/**
 * Copyright 2026 Arayuz
 * SPDX-License-Identifier: AGPL-3.0-only
 */

/**
 * e2e 共享测试数据特征表（单一事实源）。
 *
 * 能力：
 * - 6 个共享组（base / abnormal / animated / sizes / tags / scale）的组根路径、物化状态与批次归属
 * - 每卷特征：标题、类型、相对组根路径、页数与每页尺寸、动图元数据、失败行为、mtime、
 *   共享基线链位、只读标记、前置动作、懒索引时机
 * - mtime 带常量表（含私有头带 / 尾带）与共享基线顺序
 *
 * 契约：
 * - `SOURCE_GROUP_ROOTS` 为仓库内只读素材目录；`GROUP_ROOTS` 为运行时物化根
 *   （`RUNTIME_BASE/groups/<id>`，位于 ws/容器隔离数据区），已物化组根经取数助手
 *   `ensureSharedRoots` 注册为库根
 * - `mtime` 为卷 mtime 的固定 epoch 秒值；同一带内不同卷用不同秒值错开，降序即本表声明顺序
 * - `chain` 按共享基线顺序给出前驱 / 后继；该顺序是「仅共享组入库」时的 mtime 降序
 * - 未物化卷（`materialized === false`）当前不在磁盘上，其链位按全部组物化后的目标顺序声明
 * - 物化字节与落盘规则见 `materialize.ts`；字节构造器见 `builders.ts`
 *
 * 边界：
 * - 共享组只读：用例不得修改、移动或删除共享组内容；需要改数据的用例自造独立库根并在用例内清理
 * - 私有卷只用私有头带（`MTIME_BANDS.privateHead`，最新）或私有尾带（`MTIME_BANDS.privateTail`，
 *   最旧），不插入共享带内部；引入私有卷后必须对自身边界做前置断言，不得依赖共享链位
 */
import { resolve } from 'path';
import { RUNTIME_BASE } from '../core/paths';

export type GroupId = 'base' | 'abnormal' | 'animated' | 'sizes' | 'tags' | 'scale';

export type VolumeKind = 'zip' | 'folder';

/**
 * mtime 带常量表：每组一个固定带（epoch 秒）。
 * 降序（新 → 旧）：私有头带 > base > abnormal > animated > sizes > tags > scale > 私有尾带。
 */
export const MTIME_BANDS = {
  /** 私有头带（最新）：私有卷需排在全部共享卷之前时使用 */
  privateHead: 1577836800, // 2020-01-01 UTC
  /** 基础组：共享组中最新 */
  base: 978307200, // 2001-01-01 UTC
  /** 异常组：沿用 zzz_broken_* 原值（2000-01-01 00:00 UTC+8） */
  abnormal: 946656000,
  /** 动图组：沿用 zzz_anim_test 原值 */
  animated: 915148800, // 1999-01-01 UTC
  /** 尺寸组 */
  sizes: 788918400, // 1995-01-01 UTC
  /** 标签组 */
  tags: 757382400, // 1994-01-01 UTC
  /** 规模组：沿用 unique-volumes 助手原值 */
  scale: 631152000, // 1990-01-01 UTC
  /** 私有尾带（最旧）：私有卷需排在全部共享卷之后时使用 */
  privateTail: 315532800, // 1980-01-01 UTC
} as const;

export interface PageSpec {
  /** 页条目名（zip 内条目名 / folder 直属文件名） */
  readonly name: string;
  /** 图片像素宽；内容非图片（解码必失败）时为 null */
  readonly width: number | null;
  readonly height: number | null;
}

export interface AnimatedSpec {
  readonly format: 'gif' | 'webp';
  /** 帧数 */
  readonly frames: number;
  /** 每帧时长（毫秒） */
  readonly frameDelayMs: number;
}

export interface FailureSpec {
  /** 失败层：open = 归档打开失败；decode = 打开成功但页解码失败 */
  readonly layer: 'open' | 'decode';
  /** 触发入口：首次触碰该卷内容（打开 / 读页 / 缩略图）时落位 */
  readonly entry: string;
  /** 落位的失败位 */
  readonly mark: 'Open' | 'Thumb';
  /** 可观察结果 */
  readonly observable: string;
}

export interface VolumeSpec {
  readonly title: string;
  readonly group: GroupId;
  readonly kind: VolumeKind;
  /** 相对组根的路径（zip 为文件名，folder 为目录名，可含路径段） */
  readonly relPath: string;
  /** 磁盘来源：committed = 提交入库的文件；generated = 运行时按构造器生成 */
  readonly source: 'committed' | 'generated';
  /** 页数；打开失败不可知时为 null */
  readonly pageCount: number | null;
  /** 页序即数组序 */
  readonly pages: readonly PageSpec[];
  readonly animated?: readonly AnimatedSpec[];
  readonly failure?: FailureSpec;
  /** 固定 mtime（epoch 秒） */
  readonly mtime: number;
  readonly readOnly: true;
  /** 物化状态：false = 当前不在磁盘上 */
  readonly materialized: boolean;
  /** 物化归属：已物化为批次标识；未物化为待迁入批次标识 */
  readonly materializedIn: string | null;
  /** 用例前置动作（如失败标记需自触发）；无则 undefined */
  readonly preAction?: string;
  /** 懒索引时机：scan-probe = 扫描探测即就绪；first-open = 首次打开惰性补齐；never = 打开失败永不就绪 */
  readonly lazyIndex: 'scan-probe' | 'first-open' | 'never';
  /** 共享基线链位（前驱 / 后继），null = 基线首卷 / 末卷 */
  readonly chain: { readonly prev: string | null; readonly next: string | null };
}

export interface GroupSpec {
  readonly id: GroupId;
  readonly root: string;
  readonly materialized: boolean;
  readonly materializedIn: string | null;
}

/** fixtures 基底目录（本文件所在目录的上一级，即 `fixtures/` 根） */
export const FIXTURES_BASE = resolve(__dirname, '..');

/** 提交卷源目录（仓库内只读素材；物化时拷入运行时，用例不得写入项目代码树） */
export const SOURCE_GROUP_ROOTS: Record<GroupId, string> = {
  base: resolve(FIXTURES_BASE, 'groups', 'base'),
  abnormal: resolve(FIXTURES_BASE, 'groups', 'abnormal'),
  animated: resolve(FIXTURES_BASE, 'groups', 'animated'),
  sizes: resolve(FIXTURES_BASE, 'groups', 'sizes'),
  tags: resolve(FIXTURES_BASE, 'groups', 'tags'),
  scale: resolve(FIXTURES_BASE, 'groups', 'scale'),
};

/** 各组运行时物化根（库根 / 扫描对象；位于 ws/容器隔离数据区，不进项目代码树） */
export const GROUP_ROOTS: Record<GroupId, string> = {
  base: resolve(RUNTIME_BASE, 'groups', 'base'),
  abnormal: resolve(RUNTIME_BASE, 'groups', 'abnormal'),
  animated: resolve(RUNTIME_BASE, 'groups', 'animated'),
  sizes: resolve(RUNTIME_BASE, 'groups', 'sizes'),
  tags: resolve(RUNTIME_BASE, 'groups', 'tags'),
  scale: resolve(RUNTIME_BASE, 'groups', 'scale'),
};

/**
 * 主 fixtures 根（基础组根）。
 *
 * `JIANCE_FIXTURES_PATH` 由 `global-setup.ts` 写入（指向基础组根），未设时回退基础组根常量；
 * 两个来源取值一致，均不含不存在目录的死路径。
 */
export const FIXTURES = process.env.JIANCE_FIXTURES_PATH || GROUP_ROOTS.base;

export const GROUPS: readonly GroupSpec[] = [
  { id: 'base', root: GROUP_ROOTS.base, materialized: true, materializedIn: '0A' },
  { id: 'abnormal', root: GROUP_ROOTS.abnormal, materialized: true, materializedIn: '0A' },
  { id: 'animated', root: GROUP_ROOTS.animated, materialized: true, materializedIn: '0A' },
  { id: 'sizes', root: GROUP_ROOTS.sizes, materialized: false, materializedIn: 'reader 迁移批' },
  { id: 'tags', root: GROUP_ROOTS.tags, materialized: false, materializedIn: '标签相关迁移批' },
  { id: 'scale', root: GROUP_ROOTS.scale, materialized: false, materializedIn: '规模相关迁移批' },
];

/** 已物化组根（待注册为库根的路径清单） */
export function materializedGroupRoots(): readonly string[] {
  return GROUPS.filter((g) => g.materialized).map((g) => g.root);
}

/** 内部定义：未附链位的卷特征 */
type VolumeDef = Omit<VolumeSpec, 'chain'>;

const PAGE_100x150 = (name: string): PageSpec => ({ name, width: 100, height: 150 });
const PAGE_80x120 = (name: string): PageSpec => ({ name, width: 80, height: 120 });

/** 规模组卷数 */
const SCALE_COUNT = 16;

const VOLUME_DEFS: readonly VolumeDef[] = [
  // ---- 基础组：最新带；组内降序 sample-folder > test_comic_1 > test_comic_2 > sample-one-page ----
  {
    title: 'sample-folder',
    group: 'base',
    kind: 'folder',
    relPath: 'sample-folder',
    source: 'committed',
    pageCount: 3,
    pages: [PAGE_100x150('page_001.png'), PAGE_100x150('page_002.png'), PAGE_100x150('page_003.png')],
    mtime: MTIME_BANDS.base + 3,
    readOnly: true,
    materialized: true,
    materializedIn: '0A',
    lazyIndex: 'scan-probe',
  },
  {
    title: 'test_comic_1',
    group: 'base',
    kind: 'zip',
    relPath: 'test_comic_1.zip',
    source: 'committed',
    pageCount: 3,
    pages: [PAGE_100x150('page_001.png'), PAGE_100x150('page_002.png'), PAGE_100x150('page_003.png')],
    mtime: MTIME_BANDS.base + 2,
    readOnly: true,
    materialized: true,
    materializedIn: '0A',
    lazyIndex: 'scan-probe',
  },
  {
    title: 'test_comic_2',
    group: 'base',
    kind: 'zip',
    relPath: 'test_comic_2.zip',
    source: 'committed',
    pageCount: 4,
    pages: [
      PAGE_80x120('image_001.png'),
      PAGE_80x120('image_002.png'),
      PAGE_80x120('image_003.png'),
      PAGE_80x120('image_004.png'),
    ],
    mtime: MTIME_BANDS.base + 1,
    readOnly: true,
    materialized: true,
    materializedIn: '0A',
    lazyIndex: 'scan-probe',
  },
  {
    title: 'sample-one-page',
    group: 'base',
    kind: 'zip',
    relPath: 'sample-one-page.zip',
    source: 'generated',
    pageCount: 1,
    pages: [{ name: 'single_001.png', width: 120, height: 180 }],
    mtime: MTIME_BANDS.base,
    readOnly: true,
    materialized: true,
    materializedIn: '0A',
    lazyIndex: 'scan-probe',
  },

  // ---- 异常组：降序 zzz_broken_image > zzz_broken_zip > empty ----
  {
    title: 'zzz_broken_image',
    group: 'abnormal',
    kind: 'zip',
    relPath: 'zzz_broken_image.zip',
    source: 'generated',
    pageCount: 1,
    pages: [{ name: '1.jpg', width: null, height: null }],
    failure: {
      layer: 'decode',
      entry: 'GET /api/volumes/:id/thumbnails/0（页解码同层）',
      mark: 'Thumb',
      observable: '首次请求 500 → 列表 failed=true；此后入口拦截返回 500「已标记为不可用」',
    },
    mtime: MTIME_BANDS.abnormal + 2,
    readOnly: true,
    materialized: true,
    materializedIn: '0A',
    preAction: '失败落位需用例自触发（请求缩略图或读页），扫描与邻居查询不触碰内容',
    lazyIndex: 'scan-probe',
  },
  {
    title: 'zzz_broken_zip',
    group: 'abnormal',
    kind: 'zip',
    relPath: 'zzz_broken_zip.zip',
    source: 'generated',
    pageCount: null,
    pages: [],
    failure: {
      layer: 'open',
      entry: 'GET /api/volumes/:id/pages/0（或 /thumbnails/0、ensure_indexed 入口）',
      mark: 'Open',
      observable: '首次请求 500 → 列表 failed=true；此后入口拦截返回 500「已标记为不可用」',
    },
    mtime: MTIME_BANDS.abnormal + 1,
    readOnly: true,
    materialized: true,
    materializedIn: '0A',
    preAction: '失败落位需用例自触发（请求读页或缩略图）；扫描不标记、不阻塞',
    lazyIndex: 'never',
  },
  {
    title: 'empty',
    group: 'abnormal',
    kind: 'zip',
    relPath: 'empty.zip',
    source: 'generated',
    pageCount: 0,
    pages: [],
    mtime: MTIME_BANDS.abnormal,
    readOnly: true,
    materialized: false,
    materializedIn: 'volume-io 迁移批',
    lazyIndex: 'scan-probe',
  },

  // ---- 动图组：降序 zzz_anim_test > zzz_anim_multi > zzz_anim_restart > zzz_anim_big ----
  {
    title: 'zzz_anim_test',
    group: 'animated',
    kind: 'zip',
    relPath: 'zzz_anim_test.zip',
    source: 'generated',
    pageCount: 3,
    pages: [
      { name: 'anim.gif', width: 2, height: 2 },
      { name: 'anim.webp', width: 1, height: 1 },
      { name: 'static.gif', width: 2, height: 2 },
    ],
    animated: [
      { format: 'gif', frames: 2, frameDelayMs: 100 },
      { format: 'webp', frames: 2, frameDelayMs: 100 },
    ],
    mtime: MTIME_BANDS.animated,
    readOnly: true,
    materialized: true,
    materializedIn: '0A',
    lazyIndex: 'scan-probe',
  },
  {
    title: 'zzz_anim_multi',
    group: 'animated',
    kind: 'zip',
    relPath: 'zzz_anim_multi.zip',
    source: 'generated',
    pageCount: 6,
    pages: [
      { name: '1.gif', width: 2, height: 2 },
      { name: '2.gif', width: 2, height: 2 },
      { name: '3.gif', width: 2, height: 2 },
      { name: '4.gif', width: 2, height: 2 },
      { name: '5.gif', width: 2, height: 2 },
      { name: '6.gif', width: 2, height: 2 },
    ],
    animated: [{ format: 'gif', frames: 2, frameDelayMs: 500 }],
    mtime: 883612800, // 1998-01-01 UTC
    readOnly: true,
    materialized: true,
    materializedIn: 'zz-animated 迁移批',
    lazyIndex: 'scan-probe',
  },
  {
    title: 'zzz_anim_restart',
    group: 'animated',
    kind: 'zip',
    relPath: 'zzz_anim_restart.zip',
    source: 'generated',
    pageCount: 12,
    pages: [
      { name: '1.gif', width: 2, height: 2 },
      { name: '2.gif', width: 2, height: 2 },
      { name: '3.gif', width: 2, height: 2 },
      { name: '4.gif', width: 2, height: 2 },
      { name: '5.gif', width: 2, height: 2 },
      { name: '6.gif', width: 2, height: 2 },
      { name: '7.gif', width: 2, height: 2 },
      { name: '8.gif', width: 2, height: 2 },
      { name: '9.gif', width: 2, height: 2 },
      { name: '10.gif', width: 2, height: 2 },
      { name: '11.gif', width: 2, height: 2 },
      { name: '12.gif', width: 2, height: 2 },
    ],
    animated: [{ format: 'gif', frames: 2, frameDelayMs: 500 }],
    mtime: 852076800, // 1997-01-01 UTC
    readOnly: true,
    materialized: true,
    materializedIn: 'zz-animated 迁移批',
    lazyIndex: 'scan-probe',
  },
  {
    title: 'zzz_anim_big',
    group: 'animated',
    kind: 'zip',
    relPath: 'zzz_anim_big.zip',
    source: 'generated',
    pageCount: 1,
    pages: [{ name: 'anim.gif', width: 2000, height: 2000 }],
    animated: [{ format: 'gif', frames: 2, frameDelayMs: 100 }],
    mtime: 820454400, // 1996-01-01 UTC
    readOnly: true,
    materialized: true,
    materializedIn: 'zz-animated 迁移批',
    lazyIndex: 'scan-probe',
  },

  // ---- 尺寸组 ----
  {
    title: 'zzz_area_fit',
    group: 'sizes',
    kind: 'zip',
    relPath: 'zzz_area_fit.zip',
    source: 'generated',
    pageCount: 6,
    pages: [
      { name: '1.png', width: 600, height: 200 },
      { name: '2.png', width: 600, height: 200 },
      { name: '3.png', width: 50, height: 200 },
      { name: '4.png', width: 50, height: 200 },
      { name: '5.png', width: 50, height: 200 },
      { name: '6.png', width: 50, height: 200 },
    ],
    mtime: MTIME_BANDS.sizes,
    readOnly: true,
    materialized: false,
    materializedIn: 'reader 迁移批',
    lazyIndex: 'scan-probe',
  },

  // ---- 标签组：路径段 系列A / 系列B 下各一个唯一命名 folder 卷 ----
  {
    title: 'series_a_volume_01',
    group: 'tags',
    kind: 'folder',
    relPath: '系列A/series_a_volume_01',
    source: 'generated',
    pageCount: 1,
    pages: [PAGE_100x150('series_a_volume_01.png')],
    mtime: MTIME_BANDS.tags + 1,
    readOnly: true,
    materialized: false,
    materializedIn: '标签相关迁移批',
    lazyIndex: 'scan-probe',
  },
  {
    title: 'series_b_volume_01',
    group: 'tags',
    kind: 'folder',
    relPath: '系列B/series_b_volume_01',
    source: 'generated',
    pageCount: 1,
    pages: [PAGE_100x150('series_b_volume_01.png')],
    mtime: MTIME_BANDS.tags,
    readOnly: true,
    materialized: false,
    materializedIn: '标签相关迁移批',
    lazyIndex: 'scan-probe',
  },

  // ---- 规模组：16 个唯一命名的单页 folder 卷；mtime 从 scale_01 起逐秒递减 ----
  ...Array.from({ length: SCALE_COUNT }, (_, i): VolumeDef => {
    const nn = String(i + 1).padStart(2, '0');
    return {
      title: `scale_${nn}`,
      group: 'scale',
      kind: 'folder',
      relPath: `scale_${nn}`,
      source: 'generated',
      pageCount: 1,
      pages: [PAGE_100x150(`scale_${nn}.png`)],
      mtime: MTIME_BANDS.scale + (SCALE_COUNT - (i + 1)),
      readOnly: true,
      materialized: false,
      materializedIn: '规模相关迁移批',
      lazyIndex: 'scan-probe',
    };
  }),
];

/** 共享基线顺序（mtime 降序；全部 6 组物化后的目标顺序，私有卷不参与） */
export const SHARED_ORDER: readonly string[] = [
  // base
  'sample-folder',
  'test_comic_1',
  'test_comic_2',
  'sample-one-page',
  // abnormal
  'zzz_broken_image',
  'zzz_broken_zip',
  'empty',
  // animated
  'zzz_anim_test',
  'zzz_anim_multi',
  'zzz_anim_restart',
  'zzz_anim_big',
  // sizes
  'zzz_area_fit',
  // tags
  'series_a_volume_01',
  'series_b_volume_01',
  // scale
  ...Array.from({ length: SCALE_COUNT }, (_, i) => `scale_${String(i + 1).padStart(2, '0')}`),
];

// 特征表自校验：顺序表与卷表必须一一对应（错漏即启动期抛错，不静默错位）
{
  const orderIndex = new Map(SHARED_ORDER.map((title, i) => [title, i]));
  if (orderIndex.size !== SHARED_ORDER.length) {
    throw new Error('共享基线顺序存在重复标题');
  }
  for (const def of VOLUME_DEFS) {
    if (!orderIndex.has(def.title)) {
      throw new Error(`特征表卷 ${def.title} 未在共享基线顺序中声明`);
    }
  }
  if (VOLUME_DEFS.length !== SHARED_ORDER.length) {
    throw new Error(`特征表卷数（${VOLUME_DEFS.length}）与共享基线顺序长度（${SHARED_ORDER.length}）不一致`);
  }
}

/** 全部共享卷特征（附共享基线链位） */
export const VOLUMES: readonly VolumeSpec[] = VOLUME_DEFS.map((def) => {
  const i = SHARED_ORDER.indexOf(def.title);
  return {
    ...def,
    chain: {
      prev: i > 0 ? SHARED_ORDER[i - 1]! : null,
      next: i < SHARED_ORDER.length - 1 ? SHARED_ORDER[i + 1]! : null,
    },
  };
});

/** 按标题取卷特征 */
export function volumeByTitle(title: string): VolumeSpec | undefined {
  return VOLUMES.find((v) => v.title === title);
}

/** 已物化卷（当前在磁盘上） */
export function materializedVolumes(): readonly VolumeSpec[] {
  return VOLUMES.filter((v) => v.materialized);
}

/** 已物化卷的绝对路径（zip 为文件路径，folder 为目录路径） */
export function volumeDiskPath(spec: VolumeSpec): string {
  return resolve(GROUP_ROOTS[spec.group], spec.relPath);
}
