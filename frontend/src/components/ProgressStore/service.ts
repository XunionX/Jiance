/**
 * Copyright 2026 Arayuz
 * SPDX-License-Identifier: AGPL-3.0-only
 */

/**
 * 阅读进度存储：按卷归档的阅读位置与已读完状态，整份进度表存放浏览器本地。
 *
 * 能力：
 * - 按卷记录读写：读取单卷记录、写入页码与最近查看时间
 * - 已读完标记
 * - 记录补建：无记录时按卷信息补建初始记录
 * - 全部记录列举、单条删除与清空
 *
 * 契约：
 * - 每卷一条记录：读到第几页（0 起）、卷标题、总页数、最近查看时间、是否已读完
 * - 整份进度表一次读写；键不存在与解析失败按空表处理，写入失败（配额等）忽略
 * - `writeProgress()` 只更新页码与最近查看时间，不改写标题与总页数；覆盖既有记录时继承其
 *   `finished`（已读完标记永久保留，仅删除或清空该条目才消失）；无记录不写入、不建记录
 * - `markFinished()` 仅对已有记录的卷生效，不创建新记录
 * - `ensureRecord()` 无记录时补一条初始记录：页码 0、未读完、最近查看时间为补建时刻；
 *   已有记录原样返回、不覆盖
 * - 旧记录缺少 `finished` 字段按未读完处理
 */
import { STORAGE_KEYS } from '@/constants';

/** 单卷阅读进度记录。 */
export interface ProgressEntry {
  /** 读到第几页（0 起） */
  lastPage: number;
  title: string;
  totalPages: number;
  /** 最近查看时间（时间戳） */
  lastViewedAt: number;
  /** 是否已读完：标记后永久保留（仅删除 / 清空该记录条目才消失）；旧数据无此字段按 false 处理 */
  finished: boolean;
}

const PROGRESS_KEY = STORAGE_KEYS.progress;

/** 读整份进度表；无记录或解析失败 → 空表。旧记录缺少已读完字段按未读完处理。 */
function readProgressMap(): Record<string, ProgressEntry> {
  try {
    const saved = localStorage.getItem(PROGRESS_KEY);
    if (!saved) return {};
    const map = JSON.parse(saved) as Record<string, ProgressEntry>;
    for (const entry of Object.values(map)) entry.finished = entry.finished === true;
    return map;
  } catch {
    return {};
  }
}

/** 写整份进度表；配额等写入失败忽略。 */
function writeProgressMap(map: Record<string, ProgressEntry>): void {
  try {
    localStorage.setItem(PROGRESS_KEY, JSON.stringify(map));
  } catch { /* ignore quota errors */ }
}

/** 单卷阅读进度记录；从未读过 → null。 */
export function getRecord(volumeId: number): ProgressEntry | null {
  return readProgressMap()[String(volumeId)] ?? null;
}

/**
 * 写单卷阅读进度：只更新读到第几页与最近查看时间（取写入时刻）。
 *
 * 无记录即不写入、不建记录：标题与总页数不随本函数改写，覆盖既有记录时继承其 `finished`
 * （回看中间页不清除已读完标记）。
 */
export function writeProgress(volumeId: number, page: number): void {
  const map = readProgressMap();
  const key = String(volumeId);
  const entry = map[key];
  if (!entry) return;
  map[key] = { ...entry, lastPage: page, lastViewedAt: Date.now() };
  writeProgressMap(map);
}

/** 标记单卷已读完：仅当该卷已有进度记录时置 `finished`，不创建新记录。 */
export function markFinished(volumeId: number): void {
  const map = readProgressMap();
  const key = String(volumeId);
  const entry = map[key];
  if (!entry) return;
  map[key] = { ...entry, finished: true };
  writeProgressMap(map);
}

/** 全部阅读进度记录（卷 id + 记录），顺序同存储顺序，排序由调用方决定。 */
export function listProgress(): { volumeId: number; entry: ProgressEntry }[] {
  return Object.entries(readProgressMap()).map(([volumeId, entry]) => ({
    volumeId: Number(volumeId),
    entry,
  }));
}

/** 删除单卷阅读记录；无该记录时无副作用。 */
export function deleteProgress(volumeId: number): void {
  const map = readProgressMap();
  delete map[String(volumeId)];
  writeProgressMap(map);
}

/** 清空全部阅读记录。 */
export function clearProgress(): void {
  writeProgressMap({});
}

/**
 * 补齐单卷阅读记录并返回该卷记录。
 *
 * 无记录时补一条初始记录：标题与总页数取传入值、页码 0、未读完、最近查看时间为补建时刻；
 * 已有记录原样返回、不覆盖（标题与总页数不随调用改写）。
 */
export function ensureRecord(volumeId: number, title: string, totalPages: number): ProgressEntry {
  const map = readProgressMap();
  const key = String(volumeId);
  const existing = map[key];
  if (existing !== undefined) return existing;
  const entry: ProgressEntry = {
    lastPage: 0,
    title,
    totalPages,
    lastViewedAt: Date.now(),
    finished: false,
  };
  map[key] = entry;
  writeProgressMap(map);
  return entry;
}
