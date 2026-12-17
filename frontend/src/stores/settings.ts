/**
 * Copyright 2026 Arayuz
 * SPDX-License-Identifier: AGPL-3.0-only
 */

/**
 * 设置核心：字段声明登记、设置值持有、存储路由与清洗。
 *
 * 能力：
 * - 唯一注册入口 `declareSettingsModule`：登记模块字段与更新回调，返回绑定到该模块的句柄
 * - 句柄即模块字段的读写入口：`list()` 读本模块全部字段当前值、`get(key)` 读单个值、`set(key, value)` 写入
 * - 完整键 `<module>.<key>` 的唯一拼接点
 * - 按字段的存储路由：浏览器本地存储 / 后端设置写入接口
 * - 值入口统一清洗（缺失补默认、选项越界回退默认、数值解析失败回退默认、越界钳位）
 * - 设置页分区句柄 `useSettingsSections`
 *
 * 契约：
 * - 模块侧只写字段键，模块前缀一律由登记信息提供
 * - 更新回调 `update(changes)` 携带本次真正变化的字段（字段键 → 变化后的值）；模块按出现的字段更新自身运行态，未出现的字段保持原值
 * - 值变化的三个触发点按模块各调用一次 `update(changes)`：设置页保存后、持久化恢复值到位后、后端值到达后；后两者只带该模块本次实际变化的字段，声明登记后的首次下发带该模块全部字段当前值
 * - 句柄 `set()` 只落存储，不触发本模块 `update()`
 * - 同一模块名的多次声明合并为同一模块的字段列表，标题、排序与更新回调按声明各自保留
 *
 * 注意：
 * - 首个声明之后核心自行拉取后端字段定义与当前值（各一次）
 */
import { create } from 'zustand';
import { persist } from 'zustand/middleware';
import { api } from '@/api/client';
import type { SelectOption, SettingModuleDef, SettingUnitType, SettingValues } from '@/api/types';
import { STORAGE_KEYS } from '@/constants';

/** 字段类型，决定清洗规则。 */
export type SettingFieldType = 'text' | 'number' | 'select' | 'checkbox';

/** 字段的存储归属：浏览器本地存储 / 后端设置写入接口。 */
export type SettingStorage = 'local' | 'remote';

/** 设置字段定义。 */
export interface SettingsFieldDef<K extends string = string> {
  /** 字段键（模块内唯一）；完整键由核心拼接为 `<module>.<key>` */
  key: K;
  /** 显示名 */
  label: string;
  /** 字段类型 */
  type: SettingFieldType;
  /** 默认值（字符串存储） */
  default: string;
  /** 数值下限（钳位边界） */
  min?: number;
  /** 数值上限（钳位边界） */
  max?: number;
  /** 选项清单（选项型字段的取值全集） */
  options?: readonly SelectOption[];
  /** 存储值的实际单位 */
  unit?: string;
  /** 默认显示单位后缀 */
  default_unit?: string;
  /** 特殊单位语义：字节基准换算或路径选择 */
  unit_type?: SettingUnitType;
  /** 数值步进（仅显示） */
  step?: number;
  /** 存储归属 */
  storage: SettingStorage;
  /** 是否出现在设置页 */
  visible: boolean;
}

/** 模块声明：字段清单与更新回调。 */
export interface SettingsModuleDecl<K extends string = string> {
  /** 模块标识（完整键的模块前缀，本模块只写这一处） */
  module: string;
  /** 设置页分区标题 */
  title: string;
  /** 设置页分区排序值（升序） */
  order: number;
  /** 字段清单 */
  fields: readonly SettingsFieldDef<K>[];
  /** 值变化时调用一次，只携带本次真正变化的字段（字段键 → 变化后的值） */
  update?: (changes: Partial<Record<K, string>>) => void;
}

/** 绑定到某次声明的句柄：字段键受该声明声明的字面量联合约束。 */
export interface SettingsModuleHandle<K extends string> {
  /** 模块标识 */
  readonly module: string;
  /** 分区标题 */
  readonly title: string;
  /** 分区排序值 */
  readonly order: number;
  /** 本次声明的字段清单 */
  readonly fields: readonly SettingsFieldDef<K>[];
  /** 读本模块全部字段的当前值（字段键 → 值） */
  list(): Record<K, string>;
  /** 读本模块单个字段的当前值 */
  get(key: K): string;
  /** 写本模块单个字段的值（按字段存储归属落存储，不触发本模块 `update()`） */
  set(key: K, value: string): void;
  /** 取字段默认值 */
  default(key: K): string;
}

/** 分区句柄：按字段键取值、提交本分区变更。 */
export interface SettingsSection {
  module: string;
  title: string;
  order: number;
  fields: readonly SettingsFieldDef[];
  /** 按字段键读取当前值 */
  value(key: string): string;
  /** 提交本分区变更（字段键 → 值） */
  onChange(changes: Record<string, string>): void;
}

