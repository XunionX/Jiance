# launcher — 一体化启动方案

`launcher/` 集中所有一体化启动方案。后端始终是纯 API、不托管任何前端静态资源；前端静态资源与 `/api` 转发由启动方案承载。方案 = 技术载体，目录名即载体名，共两个：vite 与 tauri。

## 方案总览

| 方案 | 后端 + 前端承载 | `/api` 转发层 | 浏览器 | 适用场景 |
|---|---|---|---|---|
| vite | vite 托管前端（dev server / 构建产物 preview），纯 API 后端作为独立进程另行运行 | vite proxy | 用户自备浏览器访问 | 本地开发（HMR）及各类部署场景的通用承载 |
| tauri | Windows 单 exe：内嵌后端 + 内嵌前端，一并交付 | 自定义 URI 协议进程内回调（壳零监听），`/api` 出站转发后端 | 内嵌 webview（WebView2） | Windows 桌面单 exe |

## 目录

- `vite/`：vite 方案实体（配置工厂 + 方案说明）。详见 [vite/README.md](vite/README.md)。
- `tauri/`：tauri 方案实体（Windows 单 exe 壳）。模块说明见 `tauri/src/` 各文件头部 `//!` 注释。

## 约定

- 后端进程仅本机可访问，`/api` 由所在方案的转发层代理到后端端口。

## License

同项目根：AGPL-3.0（SPDX `AGPL-3.0-only`），完整文本见项目根 `LICENSE`。
