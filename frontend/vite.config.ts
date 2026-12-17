import { defineLauncherViteConfig } from '../launcher/vite/config';

// vite 方案实体在 launcher/vite/（配置工厂 + 方案说明），本文件只是引用壳：
// dev/preview、`/api` 代理等实质配置一律改 launcher/vite/config.ts，此处不动。
export default defineLauncherViteConfig({ frontendRoot: __dirname });