/** 一次更新回调携带的字段变化集：字段键 → 变化后的值。 */
type ModuleChanges = Partial<Record<string, string>>;

/** 登记表中的模块：合并后的字段清单与各次声明的更新回调。 */
interface RegisteredModule {
  module: string;
  title: string;
  order: number;
  fields: SettingsFieldDef[];
  /** 各次声明登记的更新回调（同一模块可被多次声明） */
  updates: ((changes: ModuleChanges) => void)[];
}

/** 供设置页订阅的字段定义快照。 */
interface SettingsModuleSnapshot {
  readonly module: string;
  readonly title: string;
  readonly order: number;
  readonly fields: readonly SettingsFieldDef[];
}

interface SettingsCoreState {
  /** 字段定义快照（按排序值升序） */
  modules: readonly SettingsModuleSnapshot[];
  /** 全部字段当前值（完整键 → 值） */
  values: SettingValues;
}

/** 完整键 `<module>.<key>` 的唯一拼接点。 */
function settingKey(module: string, key: string): string {
  return `${module}.${key}`;
}

/** 按字段类型清洗单个值。 */
function sanitizeValue(field: SettingsFieldDef, raw: string | undefined): string {
  if (raw === undefined) return field.default;
  if (field.type === 'select') {
    if (!field.options || field.options.length === 0) return raw;
    return field.options.some((option) => option.value === raw) ? raw : field.default;
  }
  if (field.type === 'number') {
    const num = Number(raw);
    if (Number.isNaN(num)) return field.default;
    if (field.min !== undefined && num < field.min) return String(field.min);
    if (field.max !== undefined && num > field.max) return String(field.max);
    return raw;
  }
  return raw;
}

/** 已登记模块（模块标识 → 登记项）。 */
const registry = new Map<string, RegisteredModule>();

/** 只取归属浏览器本地存储的字段值（持久化只写这一部分）。 */
function pickLocalValues(values: SettingValues): SettingValues {
  const local: SettingValues = {};
  for (const mod of registry.values()) {
    for (const field of mod.fields) {
      if (field.storage !== 'local') continue;
      const full = settingKey(mod.module, field.key);
      const value = values[full];
      if (value !== undefined) local[full] = value;
    }
  }
  return local;
}

export const useSettingsStore = create<SettingsCoreState>()(
  persist(
    (): SettingsCoreState => ({ modules: [], values: {} }),
    {
      name: STORAGE_KEYS.settings,
      partialize: (state) => ({ values: pickLocalValues(state.values) }),
    },
  ),
);

/** 合并一批值到持有值。 */
function updateValues(patch: SettingValues): void {
  useSettingsStore.setState((state) => ({ values: { ...state.values, ...patch } }));
}

/**
 * 补齐缺失字段的默认值并清洗本模块全部字段值（值入口的统一清洗点）；
 * 返回本次值确实发生变化的字段（字段键 → 清洗后的值）。
 */
function applyDefaultsAndSanitize(mod: RegisteredModule): ModuleChanges {
  const changes: ModuleChanges = {};
  useSettingsStore.setState((state) => {
    const values = { ...state.values };
    for (const field of mod.fields) {
      const full = settingKey(mod.module, field.key);
      const next = sanitizeValue(field, values[full]);
      if (values[full] !== next) changes[field.key] = next;
      values[full] = next;
    }
    return { values };
  });
  return changes;
}

/** 取一个模块全部字段的当前值（字段键 → 值，缺失回退字段默认值）。 */
function collectModuleValues(mod: RegisteredModule): ModuleChanges {
  const values = useSettingsStore.getState().values;
  const snapshot: ModuleChanges = {};
  for (const field of mod.fields) {
    snapshot[field.key] = values[settingKey(mod.module, field.key)] ?? field.default;
  }
  return snapshot;
}

/** 把一批字段变化交给一个模块登记的全部更新回调。 */
function notifyModule(moduleKey: string, changes: ModuleChanges): void {
  const mod = registry.get(moduleKey);
  if (!mod) return;
  for (const update of mod.updates) update(changes);
}

/** 按「模块标识 → 字段变化集」逐个调用更新回调。 */
function notifyModules(changesByModule: Map<string, ModuleChanges>): void {
  for (const [moduleKey, changes] of changesByModule) notifyModule(moduleKey, changes);
}

/** 把一批「模块标识 → 字段变化集」并入目标批（同模块字段合并，同名字段以后者为准）。 */
function mergeChanges(target: Map<string, ModuleChanges>, source: Map<string, ModuleChanges>): void {
  for (const [moduleKey, changes] of source) {
    target.set(moduleKey, { ...target.get(moduleKey), ...changes });
  }
}

const pendingNotify = new Set<string>();
let notifyScheduled = false;

