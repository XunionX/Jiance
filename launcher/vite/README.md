# vite 方案

用 vite 承载前端的启动方案实体。后端始终是纯 API、不托管静态资源；本方案负责前端静态资源托管与 `/api` 代理。

## 接口

`config.ts` 导出配置工厂 `defineLauncherViteConfig({ frontendRoot })`：

- 参数 `frontendRoot`：前端目录绝对路径，返回配置中的 `@` 别名指向其下的 `src/`；
- 返回值：完整 vite 配置。

## 行为契约

- dev server 端口固定 5173。
- `/api` 代理到纯 API 后端：目标 `http://localhost:${JIANCE_BACKEND_PORT}`，dev server 与 preview 均配置。
- `JIANCE_BACKEND_PORT` 未设置时回退 `18081`。
