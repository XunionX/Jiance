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

## 上手指南（构建）

### 1. 环境准备

| 依赖 | 用途 | 获取方式 |
|---|---|---|
| Rust 工具链（`cargo`） | 后端编译 | `make init` 自动安装 |
| Node.js LTS + `pnpm` | 前端编译与打包 | `make init` 自动安装 |
| `make`、C 编译器（`cc`） | 构建脚本与原生依赖 | `make init` 自动安装 `build-essential` |
| `g++` | 链接 ONNX Runtime 预编译静态库 | 手动安装（Debian/Ubuntu：`apt-get install g++`） |
| Docker 或 Podman | 容器化运行 / E2E / Mihon 扩展构建 | `make init` 在无 Docker 时自动把 podman-static 安装到用户目录，并将 `docker` 软链到 podman |
| `zip`、`cargo-xwin`、Rust 目标平台 | 跨平台打包 | 见下文「构建与打包」 |

后端内置的 ONNX Runtime 以静态库链入，构建环境需要 glibc ≥ 2.38（如 Debian trixie 或更新）及同代 C++ 标准库开发文件。

首次初始化：

```sh
make init
```

该命令检查并安装缺失组件，安装前端依赖与 Playwright Chromium，安装 `addlicense`，设置 git hooks（`core.hooksPath = scripts/hooks`），并确保容器运行时可用。构建配置默认使用国内镜像，见[依赖镜像](#依赖镜像)。

### 2. 本地开发

```sh
make dev
```

同时启动后端（`http://127.0.0.1:18081`）与前端 Vite dev server（`http://127.0.0.1:5173`），浏览器访问 `http://127.0.0.1:5173`。开发数据落在 `~/.local/share/jiance-dev`，与正式运行环境隔离。前后端也可分开启动：`make dev-backend`、`make dev-frontend`。

独立类型检查：`pnpm --dir frontend typecheck`。

### 3. 构建与打包

```sh
make build
```

- 后端：`cd backend && cargo build --release`，产物为 `target/release/jiance`
- 前端：`cd frontend && pnpm build`（先执行 `tsc --noEmit`），产物为 `frontend/dist`

完整发布包：

```sh
make package
```

产物输出到 `release/`：前端压缩包、Linux 与 Windows 后端归档、Windows 桌面壳单 exe（`简册.exe`）。跨平台打包额外依赖：

```sh
apt-get install zip
cargo install cargo-xwin
rustup target add x86_64-unknown-linux-gnu x86_64-pc-windows-msvc
```

Mihon 扩展单独构建（不编译主程序）：

```sh
docker pull docker.io/beevelop/android:v2026.03.1
make package mihon                    # 本地开发：debug 签名
make package mihon MIHON_BUILD=release  # 正式发版：release 证书签名
```

debug 产物为 `clients/mihon/build/outputs/apk/debug/jiance-mihon-debug.apk`，release 产物为 `release/mihon/jiance-mihon-<插件版本>.apk`，详见 `clients/mihon/README.md`。

### 4. 容器化运行与测试

- 配置漫画库根目录：在仓库根 `.env` 中设置 `COMIC_ROOT=/path/to/comics`（模板见 `.env.example`）
- 启动：`make run`（构建镜像并启动容器 `localhost/jiance`，默认访问 `http://localhost:8080`，端口可用 `.env` 中的 `JIANCE_PORT` 覆盖）
- 停止：`make stop`
- 容器化 E2E：`make test`（先构建前端，再构建并运行 `jiance-e2e` 镜像中的全部用例）

### 5. 质量检查与清理

- 静态检查：`make lint`（后端 `cargo clippy -- -D warnings`、前端 ESLint 与 `tsc --noEmit`、`license-check`）
- 清理：`make clean`

Agent 开发相关命令（`make agent-dev` 等）仅在工作区内运行，见 `AGENTS.md`。更多细节见 `AGENTS.md` 与 `docs/README.md`。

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
