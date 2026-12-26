/**
 * Copyright 2026 Arayuz
 * SPDX-License-Identifier: AGPL-3.0-only
 */

/**
 * e2e 运行环境解析与放行校验（单一事实源）。
 *
 * 能力：
 * - `resolveE2eEnv`：判定运行模式、按命名端口 `agent-frontend` / `agent-backend` 解析命名地址与数据目录并写回 `process.env`
 *
 * 契约：
 * - 仅两种环境放行：`JIANCE_E2E_MODE=container`（`make test` 容器门禁，变量由镜像注入）；
 *   或当前工作区位于 `.agent-workspaces/<name>/` 之下（`make agent-e2e-dev` 起的 ws 栈）
 * - 其余一律拒绝：抛错并非 0 退出（主工作区直连会污染项目代码或用户数据目录，必须封死）
 * - 命名端口：`agent-frontend`（前端地址）与 `agent-backend`（后端纯 API 地址），统一为 `http://localhost:<port>`；
 *   容器模式端口取 `JIANCE_PORT` / `JIANCE_BACKEND_PORT`（缺省 18080 / 18081），ws 模式按 ws 名派生
 * - 写回 `process.env`：`AGENT_FRONTEND_URL` / `AGENT_BACKEND_URL`（命名地址）、`JIANCE_E2E_MODE`、`JIANCE_DATA_DIR`
 * - 数据目录：容器模式取镜像注入的 `JIANCE_DATA_DIR`；ws 模式取环境变量，未设时为
 *   `<ws>/.agent-workspace/e2e-data`（与 `make agent-e2e-dev` 指定的后端数据目录同址）
 * - **服务与数据目录生命周期不归 e2e 管**：二者均由 agent 通过 `make agent-e2e-dev` /
 *   `agent-e2e-stop` 起停与控制，e2e 只连接与按路径读取，不 spawn / 不 kill / 不清理
 * - 解析纯由文件布局与既有 env 决定（不读网络、不 spawn），幂等
 */
import { createHash } from 'crypto';
import { basename, resolve, sep } from 'path';

type E2eMode = 'container' | 'ws';

interface E2eEnv {
  readonly mode: E2eMode;
  /** 前端命名地址（`agent-frontend`；playwright baseURL / 就绪探测） */
  readonly frontendUrl: string;
  /** 后端纯 API 命名地址（`agent-backend`；探测服务是否已就绪） */
  readonly backendUrl: string;
  /** 隔离数据目录（容器模式由镜像 ENV 提供；ws 模式按 env 或 ws 约定路径解析） */
  readonly dataDir?: string;
}

type E2eEnvResult = { readonly ok: true; readonly env: E2eEnv } | { readonly ok: false; readonly message: string };

/** e2e 目录的上一级（ws 根 / 仓库根）。 */
const REPO_ROOT = resolve(__dirname, '..');

/** 合法命名空间路径标记（ws 根必须落在此之下才允许 ws 模式）。 */
const WS_MARKER = `${sep}.agent-workspaces${sep}`;

/** 越界运行的统一错误文案。 */
const REJECT_MESSAGE =
  '错误: e2e 只允许在两种环境运行——`make test` 的容器门禁（JIANCE_E2E_MODE=container），\n' +
  '或 `.agent-workspaces/<name>/` 下的 ws 工作区（由 `make agent-e2e-dev` 起 ws 栈后运行）。\n' +
  '在主工作区直连（npx playwright test）会被拒绝：越界运行时测试数据会写入项目代码或用户数据目录。';

/** 路径是否位于 `.agent-workspaces/<name>/` 之下。 */
function isUnderWorkspaces(path: string): boolean {
  return `${path}${sep}`.includes(WS_MARKER);
}

/** 判定运行模式并解析环境（无副作用）。 */
function computeE2eEnv(): E2eEnvResult {
  if (process.env.JIANCE_E2E_MODE === 'container') {
    const frontendPort = parseInt(process.env.JIANCE_PORT || '18080', 10);
    const backendPort = parseInt(process.env.JIANCE_BACKEND_PORT || '18081', 10);
    return {
      ok: true,
      env: {
        mode: 'container',
        frontendUrl: `http://localhost:${frontendPort}`,
        backendUrl: `http://localhost:${backendPort}`,
        dataDir:
          process.env.JIANCE_DATA_DIR ||
          resolve(REPO_ROOT, '.agent-workspace', 'tmp', 'jiance-e2e-data'),
      },
    };
  }

  if (!isUnderWorkspaces(REPO_ROOT)) return { ok: false, message: REJECT_MESSAGE };

  const slot = parseInt(createHash('sha256').update(basename(REPO_ROOT)).digest('hex').slice(0, 8), 16) % 50;
  return {
    ok: true,
    env: {
      mode: 'ws',
      frontendUrl: `http://localhost:${6174 + slot}`,
      backendUrl: `http://localhost:${28081 + slot}`,
      dataDir: process.env.JIANCE_DATA_DIR || resolve(REPO_ROOT, '.agent-workspace', 'e2e-data'),
    },
  };
}

/** 把解析结果写回 process.env（worker 进程经继承获得）。 */
function applyE2eEnv(env: E2eEnv): void {
  process.env.JIANCE_E2E_MODE = env.mode;
  process.env.AGENT_FRONTEND_URL = env.frontendUrl;
  process.env.AGENT_BACKEND_URL = env.backendUrl;
  if (env.dataDir) process.env.JIANCE_DATA_DIR = env.dataDir;
}

let cached: E2eEnv | null = null;

/**
 * 解析 + 放行校验 + 写回 env（幂等）。
 *
 * 越界运行抛出描述性错误（global-setup / playwright.config 最早调用，确保早于任何网络操作）。
 */
export function resolveE2eEnv(): E2eEnv {
  if (cached) return cached;
  const result = computeE2eEnv();
  if (!result.ok) throw new Error(result.message);
  cached = result.env;
  applyE2eEnv(cached);
  return cached;
}
