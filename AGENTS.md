# Jiance（简册）— agent guidance

## 文字编写（顶级要求）

写任何文字前先问：这句有必要吗？不要为了强调，把同一段话复制到多个地方。

1. **会不会连带修改**：这里写的内容，是不是在复述或指向别处已经定义的东西？那边一改，这边是不是也得跟着改？会，就先别写；非提不可时只留一句指路，不搬内容。
2. **删了会不会缺**：去掉或简化这段，读者会不会漏掉必须知道的东西？不会，就删。
3. **该不该这里写**：这段说明是不是这里该负责的？不是，就放回它该在的地方。
4. **能分项就分项**：能用表格或列表罗列的，不写成一长串文字或整段散文。

## 角色适用范围

角色隔离的唯一详细规则见 `project-rules` §0；非 PM 状态不套用 PM 流程。

## 命令速查

| 用途 | 命令 |
|---|---|
| 本地开发（用户） | `make dev`（后端 18081 + 前端 5173，数据落 `~/.local/share/jiance-dev`） |
| 开发环境初始化 | `make init`（安装缺失组件、前端依赖、Playwright、addlicense；初始化容器运行：缺 docker 时把 podman 装到用户目录并软链 `docker` 到 podman） |
| Agent 开发 | `make agent-dev`（端口按 ws 名派生，数据落 ws 内 `.agent-workspace/`，仅 ws 内运行） |
| Agent 启动/停止/重置/状态 | `make agent-bootstrap`（幂等）/ `make agent-stop` / `make agent-reset` / `make agent-status` |
| 任务命名空间 | `make agent-ws-create NAME=<任务名>`（主工作区）/ `make agent-ws-status`；ws 内 `make agent-commit MSG_FILE=<路径>`（提交）；主工作区 `make agent-ws-merge NAME=<任务名> MSG_FILE=<路径>`（squash 并推送远端任务分支、创建/更新 PR，确认已合并后清理 workspace）/ `make agent-ws-clean NAME=<任务名>`；PM 流程内自动经 committer 提交（登记格式见 skill `task-commit`）；用户手动触发 `/ws-ckpt`（临时保存 / 手动提交）/ `/ws-merge`（建 PR，确认已合并后清理 workspace）/ `/ws-clean` / `/ws-commit`（非 PM 流程的普通提交） |
| Agent e2e 调试 | `make agent-e2e-dev` / `make agent-e2e-stop`（端口按 ws 名派生，数据落 ws 内 `.agent-workspace/e2e-data`；起停默认都清空，`KEEP=1` 保留）；起好后在 ws 的 `e2e/` 下 `npx playwright test tests/<模块>.spec.ts` |
| Agent 查询脚本沙箱 | 脚本写 OpenCode 临时目录的 `scripts/` 下，`make agent-script SCRIPT=<绝对路径>`（固定容器内执行，只读挂载当前工作区、输出到 OpenCode 临时目录 `out/`）；工具不足时改 `scripts/sandbox/Containerfile` 后 `make agent-sandbox-image` 重建 |
| 独立类型检查 | `pnpm --dir frontend typecheck` |
| 构建（前后端） | `make build` |
| 容器化 E2E | `make test`（端口 18080） |
| 清理产物 | `make clean` |

`agent-dev` / `agent-stop` / `agent-reset` / `agent-status` / `agent-bootstrap` 只能在 ws 内运行；`agent-ws-create` / `agent-ws-merge` / `agent-ws-clean` / `agent-ws-status` 在主工作区运行。启动 agent 服务前 `make agent-bootstrap`，跑完 `make agent-stop`（数据保留），跨 task 复用工作区 `make agent-reset`。

PM 专属工作流见 `.opencode/agents/product-manager.md` 与项目 skill `pm-workflow`（阶段文档与任务规范在其 `references/` 下按需读取）；静态检查见 `.opencode/agents/static-check.md`；e2e 规范见项目 skill `e2e`。

## 架构与文档导航

| 层 | 技术 | 入口 |
|---|---|---|
| 后端 | Rust 2021, Axum 0.7, SQLx 0.8 (SQLite), tracing | `backend/src/main.rs` |
| 前端 | React 18, Vite 5, TypeScript strict, Zustand 4, CSS Modules | `frontend/src/App.tsx` |
| Mihon 客户端 | Kotlin / Android（TachiyomiX 1.6 扩展工程） | `clients/mihon/` |
| E2E | Playwright（独立） | `e2e/playwright.config.ts` |

