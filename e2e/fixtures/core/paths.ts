/**
 * Copyright 2026 Arayuz
 * SPDX-License-Identifier: AGPL-3.0-only
 */

/**
 * e2e 运行时路径常量（单一来源）。
 *
 * 能力：
 * - `RUNTIME_BASE`：运行时物化基底，共享组物化产物落于其下
 * - `DATA_DIR`：后端隔离数据目录，db 与缩略图由其派生
 *
 * 契约：
 * - `RUNTIME_BASE` 取 ws / 仓库根的 `.agent-workspace/tmp`，绝不指向项目代码树
 * - `DATA_DIR` 以 `JIANCE_DATA_DIR` 为唯一来源（容器镜像 ENV 注入；未设时回退容器内默认路径）
 */
import { resolve } from 'path';

/** 本文件位于 `<ws>/e2e/fixtures/core`，上溯三级即 ws 根 / 仓库根 */
const REPO_ROOT = resolve(__dirname, '..', '..', '..');

/** 运行时物化基底：ws / 容器隔离数据区，位于仓库根 `.agent-workspace/tmp` 下 */
export const RUNTIME_BASE = resolve(REPO_ROOT, '.agent-workspace', 'tmp', 'e2e-runtime');

/** 后端隔离数据目录：`JIANCE_DATA_DIR` 为唯一来源，未设时回退容器内默认路径 */
export const DATA_DIR =
  process.env.JIANCE_DATA_DIR || resolve(REPO_ROOT, '.agent-workspace', 'tmp', 'jiance-e2e-data');
