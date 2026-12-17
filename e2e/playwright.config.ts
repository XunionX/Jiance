/**
 * Copyright 2026 Arayuz
 * SPDX-License-Identifier: AGPL-3.0-only
 */

import { defineConfig } from '@playwright/test';
import { resolveE2eEnv } from './e2e-env';

// 端口解析前移到 config 加载期：ws 模式取 ws 根 .env 的 AGENT_VITE_PORT，容器模式取镜像
// ENV 的 JIANCE_PORT。不能依赖 globalSetup 写回 process.env——config 早于 globalSetup 加载，
// 否则 ws 模式会回落 18080（容器端口）。
const { port } = resolveE2eEnv();

export default defineConfig({
  testDir: './tests',
  fullyParallel: false,
  workers: 1,
  retries: 0,
  timeout: 30000,
  use: {
    baseURL: `http://localhost:${port}`,
    // 预设新手引导已读标记（jiance-onboarded=1），跳过首次访问自动弹出的 OnboardingTour 浮层，
    // 避免其遮罩拦截既有 e2e 的点击/滚轮 actionability。localStorage 在页面任何脚本执行前注入，
    // 保证首次渲染时标记已存在。origin 必须与 baseURL 一致——端口随运行环境变化（容器 18080 /
    // ws 为 AGENT_VITE_PORT），因此按解析出的端口内联生成，不能读固定 origin 的 storage-state.json。
    storageState: {
      cookies: [],
      origins: [
        {
          origin: `http://localhost:${port}`,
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