/**
 * 声明登记后把当前值下发一次（此时读到的是持久化恢复值或补齐的默认值）；
 * 首次下发对该模块而言全部字段都是新值，故携带全部字段当前值；
 * 同一微任务内的多次登记合并为一次下发。
 */
function scheduleNotify(moduleKey: string): void {
  pendingNotify.add(moduleKey);
  if (notifyScheduled) return;
  notifyScheduled = true;
  queueMicrotask(() => {
    notifyScheduled = false;
    const keys = [...pendingNotify];
    pendingNotify.clear();
    for (const moduleKey of keys) {
      const mod = registry.get(moduleKey);
      if (mod) notifyModule(moduleKey, collectModuleValues(mod));
    }
  });
}

/**
 * 合并后端返回的全量值：只取归属后端的字段并清洗，其余字段保持不变；
 * 返回值确实发生变化的字段（模块标识 → 字段变化集）。
 */
function mergeRemoteValues(remote: SettingValues): Map<string, ModuleChanges> {
  const changes = new Map<string, ModuleChanges>();
  useSettingsStore.setState((state) => {
    const values = { ...state.values };
    for (const mod of registry.values()) {
      for (const field of mod.fields) {
        if (field.storage !== 'remote') continue;
        const full = settingKey(mod.module, field.key);
        if (!(full in remote)) continue;
        const next = sanitizeValue(field, remote[full]);
        if (values[full] === next) continue;
        values[full] = next;
        changes.set(mod.module, { ...changes.get(mod.module), [field.key]: next });
      }
    }
    return { values };
  });
  return changes;
}

/** 远端写入失败时重新拉取后端全量值，把本次发生变化的字段带回后端当前值。 */
async function resyncFromBackend(): Promise<void> {
  try {
    const remote = await api.settings.get();
    notifyModules(mergeRemoteValues(remote));
  } catch {
    // 拉取失败保留当前值
  }
}

/** 句柄写入入口：写持有值并按字段存储归属落存储，不触发本模块更新回调。 */
function writeField(moduleKey: string, key: string, raw: string): void {
  const mod = registry.get(moduleKey);
  const field = mod?.fields.find((entry) => entry.key === key);
  if (!mod || !field) return;

  const full = settingKey(moduleKey, key);
  const value = sanitizeValue(field, raw);
  if (useSettingsStore.getState().values[full] === value) return;

  updateValues({ [full]: value });

  if (field.storage === 'remote') {
    void api.settings
      .update({ [full]: value })
      .then((remote) => notifyModules(mergeRemoteValues(remote)))
      .catch(() => {
        void resyncFromBackend();
      });
  }
}

/**
 * 设置页分区提交：按字段键收变更、清洗后只保留真正变化的字段；
 * 先把值提交到持有值并落存储，再把本次真正变化的字段交给该模块的更新回调一次。
 */
function saveSection(moduleKey: string, changes: Record<string, string>): void {
  const mod = registry.get(moduleKey);
  if (!mod) return;

  const current = useSettingsStore.getState().values;
  const patch: SettingValues = {};
  const remote: SettingValues = {};
  /** 本次真正变化的字段（字段键 → 新值），随更新回调下发 */
  const changedFields: ModuleChanges = {};

  for (const [key, raw] of Object.entries(changes)) {
    const field = mod.fields.find((entry) => entry.key === key);
    if (!field) continue;
    const value = sanitizeValue(field, raw);
    const full = settingKey(moduleKey, key);
    if (current[full] === value) continue;
    patch[full] = value;
    changedFields[key] = value;
    if (field.storage === 'remote') remote[full] = value;
  }

  if (Object.keys(patch).length === 0) return;

  updateValues(patch);

  if (Object.keys(remote).length > 0) {
    void api.settings
      .update(remote)
      .then((values) => notifyModules(mergeRemoteValues(values)))
      .catch(() => {
        void resyncFromBackend();
      });
  }

  notifyModule(moduleKey, changedFields);
}

/** 发布字段定义快照（按排序值升序）。 */
function publishModules(): void {
  const modules = [...registry.values()].sort((a, b) => a.order - b.order);
  useSettingsStore.setState({
    modules: modules.map((mod) => ({
      module: mod.module,
      title: mod.title,
      order: mod.order,
      fields: [...mod.fields],
    })),
  });
}

