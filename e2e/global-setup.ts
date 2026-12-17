/**
 * Copyright 2026 Arayuz
 * SPDX-License-Identifier: AGPL-3.0-only
 */

import { spawn, ChildProcess } from 'child_process';
import { mkdirSync, existsSync, writeFileSync } from 'fs';
import { join, resolve } from 'path';
import { resolveE2eEnv } from './e2e-env';
import { writeIntegrityManifest } from './fixtures/data/integrity';
import { materializeSharedGroups } from './fixtures/data/materialize';
import { GROUP_ROOTS } from './fixtures/data/registry';
import { ensureSharedRootsFromBaseUrl } from './fixtures/data/shared-roots';

let serverProcess: ChildProcess | null = null;

export default async function globalSetup() {
  // 环境放行校验单一事实源（e2e-env）：容器模式（make test）或 ws 工作区（make agent-e2e-dev
  // 起的 ws 栈）之一放行，其余拒绝。必须最先执行——早于任何网络操作（主工作区直连时测试数据
  // 会写入项目代码或用户数据目录）。
  const { mode, port, backendPort, dataDir } = resolveE2eEnv();

  const agentTmp = resolve(__dirname, '..', '.agent-workspace', 'tmp');

  // 共享组物化：基础 / 异常 / 动图组根内容落盘 + 全部已物化卷 mtime 按带固定。
  // 生成物由 global-teardown 回收；提交卷（基础组）只校验存在、不改内容。
  // 物化后立即生成共享完整性清单（固定路径常量），供逐用例校验读取。
  materializeSharedGroups();
  writeIntegrityManifest();

  // 既有用例以 JIANCE_FIXTURES_PATH 为「主 fixtures 根」：指向基础组根；
  // 共享组根路径常量统一从 fixtures/data/registry 导出。
  process.env.JIANCE_FIXTURES_PATH = GROUP_ROOTS.base;

  mkdirSync(agentTmp, { recursive: true });
  if (dataDir) mkdirSync(dataDir, { recursive: true });

  if (mode === 'container') {
    // 容器模式：镜像入口已起服务；未起时兜底 spawn（保持既有行为）。
    // 探测用后端端口而非反代端口，避免后端未就绪时 /api 经反代 502 误判而重复 spawn。
    const serverAlreadyRunning = await checkServer(backendPort, 15);
    if (!serverAlreadyRunning) {
      const backendPath = resolve(__dirname, '..', 'target', 'debug', 'jiance');

      if (!existsSync(backendPath)) {
        throw new Error(`Backend binary not found at ${backendPath}. Run 'cargo build' first.`);
      }

      serverProcess = spawn(backendPath, [
        '--host', '127.0.0.1',
        '--port', String(backendPort),
        '--data-dir', dataDir as string,
      ], {
        // 后端 tracing 业务日志由 RUST_LOG 管理，测试场景直接丢弃，不转发到控制台、不落日志文件
        stdio: 'ignore',
      });

      const pidPath = join(agentTmp, 'e2e-server.pid');
      writeFileSync(pidPath, String(serverProcess.pid));
    }
  } else {
    // ws 模式：服务与数据目录由 agent 用 make agent-e2e-dev / agent-e2e-stop 起停与控制，
    // e2e 只连接，不 spawn / 不 kill / 不清理。
    const serverAlreadyRunning = await checkServer(backendPort, 30);
    if (!serverAlreadyRunning) {
      throw new Error(
        `ws e2e 后端未就绪（127.0.0.1:${backendPort}）。e2e 不负责启停服务：` +
        `请在 ws 根执行 make agent-e2e-dev 后重跑。`,
      );
    }
  }

  const maxRetries = 30;
  for (let i = 0; i < maxRetries; i++) {
    try {
      // 完整链路验证：代理端口（playwright baseURL）经 vite preview 转发到后端
      const response = await fetch(`http://localhost:${port}/api/settings`);
      if (response.ok) {
        // 注册共享组根（幂等）并完成一次基线扫描（与各 spec setup 同一助手）
        await ensureSharedRootsFromBaseUrl(`http://localhost:${port}`);
        return;
      }
    } catch {
      // Server not ready yet
    }
    await new Promise((resolve) => setTimeout(resolve, 1000));
  }

  throw new Error(`Server failed to start on port ${port}`);
}

async function checkServer(port: number, retries: number): Promise<boolean> {
  for (let i = 0; i < retries; i++) {
    try {
      const response = await fetch(`http://localhost:${port}/api/settings`);
      if (response.ok) return true;
    } catch { /* server not up yet */ }
    await new Promise((r) => setTimeout(r, 500));
  }
  return false;
}

export { serverProcess };
