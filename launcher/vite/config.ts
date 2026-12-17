/**
 * Copyright 2026 Arayuz
 * SPDX-License-Identifier: AGPL-3.0-only
 */

import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';
import path from 'path';

/**
 * vite 方案配置工厂。
 *
 * 契约：
 * - dev server 端口固定 5173；
 * - `/api` 代理到纯 API 后端（dev server 与 preview 均配置），
 *   目标 `http://localhost:${JIANCE_BACKEND_PORT}`，未设置时回退 `18081`。
 */
export interface LauncherViteConfigOptions {
  /** 前端目录绝对路径，`@` 别名指向其下的 `src/`。 */
  frontendRoot: string;
}

export function defineLauncherViteConfig({ frontendRoot }: LauncherViteConfigOptions) {
  const backendPort = process.env.JIANCE_BACKEND_PORT || '18081';

  const apiProxy = {
    '/api': {
      target: `http://localhost:${backendPort}`,
      changeOrigin: true,
    },
  };

  return defineConfig({
    plugins: [react()],
    resolve: {
      alias: {
        '@': path.resolve(frontendRoot, './src'),
      },
    },
    server: {
      port: 5173,
      allowedHosts: true,
      proxy: apiProxy,
    },
    preview: {
      proxy: apiProxy,
    },
  });
}
