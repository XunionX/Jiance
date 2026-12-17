# Jiance（简册）

[![Version](https://img.shields.io/badge/version-1.0.0-blue.svg)](#)
[![License](https://img.shields.io/badge/license-AGPL--3.0--only-green.svg)](LICENSE)

本地优先的漫画阅读器（浏览器/服务器架构）：Rust + Axum 后端（SQLite）与 React 前端。

## 简介

简册（Jiance）是面向本地漫画库的自托管阅读工具：把漫画目录与压缩包扫描成书库，在浏览器里完成整理、浏览、阅读与辅助翻译，并可通过桌面壳或 Mihon 扩展接入。

- **书库管理**：扫描本地目录与压缩包（ZIP / RAR / 7z），自动建立卷与封面缩略图，支持卷移动 / 改名去重与失败卷重新索引
- **画廊浏览**：按类型 / 标签过滤与排序，封面网格分页与阅读进度管理
- **阅读器**：单页 / 双页 / 横向连页 / 行填充四种显示模式，支持缩放、自动播放、跨卷导航与阅读进度恢复
- **标签与设置**：按路径、括号等来源自动打标，手动标签管理，统一设置系统
- **自动翻译**：本地模型完成漫画文字检测 / 识别与日→中翻译，以译文图层覆盖显示
- **多端接入**：Web 浏览器、Windows 桌面壳（Tauri 2）、Mihon 0.20/0.21 Source 扩展
- **任务与监控**：后台任务调度、进度与日志监控

## 预览

### 书库

![书库预览](docs/images/gallery.png)

### 阅读器

![阅读器预览](docs/images/reader.png)

## 技术栈

| 层 | 技术 |
|---|---|
| 后端 | Rust 2021 / Axum 0.7 / SQLx 0.8 (SQLite) |
| 前端 | React 18 / Vite 5 / TypeScript strict / Zustand 4 / CSS Modules |
| Mihon 客户端 | Kotlin / Android（Mihon 0.20/0.21 Source 扩展，见 `clients/mihon/`） |
| 桌面 | Tauri 2（Windows 单 exe，见 `launcher/tauri/`） |
| E2E | Playwright（容器化，见 `e2e/`） |

## 开发与构建

- 本地开发：`make dev`（后端 18081 + 前端 5173）
- Agent 开发：`make agent-dev`（ws 内 28081+ / 6174+）
- 类型检查：`pnpm --dir frontend typecheck`
- 构建：`make build`
- 打包：`make package`（前端、后端与 Windows 桌面壳）
- Mihon 扩展：`make package mihon`（仅构建 Mihon，不会编译主程序；debug APK 输出到 `release/mihon/`，详见 `clients/mihon/README.md`）
- 容器化 E2E：`make test`
- 清理：`make clean`

更多细节见 `AGENTS.md` 与 `docs/README.md`。

## 依赖镜像

仓库内的构建与测试配置默认使用国内镜像拉取依赖：

| 依赖 | 默认镜像 | 位置 |
|---|---|---|
| 容器内 apt | 腾讯云 Debian 镜像 | `Containerfile`、`e2e/Containerfile`、`scripts/sandbox/Containerfile` |
| Rust crates | USTC 稀疏索引镜像 | `Containerfile`、`e2e/Containerfile` |
| npm / Playwright 二进制 | 腾讯云 npm 镜像、`registry.npmmirror.com` | `Containerfile`、`e2e/Containerfile`、`e2e/package-lock.json` |
| Mihon Gradle 依赖 | 优先阿里云 Maven 镜像，官方仓库兜底 | `clients/mihon/build.gradle.kts` |
| 翻译模型下载 | `https://hf-mirror.com` | `assets/models.default.toml` 的 `source_base` |

如需改用官方源，按上表位置替换为对应官方地址（模型源可改为 `https://huggingface.co`）。

## License

本项目采用 GNU Affero General Public License v3.0（AGPL-3.0），SPDX 标识 `AGPL-3.0-only`。完整许可文本见 [LICENSE](LICENSE)。

Copyright (C) 2026 Arayuz
