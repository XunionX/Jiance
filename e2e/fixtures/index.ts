/**
 * Copyright 2026 Arayuz
 * SPDX-License-Identifier: AGPL-3.0-only
 */

/**
 * e2e 助手统一入口（spec 契约面）。
 *
 * 能力：
 * - 测试基座：`test` / `expect`（含每用例数据完整性校验与失败诊断的自动夹具、worker 级性能基线夹具）
 * - 环境常量：`BASE_URL` / `FIXTURES` / `DATA_DIR`
 * - 共享组自愈：`ensureSharedRoots`、`assertNoStrayRoots`
 * - 取数与断言：共享卷解析 / 链位自证 / 私有根构造 / 阅读器导航与卷列表取数 / 特征表读取
 * - 性能基线：`perfBaseline` 夹具（渲染 / CPU 系数与原始统计）
 * - 媒体与动图：canvas 像素采样 / 进度条形态断言 / 帧节拍统计 / 按基线缩放的时间上限与等待 /
 *   图片加载等待 / 动图卷定位
 * - 动图调试层：开启动图调试信息 / 采集图片组件自己的调试层样本 / 按样本判定整轮播放与渲染坐标
 * - 状态预置：设置 / 阅读进度 / 库过滤的 localStorage 预置
 * - 故障与诊断：瞬态故障路由注入（可恢复）、页面异常收集
 * - 容器内 DB 直读：`countVolumeLabelMappings`、卷落库字段读取（`readVolumeRowsByRoot`）、
 *   设置原始行读取（`readSettingRows`）、压缩包缓存账目读取（`readCompressionCacheRows`）
 *
 * 契约：
 * - spec 一律从本模块导入 `test` / `expect` 与环境常量 / 取数助手，不直接依赖 `@playwright/test`
 *   的 test 对象，也不自行拼装基址、数据目录或 fixtures 路径
 * - 只暴露 spec 契约面；框架内部符号不经本入口中转，各模块直接从各自源模块 import
 */
export { test, expect } from './core/test';
export type { Page, Locator, APIRequestContext } from '@playwright/test';

export { BASE_URL, apiFromRequest } from './core/api';

export { DATA_DIR } from './core/paths';

export type { PerfBaseline } from './core/perf-baseline';

export { FIXTURES, SHARED_ORDER, volumeByTitle, volumeDiskPath } from './data/registry';

export { ensureSharedRoots, assertNoStrayRoots } from './data/shared-roots';

export { resolveSharedVolume } from './data/pick';

export { assertChainEdge, assertNeighborIs, assertSharedChain } from './data/chain';

export {
  openFirstVolume,
  openVolumeInReader,
  openAnimVolume,
  openAnimVolumeScroll,
  listVolumes,
  listVolumeRows,
  listVolumesByRoot,
  listGoodVolumes,
  pickGoodVolume,
  pickSharedVolume,
  pickVolumeWithPages,
  type OpenReaderOptions,
  type ListGoodVolumesOptions,
  type PickGoodVolumeOptions,
  type PickedSharedVolume,
} from './tools/navigation';

export {
  PRIVATE_ROOTS_BASE,
  allocatePrivateMtime,
  assertPrivateMtimeBand,
  stampPrivateTail,
  FOLDER_PAGE_SOURCE,
  assertPrivateRootName,
  createPrivateRoot,
  cleanupPrivateRoot,
  cleanupAllPrivateRoots,
  createUniqueFolderVolume,
  createUniqueFolderVolumes,
  type PrivateRoot,
} from './data/private-root';

export {
  countVolumeLabelMappings,
  readVolumeRowsByRoot,
  readSettingRows,
  readCompressionCacheRows,
  type VolumeDbRow,
  type SettingDbRow,
  type CompressionCacheDbRow,
} from './tools/db';

export {
  readCanvasPixel,
  waitImageLoaded,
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
} from './tools/media';

export {
  seedSettings,
  seedProgress,
  seedLibraryFilter,
  type ProgressEntry,
  type SeedSettingsOptions,
} from './tools/state';

export {
  enableImageDebug,
  startImageDebugCollection,
  readImageDebugCollection,
  stopImageDebugCollection,
  parseImageDebugLines,
  imageDebugLineValue,
  labelPageNumber,
  instancesOnPage,
  framesOf,
  expectAnimationPlayedOut,
  expectBoxOnScreen,
  spanMs,
  type ImageDebugLine,
  type ImageDebugSample,
  type ImageDebugInstance,
  type DebugViewport,
} from './tools/imageDebugLayer';

export {
  startScrollTransitionProbe,
  stopScrollTransitionProbe,
  startImageMountObserver,
  stopImageMountObserver,
  type ScrollTransitionSample,
  type ImageMountSample,
  type ProbeOptions,
} from './tools/scrollTransition';

export { collectPageErrors } from './core/diagnostics';

export { routeTransientFailure, type TransientFailureOptions } from './tools/routes';
