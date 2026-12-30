/**
 * Copyright 2026 Arayuz
 * SPDX-License-Identifier: AGPL-3.0-only
 */

import { defineConfig } from '@playwright/test';
import { resolveE2eEnv } from './e2e-env';

// 命名地址解析前移到 config 加载期（命名端口 agent-frontend，由 e2e-env 统一解析）。
// 不能依赖 globalSetup 写回 process.env——config 早于 globalSetup 加载。
const { frontendUrl } = resolveE2eEnv();

export default defineConfig({
  testDir: './tests',
  // 分片按用例级切分（同一 spec 文件的用例可落不同分片）；workers: 1 保持同分片内串行。
  fullyParallel: true,
  workers: 1,
  retries: 0,
  timeout: 30000,
  use: {
    baseURL: frontendUrl,
    // 预设新手引导已读标记（jiance-onboarded=1），跳过首次访问自动弹出的 OnboardingTour 浮层，
    // 避免其遮罩拦截既有 e2e 的点击/滚轮 actionability。localStorage 在页面任何脚本执行前注入，
    // 保证首次渲染时标记已存在。origin 必须与 baseURL 一致——命名地址随运行环境变化，
    // 因此按解析出的命名地址内联生成，不能读固定 origin 的 storage-state.json。
    storageState: {
      cookies: [],
      origins: [
        {
          origin: frontendUrl,
          localStorage: [{ name: 'jiance-onboarded', value: '1' }],
        },
      ],
    },
    trace: 'on-first-retry',
    screenshot: 'only-on-failure',
  },
  globalSetup: require.resolve('./global-setup'),
  globalTeardown: require.resolve('./global-teardown'),
});