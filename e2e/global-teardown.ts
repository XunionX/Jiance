/**
 * Copyright 2026 Arayuz
 * SPDX-License-Identifier: AGPL-3.0-only
 */

import { readFileSync, unlinkSync, rmSync, existsSync } from 'fs';
import { join, resolve } from 'path';
import { removeIntegrityManifest } from './fixtures/data/integrity';
import { cleanupMaterializedGroups } from './fixtures/data/materialize';

export default async function globalTeardown() {
  // 容器模式：回收本次运行起的后端进程与容器内隔离数据目录（/tmp/jiance-e2e-data）。
  // ws 模式：服务与数据目录归 agent 管（agent-e2e-stop 决定停与清，默认保留便于追查），
  // teardown 不 kill、不删数据。
  if (process.env.JIANCE_E2E_MODE === 'container') {
    const agentTmp = resolve(__dirname, '..', '.agent-workspace', 'tmp');
    const pidPath = join(agentTmp, 'e2e-server.pid');

    if (existsSync(pidPath)) {
      const pid = parseInt(readFileSync(pidPath, 'utf-8').trim(), 10);
      try {
        process.kill(pid);
      } catch {
        // Process may already be dead
      }
      try { unlinkSync(pidPath); } catch { /* ignore */ }
    }

    // 整目录清理隔离数据目录（--data-dir 指向的目录）：db/jiance.db 及其 -wal/-shm
    // 伴生文件、thumbnails/ 全部在其中，一次 rm -rf 天然覆盖（容器内为 /tmp/jiance-e2e-data）。
    const dataDir = process.env.JIANCE_DATA_DIR || join(agentTmp, 'jiance-e2e-data');
    if (dataDir && existsSync(dataDir)) {
      try { rmSync(dataDir, { recursive: true }); } catch { /* ignore */ }
    }
  }

  // 回收运行时物化组区（仓库只读素材目录不受影响）
  cleanupMaterializedGroups();

  // 回收共享完整性清单（随运行期数据一起销毁，避免上次运行的清单残留）
  removeIntegrityManifest();
}