/** 把后端字段定义并入登记表：新增字段按后端归属（远端存储）登记，已有字段以先登记者为准；返回字段值发生变化的模块及其变化字段。 */
function registerBackendModules(defs: readonly SettingModuleDef[]): Map<string, ModuleChanges> {
  const changes = new Map<string, ModuleChanges>();
  for (const def of defs) {
    const existing = registry.get(def.module);
    const mod: RegisteredModule = existing ?? {
      module: def.module,
      title: def.title,
      order: def.order,
      fields: [],
      updates: [],
    };
    if (!existing) registry.set(def.module, mod);

    for (const field of def.fields) {
      if (mod.fields.some((known) => known.key === field.key)) continue;
      mod.fields.push({
        key: field.key,
        label: field.label,
        type: field.field_type,
        default: field.default_value,
        min: field.min ?? undefined,
        max: field.max ?? undefined,
        options: field.options ?? undefined,
        unit: field.unit ?? undefined,
        default_unit: field.default_unit ?? undefined,
        unit_type: field.unit_type ?? undefined,
        step: field.step ?? undefined,
        storage: 'remote',
        visible: field.visible,
      });
    }

    const fieldChanges = applyDefaultsAndSanitize(mod);
    if (Object.keys(fieldChanges).length > 0) changes.set(mod.module, fieldChanges);
  }
  publishModules();
  return changes;
}

let started = false;

/** 首个声明后启动后端字段定义与当前值的拉取（各一次）。 */
function startOnce(): void {
  if (started) return;
  started = true;
  queueMicrotask(() => {
    void loadFromBackend();
  });
}

/** 拉取后端字段定义与全量值；值发生变化的模块各收到一次更新回调（只带本次变化的字段）。 */
async function loadFromBackend(): Promise<void> {
  const changes = new Map<string, ModuleChanges>();

  try {
    const defs = await api.settings.getSchema();
    mergeChanges(changes, registerBackendModules(defs));
  } catch {
    // 字段定义拉取失败：仅保留已声明字段
  }

  try {
    const remote = await api.settings.get();
    mergeChanges(changes, mergeRemoteValues(remote));
  } catch {
    // 后端值拉取失败：保留本地恢复值与默认值
  }

  notifyModules(changes);
}

/** 按一次声明构造绑定句柄。 */
function createHandle<K extends string>(
  moduleKey: string,
  title: string,
  order: number,
  fields: readonly SettingsFieldDef<K>[],
): SettingsModuleHandle<K> {
  /** 读本模块全部字段的当前值（缺失回退字段默认值）。 */
  function list(): Record<K, string> {
    const values = useSettingsStore.getState().values;
    const all = {} as Record<K, string>;
    for (const field of fields) {
      all[field.key] = values[settingKey(moduleKey, field.key)] ?? field.default;
    }
    return all;
  }

  function get(key: K): string {
    const field = fields.find((entry) => entry.key === key);
    return useSettingsStore.getState().values[settingKey(moduleKey, key)] ?? field?.default ?? '';
  }

  return {
    module: moduleKey,
    title,
    order,
    fields,
    list,
    get,
    set: (key, value) => writeField(moduleKey, key, value),
    default: (key) => fields.find((entry) => entry.key === key)?.default ?? '',
  };
}

/**
 * 唯一注册入口：登记一个模块的字段与更新回调，返回绑定到该模块的句柄。
 *
 * 同一模块名可多次声明，字段合并为同一模块的字段列表，标题、排序与更新回调按声明各自保留。
 * 声明登记完成后该模块的更新回调被调用一次（携带该模块全部字段当前值，即本地持久化恢复值或补齐的默认值）；
 * 后端字段定义与当前值到达后，只把本次值确有变化的字段再次交给回调。
 */
export function declareSettingsModule<const K extends string>(
  decl: SettingsModuleDecl<K>,
): SettingsModuleHandle<K> {
  const fields = decl.fields.map((field) => ({ ...field }));

  const existing = registry.get(decl.module);
  const mod: RegisteredModule = existing ?? {
    module: decl.module,
    title: decl.title,
    order: decl.order,
    fields: [],
    updates: [],
  };
  if (!existing) registry.set(decl.module, mod);
  mod.title = decl.title;
  mod.order = decl.order;

  for (const field of fields) {
    if (!mod.fields.some((known) => known.key === field.key)) mod.fields.push(field);
  }

  // 登记表内不保留字段键的字面量类型：回调只按字段键读取变化集
  if (decl.update) mod.updates.push(decl.update);

  applyDefaultsAndSanitize(mod);
  publishModules();
  scheduleNotify(decl.module);
  startOnce();

  return createHandle(decl.module, decl.title, decl.order, fields);
}

/** 设置页分区句柄：每个模块一项（字段定义、取值、提交本分区变更）。 */
export function useSettingsSections(): SettingsSection[] {
  const modules = useSettingsStore((state) => state.modules);
  const values = useSettingsStore((state) => state.values);

  return modules.map((mod) => ({
    module: mod.module,
    title: mod.title,
    order: mod.order,
    fields: mod.fields,
    value: (key) => {
      const field = mod.fields.find((entry) => entry.key === key);
      return values[settingKey(mod.module, key)] ?? field?.default ?? '';
    },
    onChange: (changes) => saveSection(mod.module, changes),
  }));
}