后端 crate 名 `jiance-backend`，binary 名 `jiance`；前端路径别名 `@/*` → `src/*`。后端是纯 API、不托管静态资源（前端由启动方案承载：`make dev` 用 vite dev server，`make run` / `make test` 用 vite preview；桌面壳见 `launcher/tauri/`）。后端 CLI 参数：`--port`（`JIANCE_PORT`，默认 8080）、`--host`（`JIANCE_HOST`，默认 0.0.0.0）、`--data-dir`（`JIANCE_DATA_DIR`）；数据目录默认值与隔离机制见 `project-rules` §4。

功能 → 设计文档（`docs/`，完整索引见 `docs/README.md`）：

| 功能 | 文档 |
|---|---|
| 卷管理 | `docs/卷管理.md` |
| 标签 | `docs/标签.md`、`docs/标签实现.md` |
| 画廊 | `docs/画廊.md`、`docs/画廊显示模式.md` |
| 阅读器 | `docs/阅读器.md` |
| 显示模式 | `docs/显示模式.md` |
| 自动播放 / 图片 | `docs/自动播放.md`、`docs/图片显示.md` |
| 设置系统 | `docs/设置系统.md` |
| 桌面特殊功能 | `docs/桌面特殊功能.md` |
| 数据库管理 | `docs/数据库管理.md` |
| 数据摆放 | `docs/数据摆放原则.md` |

## 原则性问题 / 易踩坑

- **新增模块 / 层 / 概念**：先按项目 skill `code-rules` §1.1 的四问判断，不重复展开。
- **模块间通讯**：按 `project-rules` §3.8 的显式接口与状态所有权规则执行。
- **Axum 0.7 路由参数用 `:id` 不是 `{id}`**——写错即静默 404。
- **所有 `useEffect` 发起的 API 请求必须走 `AbortController`**（信号链：组件 → store action → `client.ts` → `fetch(signal)`）；catch 块检查 `DOMException.name === 'AbortError'` 并提前 return。
- **测试专用成员不进业务代码**：只为测试存在的函数 / 方法 / 访问器 / 类型 / 常量搬进 `#[cfg(test)] mod tests`，搬不动的必须 `#[cfg(test)]` 门控且名字带 `test`（规范见项目 skill `test-cases`）。
- **迁移中禁止放一次性数据清空类 `UPDATE`**——迁移每次启动都执行，会被反复执行、清掉本该持久的数据。
- **SQL 注入点**：`volumes::list` / `get_neighbor` 用 `format!()` 拼接动态 SQL，`sort` / `root` 用户可控；`q` 仅做单引号转义。
- **EXIF Orientation 被忽略**：`into_dimensions()` 返回原始宽高，浏览器 `<img>` 自动旋转，后端布局计算与实际渲染宽高不一致。
- **`LabelItem` 的 JSON 键名是 `"type"`**（serde rename），不是 `"label_type"` 或 `"kind"`。
- **页序用 `natord` 自然排序**（`(1).jpg < (2).jpg < (10).jpg`）；Zip 内部条目不按此顺序。
- **缩略图路径**：`<data-dir>/thumbnails/<id>/<num>.jpg`（`num` 0-based）。
- **卷列表参数**：`page` 从 0 开始，`per_page` 最大 200、默认 24。
- **`request()` 错误解析**（`api/client.ts`）：后端非 2xx 时解析 `{"error":"..."}` 并以 `message` 抛 Error，前端 catch 直接显示 `e.message`。
- **设置值入口必须经 `sanitizeValues()`**（`api/types.ts`）清洗：select 越界回退默认值、number 越界钳位（见 `docs/设置系统.md`）。
- **SVG 图标统一收编**：图标统一定义在 `frontend/src/components/icons/`（具名导出，入口 `index.ts`），业务组件一律引用、不得内联 `<svg>`；新增图标 = 新增组件文件 + `index.ts` 导出。
- **数据隔离与提交禁令**见 `project-rules` §3 / §4。
