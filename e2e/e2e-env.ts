/**
 * Copyright 2026 Arayuz
 * SPDX-License-Identifier: AGPL-3.0-only
 */

/**
 * e2e 运行环境解析与放行校验（单一事实源）。
 *
 * 能力：
 * - `resolveE2eEnv`：判定运行模式、解析前端端口 / 后端端口 / 数据目录并写回 `process.env`
 *
 * 契约：
 * - 仅两种环境放行：`JIANCE_E2E_MODE=container`（`make test` 容器门禁，变量由镜像注入）；
 *   或当前工作区位于 `.agent-workspaces/<name>/` 之下（`make agent-e2e-dev` 起的 ws 栈）
 * - 其余一律拒绝：抛错并非 0 退出（主工作区直连会污染项目代码或用户数据目录，必须封死）
 * - ws 模式端口取 ws 根 `.env` 的 `AGENT_VITE_PORT` / `AGENT_PORT`
 * - 数据目录：容器模式取镜像注入的 `JIANCE_DATA_DIR`；ws 模式取环境变量，未设时为
 *   `<ws>/.agent-workspace/e2e-data`（与 `make agent-e2e-dev` 指定的后端数据目录同址）
 * - **服务与数据目录生命周期不归 e2e 管**：二者均由 agent 通过 `make agent-e2e-dev` /
 *   `agent-e2e-stop` 起停与控制，e2e 只连接与按路径读取，不 spawn / 不 kill / 不清理
 * - 解析纯由文件布局与既有 env 决定（不读网络、不 spawn），幂等
 */
import { existsSync, readFileSync } from 'fs';
import { resolve, sep } from 'path';

type E2eMode = 'container' | 'ws';

interface E2eEnv {
  readonly mode: E2eMode;
  /** 前端端口（playwright baseURL / 就绪探测） */
  readonly port: number;
  /** 后端纯 API 端口（探测服务是否已就绪） */
  readonly backendPort: number;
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

/** 解析 `.env`（仅 KEY=VALUE，忽略空行与 # 注释）。 */
function parseEnvFile(path: string): Record<string, string> {
  if (!existsSync(path)) return {};
  const out: Record<string, string> = {};
  for (const raw of readFileSync(path, 'utf-8').split('\n')) {
    const line = raw.trim();
    if (!line || line.startsWith('#')) continue;
    const eq = line.indexOf('=');
    if (eq <= 0) continue;
    out[line.slice(0, eq).trim()] = line.slice(eq + 1).trim();
  }
  return out;
}

/** 路径是否位于 `.agent-workspaces/<name>/` 之下。 */
function isUnderWorkspaces(path: string): boolean {
  return `${path}${sep}`.includes(WS_MARKER);
}

/** 判定运行模式并解析环境（无副作用）。 */
function computeE2eEnv(): E2eEnvResult {
  if (process.env.JIANCE_E2E_MODE === 'container') {
    return {
      ok: true,
      env: {
        mode: 'container',
        port: parseInt(process.env.JIANCE_PORT || '18080', 10),
        backendPort: parseInt(process.env.JIANCE_BACKEND_PORT || '18081', 10),
        dataDir:
          process.env.JIANCE_DATA_DIR ||
          resolve(REPO_ROOT, '.agent-workspace', 'tmp', 'jiance-e2e-data'),
      },
    };
  }

  if (!isUnderWorkspaces(REPO_ROOT)) return { ok: false, message: REJECT_MESSAGE };

  const fileEnv = parseEnvFile(resolve(REPO_ROOT, '.env'));
  const port = parseInt(process.env.JIANCE_PORT || fileEnv.AGENT_VITE_PORT || '', 10);
  const backendPort = parseInt(process.env.JIANCE_BACKEND_PORT || fileEnv.AGENT_PORT || '', 10);
  if (!Number.isInteger(port) || !Number.isInteger(backendPort)) {
    return {
      ok: false,
      message:
        `${REJECT_MESSAGE}\n` +
        `未能在 ws 根 .env 读到 AGENT_PORT / AGENT_VITE_PORT（${resolve(REPO_ROOT, '.env')}）`,
    };
  }
  return {
    ok: true,
    env: {
      mode: 'ws',
      port,
      backendPort,
      dataDir: process.env.JIANCE_DATA_DIR || resolve(REPO_ROOT, '.agent-workspace', 'e2e-data'),
    },
  };
}

/** 把解析结果写回 process.env（worker 进程经继承获得）。 */
function applyE2eEnv(env: E2eEnv): void {
  process.env.JIANCE_E2E_MODE = env.mode;
  process.env.JIANCE_PORT = String(env.port);
  process.env.JIANCE_BACKEND_PORT = String(env.backendPort);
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
