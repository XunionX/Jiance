/**
 * Copyright 2026 Arayuz
 * SPDX-License-Identifier: AGPL-3.0-only
 */

/**
 * e2e 容器内 SQLite 直读助手（测试侧只读）。
 *
 * 能力：
 * - `countVolumeLabelMappings`：按卷 id 统计 `volume_label_mapping` 行数
 * - `readVolumeRowsByRoot`：直读 `volume` 行的落库字段（API 不暴露的
 *   `path_under_library_root` / `disk_usage` / `volume_stat_sig` / `content_fingerprint` 等）
 * - `readSettingRows`：直读 `setting` 行的模块内键与原始字符串值
 * - `readCompressionCacheRows`：按卷 id 直读 `compression_cache_state` 账目行
 *
 * 边界：
 * - 依赖 Node 内置 `node:sqlite`（实验特性，警告由运行进程 `NODE_OPTIONS=--disable-warning=ExperimentalWarning` 抑制）；
 *   读取失败时返回 null，由调用方自行决定按失败判错或降级为仅 API 断言
 * - 只读打开，不写库、不建库、不迁移
 */
import { existsSync } from 'fs';

interface SqliteStatement {
  get: (...args: unknown[]) => Record<string, unknown> | undefined;
  all: (...args: unknown[]) => Array<Record<string, unknown>>;
}

interface SqliteDb {
  prepare: (sql: string) => SqliteStatement;
  close: () => void;
}

/** 卷行的落库字段（仅本模块断言所需的列）。 */
export interface VolumeDbRow {
  readonly id: number;
  readonly sourcePath: string;
  readonly libraryRootId: number;
  readonly pathUnderLibraryRoot: string;
  readonly sourceKind: string;
  readonly displayTitle: string;
  readonly pageCount: number;
  readonly diskUsage: number;
  readonly indexed: number;
  readonly failureMask: number;
  readonly volumeStatSig: string | null;
  readonly contentFingerprint: string | null;
}

/** 设置行的落库字段（值保持数据库中的原始字符串）。 */
export interface SettingDbRow {
  readonly module: string;
  readonly key: string;
  readonly value: string;
  readonly updatedAt: string;
}

/** 压缩包缓存账目行的落库字段。 */
export interface CompressionCacheDbRow {
  readonly volumeId: number;
  readonly sizeBytes: number;
  readonly lastUsedAt: number;
  readonly currentDir: string;
  readonly targetDir: string;
}

const VOLUME_COLUMNS =
  'id, source_path, library_root_id, path_under_library_root, source_kind, display_title, ' +
  'page_count, disk_usage, indexed, failure_mask, volume_stat_sig, content_fingerprint';

/** 只读打开 DB 执行读取；DB 文件缺失、`node:sqlite` 不可用或读取失败时返回 null。 */
function withDb<T>(dbPath: string, read: (db: SqliteDb) => T): T | null {
  if (!existsSync(dbPath)) return null;
  try {
    // 运行进程已抑制实验特性告警（NODE_OPTIONS），此处按只读优先打开
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const { DatabaseSync } = require('node:sqlite') as {
      DatabaseSync: new (path: string, options?: { readOnly?: boolean }) => SqliteDb;
    };
    let db: SqliteDb;
    try {
      db = new DatabaseSync(dbPath, { readOnly: true });
    } catch {
      db = new DatabaseSync(dbPath);
    }
    try {
      return read(db);
    } finally {
      db.close();
    }
  } catch (error) {
    // 记录真实原因，便于 e2e 失败诊断区分「数据库暂不可读」与「数据不符」
    console.warn(`直读 e2e 数据库失败（${dbPath}），按不可读处理：`, error);
    return null;
  }
}

function toVolumeDbRow(raw: Record<string, unknown>): VolumeDbRow {
  return {
    id: Number(raw.id),
    sourcePath: String(raw.source_path),
    libraryRootId: Number(raw.library_root_id),
    pathUnderLibraryRoot: String(raw.path_under_library_root),
    sourceKind: String(raw.source_kind),
    displayTitle: String(raw.display_title),
    pageCount: Number(raw.page_count),
    diskUsage: Number(raw.disk_usage),
    indexed: Number(raw.indexed),
    failureMask: Number(raw.failure_mask),
    volumeStatSig: raw.volume_stat_sig === null ? null : String(raw.volume_stat_sig),
    contentFingerprint: raw.content_fingerprint === null ? null : String(raw.content_fingerprint),
  };
}

/**
 * 直读数据目录内的 DB，统计指定卷的 `volume_label_mapping` 行数。
 *
 * DB 文件缺失、`node:sqlite` 不可用或读取失败时返回 null。
 */
export function countVolumeLabelMappings(dbPath: string, volumeId: number): number | null {
  return withDb(dbPath, (db) => {
    const row = db
      .prepare('SELECT COUNT(*) AS n FROM volume_label_mapping WHERE volume_id = ?')
      .get(volumeId);
    return Number(row?.n ?? 0);
  });
}

/** 直读指定库根下的全部卷落库行（按 id 升序）；读取失败时返回 null。 */
export function readVolumeRowsByRoot(dbPath: string, rootId: number): VolumeDbRow[] | null {
  const rows = withDb(dbPath, (db) =>
    db.prepare(`SELECT ${VOLUME_COLUMNS} FROM volume WHERE library_root_id = ? ORDER BY id`).all(rootId),
  );
  return rows ? rows.map(toVolumeDbRow) : null;
}

/** 直读指定卷的压缩包缓存账目行；读取失败时返回 null。 */
export function readCompressionCacheRows(
  dbPath: string,
  volumeId: number,
): CompressionCacheDbRow[] | null {
  const rows = withDb(dbPath, (db) =>
    db
      .prepare(
        'SELECT volume_id, size_bytes, last_used_at, current_dir, target_dir FROM compression_cache_state WHERE volume_id = ?',
      )
      .all(volumeId),
  );
  return rows
    ? rows.map((row) => ({
        volumeId: Number(row.volume_id),
        sizeBytes: Number(row.size_bytes),
        lastUsedAt: Number(row.last_used_at),
        currentDir: String(row.current_dir),
        targetDir: String(row.target_dir),
      }))
    : null;
}

/** 直读全部设置落库行（按模块与键升序）；读取失败时返回 null。 */
export function readSettingRows(dbPath: string): SettingDbRow[] | null {
  const rows = withDb(dbPath, (db) =>
    db.prepare('SELECT module, key, value, updated_at FROM setting ORDER BY module, key').all(),
  );
  return rows
    ? rows.map((row) => ({
        module: String(row.module),
        key: String(row.key),
        value: String(row.value),
        updatedAt: String(row.updated_at),
      }))
    : null;
}
