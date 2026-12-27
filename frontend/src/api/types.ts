/**
 * Copyright 2026 Arayuz
 * SPDX-License-Identifier: AGPL-3.0-only
 */

/**
 * 后端 API 数据结构与前端侧工具类型的 TypeScript 定义。
 *
 * 能力：
 * - 后端各端点返回/请求体的接口类型（卷、标签、设置、库根、目录浏览、监控统计等）
 * - 设置值类型（SettingValues）
 * - sanitizeValues 设置值清洗
 * - normalizeDisplayPath 路径格式化
 */
export interface DirEntry {
  name: string;
  path: string;
}

export interface BrowseResponse {
  current_path: string;
  parent_path: string | null;
  entries: DirEntry[];
  roots: DirEntry[];
}

export interface LibraryRoot {
  id: number;
  path: string;
}

export interface VolumeInfo {
  id: number;
  source_path: string;
  source_kind: string;
  display_title: string;
  page_count: number;
  indexed: boolean;
  failed: boolean;
  labels: LabelItem[];
}

export interface LabelItem {
  id: number;
  /** 标签类型；JSON 键为 `type`（serde rename），非 `label_type` */
  type: string;
  name: string;
  disabled: boolean;
}

/**
 * 标签列表行（`GET /labels`）。
 *
 * 在标签基础字段上带 `can_disable`——后端按来源注册表判定该标签类型能否切换禁用状态，
 * 前端据此决定是否渲染禁用/启用按钮，不接触「来源注册表」概念。
 */
export interface LabelListEntry extends LabelItem {
  can_disable: boolean;
}

export interface VolumeListResponse {
  items: VolumeInfo[];
  total: number;
  page: number;
  per_page: number;
}

/** 可重算来源条目（`GET /labels/sources`）：来源类型与显示名。 */
export interface RecomputeSource {
  /** 来源类型（提交重算时使用） */
  type: string;
  /** 来源显示名 */
  display_name: string;
}

/** 单条来源的重算结果摘要（`POST /labels/recompute`）。 */
export interface RecomputeResult {
  /** 来源类型 */
  type: string;
  /** 重算卷数 */
  volume_count: number;
  /** 新增关联数 */
  added_count: number;
  /** 移除关联数 */
  removed_count: number;
  /** 顺序更新数 */
  order_updated_count: number;
}

/**
 * 单卷重新索引响应（`POST /volumes/:id/reindex`）。
 *
 * 可辨识联合：`ok` 为 `true` 时携带更新后的卷条目、无 `error`；
 * `ok` 为 `false` 时携带本次失败原因文本、无 `volume`——两类字段互斥。
 */
export type VolumeReindexResponse =
  | { ok: true; volume: VolumeInfo }
  | { ok: false; error: string };

export interface SelectOption {
  value: string;
  label: string;
}

export type SettingUnitType = 'byte_size' | 'path';

export interface SettingFieldDef {
  key: string;
  label: string;
  field_type: 'text' | 'number' | 'select' | 'checkbox';
  default_value: string;
  visible: boolean;
  /** 存储值的实际单位 */
  unit: string | null;
  /** 默认显示单位 */
  default_unit: string | null;
  unit_type: SettingUnitType | null;
  min: number | null;
  max: number | null;
  step: number | null;
  options: SelectOption[] | null;
}

export interface SettingModuleDef {
  module: string;
  title: string;
  order: number;
  fields: SettingFieldDef[];
}

export type SettingValues = Record<string, string>;

export interface NeighborResponse {
  id: number | null;
}

export interface VolumeNeighborsResponse {
  items: VolumeInfo[];
  has_prev: boolean;
  has_next: boolean;
}

export interface PageIndexResponse {
  page: number;
}

export interface ScanResult {
  added: number;
  updated: number;
  removed: number;
}

export type TaskStatus = 'created' | 'pending' | 'running' | 'succeeded' | 'failed';

export interface Task {
  task_id: string;
  task_type: string;
  /** 任务显示名字；创建时确定，未设置显示名字时为任务类型原文。 */
  display_name: string;
  status: TaskStatus;
  /** 任务进度，范围 0..1。 */
  progress: number;
  failure_reason: string | null;
  /** 是否重试无效（确定性失败：重试必然同样失败）；仅失败任务可能为 true。 */
  retry_ineffective: boolean;
  /** 标签；创建时确定，之后只读。 */
  tags: Record<string, string>;
  details: Record<string, unknown> | null;
}

/** 任务列表 JSON 查询条件；空状态数组不限制，多个状态取并集；未设置重试无效属性不限制。 */
export interface TaskListQuery {
  task_type?: string;
  statuses?: TaskStatus[];
  tags?: Record<string, string>;
  /** 重试是否无效筛选；未设置不限制，设置后按任务属性精确匹配。 */
  retry_ineffective?: boolean;
}

/** 固定选项接口（`GET /label-types` / `/volume-kinds` / `/scan-modes`）的单个选项。 */
export interface OptionItem {
  /** 取值 */
  value: string;
  /** 显示名 */
  label: string;
}

export interface PageCacheStats {
  entries: number;
  total_bytes: number;
  max_entries: number;
  max_bytes: number;
}

export interface IOCacheStats {
  open_handles: number;
  handle_ttl_secs: number;
  sweep_interval_secs: number;
}

/** 批量取页响应的一页：页号与该页原图字节。 */
export interface PageBatchEntry {
  /** 页号，0 起。 */
  pageIndex: number;
  /** 该页原图字节，独立副本（不与整批响应缓冲区共享内存）。 */
  bytes: Uint8Array;
}

/** 批量取页成功响应：按页号升序的页序列。 */
export interface PageBatchResponse {
  pages: PageBatchEntry[];
}

/** 识别返回的单元文字方向。 */
export type UnitDirection = 'vertical' | 'horizontal';

/** 识别返回的一个「组织好的单元」：覆盖形状（一组近似多边形，图片像素坐标）、文字方向与整句原文。 */
export interface TextUnit {
  polygons: [number, number][][];
  /** 文字方向，供覆盖层按方向排版。 */
  direction: UnitDirection;
  /** 整句原文（已按阅读顺序拼好）。 */
  text: string;
}

/** 识别返回：组织好的单元列表与整页语言标记（粗粒度，`ja` / `zh` / `latin` / `unknown`，仅标记）。 */
export interface PageRecognition {
  units: TextUnit[];
  language: string;
}

/** 一页的译文单元：单元 + 原文 + 译文（前端编排组装，会话内使用）。 */
export interface TranslatedUnit {
  polygons: [number, number][][];
  direction: UnitDirection;
  text: string;
  translation: string;
}

/** 自动翻译模型用途。 */
export type ModelPurpose = 'detection' | 'recognition' | 'translation';

/** 自动翻译模型状态：未就绪 / 下载中 / 已就绪 / 下载失败。 */
export type ModelStatus = 'not_ready' | 'downloading' | 'ready' | 'failed';

/** 自动翻译模型（`GET /api/models` 单项）。 */
export interface ModelInfo {
  /** 模型名（标识，不含版本号） */
  name: string;
  /** 用途 */
  purpose: ModelPurpose;
  /** 状态 */
  status: ModelStatus;
  /** 已就绪时的文件字节数；未就绪为 null */
  size_bytes: number | null;
}

function isValidOptionValue(
  value: string,
  options: SelectOption[],
): boolean {
  return options.some(o => o.value === value);
}

/** 将 Windows 扩展长度路径格式化为用户友好格式（去掉 `\\?\UNC\` / `\\?\` 前缀）。 */
export function normalizeDisplayPath(path: string): string {
  return path.replace('\\\\?\\UNC\\', '\\\\').replace('\\\\?\\', '');
}

/**
 * 清洗后端设置值：缺失字段回填默认值；select 越界回退默认；number 越界钳位到边界。
 */
export function sanitizeValues(
  schema: SettingModuleDef[],
  values: SettingValues,
): SettingValues {
  const result: SettingValues = { ...values };
  for (const mod of schema) {
    for (const field of mod.fields) {
      const fullKey = `${mod.module}.${field.key}`;
      if (!(fullKey in result)) {
        result[fullKey] = field.default_value;
        continue;
      }

      const raw = result[fullKey]!;
      if (field.field_type === 'select' && field.options && field.options.length > 0) {
        if (!isValidOptionValue(raw, field.options)) {
          result[fullKey] = field.default_value;
        }
      } else if (field.field_type === 'number') {
        const num = Number(raw);
        if (isNaN(num)) {
          result[fullKey] = field.default_value;
        } else if (field.min !== null && num < field.min) {
          result[fullKey] = String(field.min);
        } else if (field.max !== null && num > field.max) {
          result[fullKey] = String(field.max);
        }
      }
    }
  }
  return result;
}
