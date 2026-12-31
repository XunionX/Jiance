JIANCE_PORT ?= 8080

-include .env

# Mihon 构建模式：debug（本地开发，默认）/ release（正式发版，需签名凭据）
MIHON_BUILD ?= debug

# Mihon release 签名凭据：来自 .env 或进程环境；仅 release 模式的 package mihon 传给 build.sh，其余 recipe 不导出
unexport MIHON_KEYSTORE_PATH MIHON_KEYSTORE_PASSWORD MIHON_KEY_ALIAS MIHON_KEY_PASSWORD
ifneq ($(filter mihon,$(MAKECMDGOALS)),)
ifeq ($(MIHON_BUILD),release)
package: export MIHON_KEYSTORE_PATH := $(MIHON_KEYSTORE_PATH)
package: export MIHON_KEYSTORE_PASSWORD := $(MIHON_KEYSTORE_PASSWORD)
package: export MIHON_KEY_ALIAS := $(MIHON_KEY_ALIAS)
package: export MIHON_KEY_PASSWORD := $(MIHON_KEY_PASSWORD)
endif
endif

# ---- 打包配置 ----
PACKAGE_DIR := release
LINUX_TARGET := x86_64-unknown-linux-gnu
WINDOWS_TARGET := x86_64-pc-windows-msvc

# ---- 开发环境初始化 ----
init:
	@echo "=== 检查系统组件 ==="; \
	for cmd in cargo node pnpm cc make; do \
		if command -v $$cmd >/dev/null 2>&1; then echo "  [✓] $$cmd"; \
		else echo "  [✗] $$cmd"; missing="$$missing $$cmd"; fi; \
	done; \
	if [ -f frontend/node_modules/.bin/playwright ]; then echo "  [✓] playwright"; \
	else missing="$$missing playwright"; fi; \
	if [ -n "$$missing" ]; then \
		echo ""; \
		echo "  --- 安装缺失组件:$$missing ---"; \
		case "$$missing" in *cargo*) \
			echo "  >>> 安装 Rust 工具链 ..."; \
			curl --proto '=https' --tlsv1.2 -sSf https://sh.rustup.rs | sh -s -- -y; \
			. "$$HOME/.cargo/env" 2>/dev/null || true;; \
		esac; \
		case "$$missing" in *node*) \
			echo "  >>> 安装 nvm + Node.js LTS ..."; \
			curl -o- https://raw.githubusercontent.com/nvm-sh/nvm/v0.40.4/install.sh | bash; \
			. "$$HOME/.nvm/nvm.sh" 2>/dev/null; \
			nvm install --lts 2>/dev/null; \
			nvm alias default 'lts/*' 2>/dev/null;; \
		esac; \
		case "$$missing" in *pnpm*) \
			echo "  >>> 安装 pnpm ..."; \
			corepack enable && corepack prepare pnpm@latest --activate 2>&1 | sed 's/^/  /';; \
		esac; \
		case "$$missing" in *cc*|*make*) \
			echo "  >>> 安装 build-essential (gcc, make) ..."; \
			apt-get install -y build-essential 2>&1 | sed 's/^/  /';; \
		esac; \
	fi; \
	echo ""; \
	echo "=== 安装前端依赖 ==="; \
	cd frontend && pnpm install 2>&1 | sed 's/^/  /'; \
	echo ""; \
	echo "=== 安装 Playwright 浏览器 ==="; \
	if ! ls "$$HOME/.cache/ms-playwright" 2>/dev/null | grep -q chromium; then \
		npx playwright install --with-deps chromium 2>&1 | sed 's/^/  /'; \
	else \
		echo "  chromium 已安装"; \
	fi; \
	echo ""; \
	echo "=== 安装 addlicense ==="; \
	$(MAKE) -s -C $(CURDIR) tools-addlicense; \
	echo ""; \
	echo "=== 设置 git hooks ==="; \
	git config core.hooksPath scripts/hooks; \
	echo "  [✓] core.hooksPath = scripts/hooks"; \
	echo ""; \
	echo "=== 检查容器运行 ==="; \
	if command -v docker >/dev/null 2>&1; then \
		echo "  [✓] docker: $$(command -v docker)"; \
	elif command -v podman >/dev/null 2>&1; then \
		PODMAN_BIN="$$(command -v podman)"; \
		mkdir -p "$$HOME/.local/bin"; \
		ln -sf "$$PODMAN_BIN" "$$HOME/.local/bin/docker"; \
		echo "  [✓] podman: $$PODMAN_BIN"; \
		echo "  [✓] docker 软链到 podman: $$HOME/.local/bin/docker -> $$PODMAN_BIN"; \
	else \
		case "$$(uname -s)-$$(uname -m)" in \
			Linux-x86_64) PODMAN_ARCH="amd64";; \
			Linux-aarch64|Linux-arm64) PODMAN_ARCH="arm64";; \
			*) echo "  [✗] 当前平台不支持自动下载 podman，请手动安装 docker 后重试" >&2; exit 1;; \
		esac; \
		if ! curl -fsSL "https://github.com/mgoltzsche/podman-static/releases/latest/download/podman-linux-$${PODMAN_ARCH}.tar.gz" -o "$${TMPDIR:-/tmp}/podman-linux-$${PODMAN_ARCH}.tar.gz"; then \
			echo "  [✗] podman 下载失败" >&2; exit 1; \
		fi; \
		if ! tar -xzf "$${TMPDIR:-/tmp}/podman-linux-$${PODMAN_ARCH}.tar.gz" -C "$${TMPDIR:-/tmp}"; then \
			rm -f "$${TMPDIR:-/tmp}/podman-linux-$${PODMAN_ARCH}.tar.gz"; \
			echo "  [✗] podman 解压失败" >&2; exit 1; \
		fi; \
		PODMAN_SRC="$${TMPDIR:-/tmp}/podman-linux-$${PODMAN_ARCH}"; \
		mkdir -p "$$HOME/.local"; \
		cp -a "$$PODMAN_SRC/usr/local/." "$$HOME/.local/"; \
		rm -rf "$${TMPDIR:-/tmp}/podman-linux-$${PODMAN_ARCH}.tar.gz" "$${TMPDIR:-/tmp}/podman-linux-$${PODMAN_ARCH}"; \
		ln -sf "$$HOME/.local/bin/podman" "$$HOME/.local/bin/docker"; \
		echo "  [✓] podman 已安装到用户目录: $$HOME/.local/bin/podman"; \
		echo "  [✓] docker 软链到 podman: $$HOME/.local/bin/docker -> $$HOME/.local/bin/podman"; \
	fi; \
	echo ""; \
	echo "=== 初始化完成 ==="; \
	if ! command -v cargo >/dev/null 2>&1 && command -v rustc >/dev/null 2>&1; then \
		echo "  提示: 执行 source \$$HOME/.cargo/env 使 cargo 可用"; \
	fi; \
	if ! command -v node >/dev/null 2>&1 && [ -f "$$HOME/.nvm/nvm.sh" ]; then \
		echo "  提示: 执行 source \$$HOME/.nvm/nvm.sh 使 node/nvm 可用"; \
	fi

# ---- 用户 dev 环境（与正式 8080 / agent 28081+ / test 18080 完全错开）----
DEV_PORT ?= 18081
# dev 数据目录不再单独配置：由构建参数 JIANCE_APP_NAME=jiance-dev 派生
# （默认数据目录 = 系统数据目录 + 项目名 = ~/.local/share/jiance-dev）

# ---- agent 专用环境（与用户 make dev 完全错开：端口、数据目录、静态目录）----
# 数据目录仅存在于 workspace 内：.agent-workspaces/<NAME>/.agent-workspace/
# （agent-envcheck 强制 agent 命令只能在 workspace 内运行，并硬校验数据目录位于 ws 根之下）
# ws 名派生端口（唯一实现）：ws 名 = ws 根目录名；slot = int(sha256(ws 名) 前 8 位十六进制字符, 16) % 50；
# 返回 "后端端口 前端端口"（agent-backend = 28081 + slot，agent-frontend = 6174 + slot；同名恒定，异名不同）
AGENT_DERIVED_PORTS = $(shell h=$$(printf '%s' '$(1)' | sha256sum | cut -c1-8); s=$$((0x$$h % 50)); echo $$((28081 + s)) $$((6174 + s)))
AGENT_WS_NAME := $(notdir $(CURDIR))
AGENT_PORTS := $(call AGENT_DERIVED_PORTS,$(AGENT_WS_NAME))
AGENT_PORT := $(word 1,$(AGENT_PORTS))
AGENT_VITE_PORT := $(word 2,$(AGENT_PORTS))
# 命名端口映射（唯一声明处；名字全局固定，值由 ws 名派生）；启动输出从此解析
AGENT_NAMED_PORTS := agent-backend=$(AGENT_PORT) agent-frontend=$(AGENT_VITE_PORT)
AGENT_WS := $(CURDIR)/.agent-workspace
AGENT_LIBS := $(AGENT_WS)/libraries
AGENT_LOGS := $(AGENT_WS)/logs
AGENT_STATIC := $(AGENT_WS)/static
# agent e2e 调试专用数据目录：ws 内另开，与手工调试的 AGENT_WS 物理分离；
# 端口按 ws 名派生（AGENT_PORT / AGENT_VITE_PORT），不新增端口
AGENT_E2E_WS := $(CURDIR)/.agent-workspace/e2e-data
AGENT_E2E_LOGS := $(AGENT_E2E_WS)/logs
# agent-e2e-* 的保留开关：与 agent-ws-* 一致，默认起停都清空 e2e-data；KEEP=1 才保留
# 显式置空以屏蔽环境中同名变量被 make 继承（命令行传入的变量优先级更高，不受影响）
KEEP :=
# 数据目录 = --data-dir $(AGENT_WS)：db/jiance.db 与 thumbnails/ 均由后端从数据目录派生
# db/ 与 thumbnails/ 由后端 ensure_dirs 自建（见 backend/src/config.rs）

# ---- agent 代码级隔离 workspace（git worktree，每个任务一个）----
# ws 端口按 ws 名派生（AGENT_DERIVED_PORTS），不探测、不写 ws .env
AGENT_WS_DIR := .agent-workspaces
# agent-ws-* 命令参数：必须由命令行传入（如 make agent-ws-create NAME=xxx）。
# 此处显式置空以屏蔽环境中同名变量（如 NAME=Workbench 等）被 make 继承导致误判。
# 命令行传入的变量优先级高于 Makefile 定义，不受影响。
NAME :=
MSG_FILE :=
SCRIPT :=

.PHONY: init dev dev-backend dev-frontend build test lint clean run stop \
        agent-dev agent-stop agent-reset agent-status agent-bootstrap agent-envcheck \
        agent-e2e-dev agent-e2e-stop package mihon \
        license license-check tools-addlicense \
        agent-ws-create agent-commit agent-ws-merge agent-ws-clean agent-ws-status \
        agent-script agent-sandbox-image

dev-backend:
	@echo "dev 后端 → http://127.0.0.1:$(DEV_PORT)（数据: ~/.local/share/jiance-dev，由项目名 jiance-dev 派生，与正式环境隔离）"
	cd backend && RUST_LOG=debug JIANCE_APP_NAME=jiance-dev cargo run -- --port $(DEV_PORT)

dev-frontend:
	cd frontend && JIANCE_BACKEND_PORT=$(DEV_PORT) pnpm dev

dev:
	$(MAKE) -j2 dev-backend dev-frontend

# ---- agent 命令（详情见 skill project-rules §4）----
# agent 命令只能在 workspace 内运行：数据目录 .agent-workspace/ 属于 ws 根，
# 项目根不保留 agent 数据目录。判断依据：CURDIR 位于 .agent-workspaces/<NAME>/ 下。
# 同时硬校验数据目录 AGENT_WS 必须位于当前 ws 根（CURDIR）之下：
#   - 防命令行变量覆盖（如 make AGENT_WS=/elsewhere agent-dev）：AGENT_WS 默认定义为
#     $(CURDIR)/.agent-workspace，覆盖为越界绝对路径时前缀不匹配即拒绝；
#   - 防含 .. 段路径绕过前缀检查（如 AGENT_WS=$(CURDIR)/../x）：路径中不允许出现 /../ 段。
# 字符串级校验对所有依赖 agent-envcheck 的命令生效（agent-dev/stop/reset/status/bootstrap）；
# agent-bootstrap 另有物理路径（realpath）校验兜底符号链接场景。
agent-envcheck:
	@case "$(CURDIR)" in */.agent-workspaces/*) ;; *) echo "错误: agent 命令只能在 workspace 内运行（make agent-ws-create NAME=<任务名> 创建，再进入 .agent-workspaces/<NAME>/ 执行）" >&2; exit 1;; esac; \
	case "$(AGENT_WS)/" in "$(CURDIR)/"*) ;; *) echo "错误: 数据目录 $(AGENT_WS) 不在当前 workspace 根（$(CURDIR)）之下，拒绝执行 agent 命令（AGENT_WS 由 Makefile 定义为 ws 根下 .agent-workspace/，请勿通过命令行覆盖）" >&2; exit 1;; esac; \
	case "/$(AGENT_WS)/" in *"/../"*) echo "错误: 数据目录 $(AGENT_WS) 含 .. 段，拒绝执行 agent 命令" >&2; exit 1;; esac

agent-bootstrap: agent-envcheck
	@mkdir -p $(AGENT_WS)/db $(AGENT_LIBS) $(AGENT_LOGS) $(AGENT_STATIC)
	@AGENT_WS_PHYS=$$(cd "$(AGENT_WS)" && pwd -P); WS_ROOT_PHYS=$$(cd "$(CURDIR)" && pwd -P); \
	case "$$AGENT_WS_PHYS/" in "$$WS_ROOT_PHYS/"*) ;; *) echo "错误: 数据目录 $(AGENT_WS)（物理路径 $$AGENT_WS_PHYS）不在当前 workspace 根（$$WS_ROOT_PHYS）之下，拒绝启动（AGENT_WS 不得通过命令行覆盖指向 ws 外）" >&2; exit 1;; esac

agent-status: agent-envcheck
	@echo "agent workspace: $(AGENT_WS)"
	@echo "backend port   : $(AGENT_PORT)"
	@echo "frontend port  : $(AGENT_VITE_PORT)"
	@if [ -f $(AGENT_LOGS)/backend.pid ] && kill -0 $$(cat $(AGENT_LOGS)/backend.pid) 2>/dev/null; then echo "agent backend  : running (pid $$(cat $(AGENT_LOGS)/backend.pid))"; else echo "agent backend  : not running"; fi
	@if [ -f $(AGENT_LOGS)/frontend.pid ] && kill -0 $$(cat $(AGENT_LOGS)/frontend.pid) 2>/dev/null; then echo "agent frontend : running (pid $$(cat $(AGENT_LOGS)/frontend.pid))"; else echo "agent frontend : not running"; fi

agent-dev: agent-bootstrap
	@if bash -c 'exec 3<>/dev/tcp/127.0.0.1/$(AGENT_PORT)' 2>/dev/null; then echo "错误: 后端端口 $(AGENT_PORT) 已被占用（可能是残留进程），先 make agent-stop 或结束占用该端口的进程" >&2; exit 1; fi
	@if bash -c 'exec 3<>/dev/tcp/127.0.0.1/$(AGENT_VITE_PORT)' 2>/dev/null; then echo "错误: 前端端口 $(AGENT_VITE_PORT) 已被占用（可能是残留进程），先 make agent-stop 或结束占用该端口的进程" >&2; exit 1; fi
	@bash -c 'JIANCE_PORT=$(AGENT_PORT) JIANCE_DATA_DIR=$(AGENT_WS) setsid nohup cargo run --manifest-path backend/Cargo.toml -- --port $(AGENT_PORT) --data-dir $(AGENT_WS) </dev/null >$(AGENT_LOGS)/backend.log 2>&1 & disown; echo $$! > $(AGENT_LOGS)/backend.pid'
	@echo "agent backend pid: $$(cat $(AGENT_LOGS)/backend.pid 2>/dev/null || echo '?')"
	@bash -c 'JIANCE_BACKEND_PORT=$(AGENT_PORT) setsid nohup pnpm -C frontend exec vite --port $(AGENT_VITE_PORT) --strictPort --host 127.0.0.1 </dev/null >$(AGENT_LOGS)/frontend.log 2>&1 & disown; echo $$! > $(AGENT_LOGS)/frontend.pid'
	# ↑ pnpm -C frontend 切换到 frontend 目录跑 vite
	@echo "agent frontend pid: $$(cat $(AGENT_LOGS)/frontend.pid 2>/dev/null || echo '?')"
	@sleep 1
	@echo ""
	@for kv in $(AGENT_NAMED_PORTS); do echo "$${kv%%=*} → http://127.0.0.1:$${kv#*=}"; done
	@echo "所有数据在: $(AGENT_WS)  (git ignored)"
	@echo "查看日志:  tail -f $(AGENT_LOGS)/backend.log"
	@echo "停止服务:  make agent-stop"

agent-stop: agent-envcheck
	@if [ -f $(AGENT_LOGS)/backend.pid ]; then kill $$(cat $(AGENT_LOGS)/backend.pid) 2>/dev/null || true; rm -f $(AGENT_LOGS)/backend.pid; fi
	@if [ -f $(AGENT_LOGS)/frontend.pid ]; then kill $$(cat $(AGENT_LOGS)/frontend.pid) 2>/dev/null || true; rm -f $(AGENT_LOGS)/frontend.pid; fi
	@-pkill -f "jiance.*--port $(AGENT_PORT)" 2>/dev/null || true
	@-pkill -f "vite.*--port $(AGENT_VITE_PORT)" 2>/dev/null || true
	@echo "agent 进程已停止（数据保留）"

agent-reset: agent-envcheck
	rm -rf $(AGENT_WS)
	@echo "已清空 $(AGENT_WS)，下次 agent-dev 会自动重建"

# ---- agent e2e 调试环境（ws 内起停由 agent 控制，e2e 只连接）----
#   端口按 ws 名派生；数据目录另开为 AGENT_E2E_WS，与手工调试数据分离
#   make agent-e2e-dev           起 ws 栈（后端 --data-dir e2e-data + vite）；启动前清空 e2e-data
#   make agent-e2e-dev KEEP=1    保留上一轮 e2e-data（续用 / 追查）后启动
#   make agent-e2e-stop          停栈并清空 e2e-data（默认）
#   make agent-e2e-stop KEEP=1   停栈但保留 e2e-data
agent-e2e-dev: agent-envcheck
	@case "$(AGENT_E2E_WS)/" in "$(CURDIR)/"*) ;; *) echo "错误: e2e 数据目录 $(AGENT_E2E_WS) 不在当前 workspace 根（$(CURDIR)）之下，拒绝执行（AGENT_E2E_WS 由 Makefile 定义，请勿通过命令行覆盖）" >&2; exit 1;; esac; \
	case "/$(AGENT_E2E_WS)/" in *"/../"*) echo "错误: e2e 数据目录 $(AGENT_E2E_WS) 含 .. 段，拒绝执行" >&2; exit 1;; esac
	@if [ -f $(AGENT_LOGS)/backend.pid ] && kill -0 $$(cat $(AGENT_LOGS)/backend.pid) 2>/dev/null; then echo "错误: agent-dev 正在运行并占用 ws 端口 $(AGENT_PORT)；e2e 与 agent-dev 共用 ws 端口，请先 make agent-stop" >&2; exit 1; fi
	@if [ -f $(AGENT_E2E_LOGS)/backend.pid ] && kill -0 $$(cat $(AGENT_E2E_LOGS)/backend.pid) 2>/dev/null; then echo "错误: agent-e2e 已在运行，先 make agent-e2e-stop" >&2; exit 1; fi
	@if bash -c 'exec 3<>/dev/tcp/127.0.0.1/$(AGENT_PORT)' 2>/dev/null; then echo "错误: 后端端口 $(AGENT_PORT) 已被占用（可能是残留进程），先 make agent-e2e-stop 或 make agent-stop" >&2; exit 1; fi
	@if bash -c 'exec 3<>/dev/tcp/127.0.0.1/$(AGENT_VITE_PORT)' 2>/dev/null; then echo "错误: 前端端口 $(AGENT_VITE_PORT) 已被占用（可能是残留进程），先 make agent-e2e-stop 或 make agent-stop" >&2; exit 1; fi
	@if [ "$(KEEP)" = "1" ]; then echo "保留上一轮 e2e 数据（KEEP=1）：$(AGENT_E2E_WS)"; else rm -rf $(AGENT_E2E_WS); echo "已清空 e2e 数据：$(AGENT_E2E_WS)（默认；保留用 KEEP=1）"; fi
	@mkdir -p $(AGENT_E2E_LOGS)
	@if [ ! -x $(CURDIR)/e2e/node_modules/.bin/playwright ]; then echo "=== 安装 e2e 依赖（首次，npm ci）==="; npm --prefix "$(CURDIR)/e2e" ci || exit 1; fi
	@bash -c 'JIANCE_PORT=$(AGENT_PORT) JIANCE_DATA_DIR=$(AGENT_E2E_WS) setsid nohup cargo run --manifest-path backend/Cargo.toml -- --port $(AGENT_PORT) --data-dir $(AGENT_E2E_WS) </dev/null >$(AGENT_E2E_LOGS)/backend.log 2>&1 & disown; echo $$! > $(AGENT_E2E_LOGS)/backend.pid'
	@bash -c 'JIANCE_BACKEND_PORT=$(AGENT_PORT) setsid nohup pnpm -C frontend exec vite --port $(AGENT_VITE_PORT) --strictPort --host 127.0.0.1 </dev/null >$(AGENT_E2E_LOGS)/frontend.log 2>&1 & disown; echo $$! > $(AGENT_E2E_LOGS)/frontend.pid'
	@sleep 1
	@echo ""
	@for kv in $(AGENT_NAMED_PORTS); do name=$${kv%%=*}; port=$${kv#*=}; if [ "$$name" = "agent-backend" ]; then echo "$$name → http://127.0.0.1:$$port  (--data-dir $(AGENT_E2E_WS))"; else echo "$$name → http://127.0.0.1:$$port"; fi; done
	@echo "跑用例：  cd $(CURDIR)/e2e && npx playwright test tests/<模块>.spec.ts"
	@echo "停止：    make agent-e2e-stop（默认清空数据；KEEP=1 保留）"
	@echo "日志：    $(AGENT_E2E_LOGS)/backend.log / frontend.log"

agent-e2e-stop: agent-envcheck
	@if [ -f $(AGENT_E2E_LOGS)/backend.pid ]; then pid=$$(cat $(AGENT_E2E_LOGS)/backend.pid); kill -- -$$pid 2>/dev/null || kill $$pid 2>/dev/null || true; rm -f $(AGENT_E2E_LOGS)/backend.pid; fi
	@if [ -f $(AGENT_E2E_LOGS)/frontend.pid ]; then pid=$$(cat $(AGENT_E2E_LOGS)/frontend.pid); kill -- -$$pid 2>/dev/null || kill $$pid 2>/dev/null || true; rm -f $(AGENT_E2E_LOGS)/frontend.pid; fi
	@if [ "$(KEEP)" = "1" ]; then echo "e2e 进程已停止，数据保留：$(AGENT_E2E_WS)（KEEP=1）"; else rm -rf $(AGENT_E2E_WS); echo "e2e 进程已停止，数据已清空：$(AGENT_E2E_WS)（默认；保留用 KEEP=1）"; fi

# ---- agent 代码级隔离 workspace 命令（详情见 skill project-rules §4.4）----
agent-ws-create:
	@bash -c '\
	if [ -z "$(NAME)" ]; then \
		echo "用法: make agent-ws-create NAME=<任务名>" >&2; \
		exit 1; \
	fi; \
	if [ -d "$(AGENT_WS_DIR)/$(NAME)" ]; then \
		echo "错误: workspace $(NAME) 已存在" >&2; \
		exit 1; \
	fi; \
	git worktree add -b task/$(NAME) $(AGENT_WS_DIR)/$(NAME) HEAD || exit 1; \
	mkdir -p "$(AGENT_WS_DIR)"; \
	WS_PORTS="$(call AGENT_DERIVED_PORTS,$(NAME))"; \
	WS_BACKEND_PORT="$${WS_PORTS%% *}"; \
	WS_FRONTEND_PORT="$${WS_PORTS##* }"; \
	echo "=== 在 ws 内安装前端依赖（pnpm install）==="; \
	if ! pnpm -C $(AGENT_WS_DIR)/$(NAME)/frontend install; then \
		echo "错误: ws 内前端依赖安装失败（pnpm install）" >&2; \
		git worktree remove --force $(AGENT_WS_DIR)/$(NAME); \
		git branch -D task/$(NAME) 2>/dev/null; \
		exit 1; \
	fi; \
	echo "前端依赖已安装"; \
	: "复制 gitignored 工具（tools/）：git worktree 只含已跟踪文件，gitignored 的 tools/（如 addlicense）不会随 ws 创建进入，需从主工作区复制，主工作区缺失则报错回滚"; \
	echo "=== 复制 gitignored 工具到 ws ==="; \
	if [ -d tools ]; then \
		cp -r tools $(AGENT_WS_DIR)/$(NAME)/tools; \
		echo "tools/ 已复制到 ws"; \
	else \
		echo "错误: 主工作区 tools/ 缺失，无法复制 gitignored 工具" >&2; \
		git worktree remove --force $(AGENT_WS_DIR)/$(NAME); \
		git branch -D task/$(NAME) 2>/dev/null; \
		exit 1; \
	fi; \
	echo "workspace  : $(CURDIR)/$(AGENT_WS_DIR)/$(NAME)"; \
	echo "分支       : task/$(NAME)"; \
	echo "后端端口   : $$WS_BACKEND_PORT"; \
	echo "前端端口   : $$WS_FRONTEND_PORT"; \
	echo "数据目录   : .agent-workspace/ 自动跟随 worktree 根（后端 --data-dir 显式指向，随 ws 隔离，无需额外处理）"; \
	echo "进入 $(CURDIR)/$(AGENT_WS_DIR)/$(NAME) 后可直接执行 make agent-dev / agent-commit 等（agent 命令在 ws 内直跑）"'

# agent-commit: 提交当前目录全部改动（有工作区在 ws 内执行提交当前 ws，无工作区在主工作区执行直接提交当前目录；无 NAME 参数，不依赖 agent-envcheck）
MSG_ABS := $(abspath $(MSG_FILE))
agent-commit:
	@bash -c '\
	if [ -z "$(MSG_FILE)" ]; then \
		echo "用法: make agent-commit MSG_FILE=<信息文件路径>" >&2; \
		exit 1; \
	fi; \
	if [ ! -f "$(MSG_ABS)" ]; then \
		echo "错误: 信息文件不存在: $(MSG_ABS)" >&2; \
		exit 1; \
	fi; \
	if [ ! -s "$(MSG_ABS)" ]; then \
		echo "错误: 信息文件为空: $(MSG_ABS)" >&2; \
		exit 1; \
	fi; \
	git add -A && \
	git commit -F "$(MSG_ABS)" && \
	rm -f "$(MSG_ABS)" && \
	echo "已提交: $$(git log -1 --format="%h %s")"'

# agent-ws-merge: 两阶段（按 PR 状态自动判别）；本命令在主工作区执行（CWD = 主工作区根，保留 NAME/MSG_FILE 参数，不依赖 agent-envcheck）。
#   前置校验: NAME/ws 存在、分支 task/<NAME> 存在、gh 可用且已登录、git fetch origin main，
#   再查询已有 PR 状态（gh pr list --head task/<NAME> --state all：GitHub 合并后虽自动删除远端分支，但 PR 记录仍保留 head 分支名与状态）：
#     MERGED → 清理阶段；OPEN / NONE → 建 PR 阶段；CLOSED → 报错（请决定重新处理或执行 /ws-clean）；其他 → 报错。
#   清理阶段（PR 已合并；不需要 MSG_FILE，传入也不校验）:
#     主工作区非 main 时要求工作区干净并切回 main；校验无 MERGE_HEAD；git merge --ff-only origin/main 同步本地 main；
#     远端分支存在则 git push origin --delete，不存在（退出码 2，GitHub 合并后已自动删除）则跳过；
#     git worktree remove --force 移除 ws；git branch -d/-D 删除本地分支；
#     MSG_FILE 非空且文件存在时顺带删除该临时文件；输出清理摘要，exit 0。
#   建 PR 阶段（OPEN / NONE；校验 MSG_FILE 非空、存在、非空）:
#     MSG_FILE 相对主工作区根解析，经 $(abspath) 绝对化为 MSG_ABS 后用于 PR 标题/正文（修复相对路径解析错位）。
#   分支A（ws 内合并主干进行中，ws 内存在 MERGE_HEAD，且已无未解决冲突）:
#     校验 git -C ws ls-files -u；仍有未解决冲突 → 报错列出冲突文件并 exit 1（状态保留）；
#     已解决 → git -C ws commit -m "merge: main" 完成 ws 内合并提交
#     （正常流程中该合并提交由 /ws-ckpt 在 MERGE_HEAD 下自然创建，本分支为配方兜底），随后落入推送步骤。
#   分支B（新合并，ws 内无 MERGE_HEAD）:
#     校验有可合并提交（origin/main..task/$(NAME)）、ws 工作区干净后，先在 ws 内 git -C ws merge origin/main -m "merge: main"
#     将远端主干合并进 task 分支；成功 → 落入推送步骤；
#     冲突 → ws 内 MERGE_HEAD 状态自然保留，报错列出冲突文件，exit 1（不清理，ws/分支保留）。
#   推送步骤（两分支共用，顺序落入）:
#     git -C ws push -u origin task/$(NAME)（失败报错退出）。
#   PR: OPEN → 用 MSG 首行为标题、其余行为正文（--body-file 临时文件）执行 gh pr edit 更新已有 PR，不重复创建；NONE → 以 MSG 首行为标题、其余行为正文（--body-file 临时文件）执行 gh pr create --base main --head task/$(NAME)。
#   成功: PR 创建/更新后删除 MSG 临时文件（失败保留现场），输出 PR URL 并提示到 GitHub 用 Squash and merge 合并、
#         合并完成后在 /ws-merge 确认以继续清理。
#   建 PR 阶段不更新本地 main、不移除 worktree、不删除分支。
agent-ws-merge:
	@bash -c '\
	if [ -z "$(NAME)" ] || [ ! -d "$(AGENT_WS_DIR)/$(NAME)" ]; then \
		echo "错误: workspace $(NAME) 不存在（用法: 在主工作区执行: make agent-ws-merge NAME=<任务名> MSG_FILE=<信息文件路径>，MSG_FILE 相对主工作区根）" >&2; \
		exit 1; \
	fi; \
	if ! git rev-parse --verify -q "task/$(NAME)" >/dev/null 2>&1; then \
		echo "错误: 分支 task/$(NAME) 不存在" >&2; \
		exit 1; \
	fi; \
	if ! command -v gh >/dev/null 2>&1; then \
		echo "错误: 未找到 gh CLI，请安装 GitHub CLI（gh）后重试" >&2; \
		exit 1; \
	fi; \
	if ! gh auth status >/dev/null 2>&1; then \
		echo "错误: gh 未登录，请先执行 gh auth login" >&2; \
		exit 1; \
	fi; \
	if ! git fetch origin main; then \
		echo "错误: git fetch origin main 失败" >&2; \
		exit 1; \
	fi; \
	PR_STATE="NONE"; \
	PR_URL=""; \
	if ! PR_INFO=$$(gh pr list --head "task/$(NAME)" --state all --limit 1 --json state,mergedAt,url --jq ".[0] | select(. != null) | \"\(.state)|\\(.mergedAt != null)|\\(.url)\""); then \
		echo "错误: 查询 PR 状态失败（task/$(NAME)）" >&2; \
		exit 1; \
	fi; \
	if [ -n "$$PR_INFO" ]; then \
		PR_API_STATE=$$(printf "%s" "$$PR_INFO" | cut -d"|" -f1); \
		PR_MERGED=$$(printf "%s" "$$PR_INFO" | cut -d"|" -f2); \
		PR_URL=$$(printf "%s" "$$PR_INFO" | cut -d"|" -f3); \
		if [ "$$PR_MERGED" = "true" ]; then \
			PR_STATE="MERGED"; \
		elif [ "$$PR_API_STATE" = "OPEN" ] || [ "$$PR_API_STATE" = "open" ]; then \
			PR_STATE="OPEN"; \
		else \
			PR_STATE="CLOSED"; \
		fi; \
	fi; \
	if [ "$$PR_STATE" = "MERGED" ]; then \
		CURRENT_BRANCH=$$(git symbolic-ref -q --short HEAD); \
		if [ "$$CURRENT_BRANCH" != "main" ]; then \
			if [ -n "$$(git status --porcelain)" ]; then \
				echo "错误: 主工作区有未提交改动，无法切回 main（当前分支: $${CURRENT_BRANCH:-detached}）" >&2; \
				exit 1; \
			fi; \
			if ! git checkout main; then \
				echo "错误: 主工作区切回 main 失败（当前分支: $${CURRENT_BRANCH:-detached}）" >&2; \
				exit 1; \
			fi; \
			echo "主工作区已切回 main"; \
		fi; \
		if git rev-parse -q --verify MERGE_HEAD >/dev/null 2>&1; then \
			echo "错误: 主工作区存在进行中的合并（MERGE_HEAD），请先处理后再执行清理" >&2; \
			exit 1; \
		fi; \
		if ! git merge --ff-only origin/main; then \
			echo "错误: 本地 main 无法快进到 origin/main（可能存在本地未推送提交或工作区改动）" >&2; \
			exit 1; \
		fi; \
		LS_REMOTE_RC=0; \
		git ls-remote --exit-code --heads origin "task/$(NAME)" >/dev/null 2>&1 || LS_REMOTE_RC=$$?; \
		if [ "$$LS_REMOTE_RC" -eq 0 ]; then \
			if ! git push origin --delete "task/$(NAME)"; then \
				echo "错误: 删除远端分支 task/$(NAME) 失败" >&2; \
				exit 1; \
			fi; \
			REMOTE_BRANCH_MSG="远端分支 task/$(NAME) 已删除"; \
		elif [ "$$LS_REMOTE_RC" -eq 2 ]; then \
			REMOTE_BRANCH_MSG="远端分支 task/$(NAME) 不存在（GitHub 合并后已自动删除），已跳过删除"; \
		else \
			echo "错误: 查询远端分支 task/$(NAME) 失败（git ls-remote 退出码 $$LS_REMOTE_RC）" >&2; \
			exit 1; \
		fi; \
		if ! git worktree remove --force $(AGENT_WS_DIR)/$(NAME); then \
			echo "错误: 移除 worktree $(AGENT_WS_DIR)/$(NAME) 失败" >&2; \
			exit 1; \
		fi; \
		if ! { git branch -d "task/$(NAME)" 2>/dev/null || git branch -D "task/$(NAME)"; }; then \
			echo "错误: 删除本地分支 task/$(NAME) 失败" >&2; \
			exit 1; \
		fi; \
		if [ -n "$(MSG_FILE)" ] && [ -f "$(MSG_ABS)" ]; then \
			rm -f "$(MSG_ABS)"; \
		fi; \
		echo "清理完成:"; \
		echo "  本地 main 已同步到 origin/main（当前提交: $$(git log -1 --format="%h %s")）"; \
		echo "  $$REMOTE_BRANCH_MSG"; \
		echo "  worktree $(AGENT_WS_DIR)/$(NAME) 已移除，本地分支 task/$(NAME) 已删除"; \
		exit 0; \
	fi; \
	if [ "$$PR_STATE" != "OPEN" ] && [ "$$PR_STATE" != "NONE" ]; then \
		if [ "$$PR_STATE" = "CLOSED" ]; then \
			echo "错误: 该任务 PR 已关闭但未合并（$$PR_URL），请决定重新处理或执行 /ws-clean" >&2; \
		else \
			echo "错误: 未知 PR 状态: $$PR_STATE（$$PR_URL）" >&2; \
		fi; \
		exit 1; \
	fi; \
	if [ -z "$(MSG_FILE)" ]; then \
		echo "用法: 在主工作区执行: make agent-ws-merge NAME=<任务名> MSG_FILE=<信息文件路径>，MSG_FILE 相对主工作区根" >&2; \
		exit 1; \
	fi; \
	if [ ! -f "$(MSG_ABS)" ]; then \
		echo "错误: 信息文件不存在: $(MSG_ABS)" >&2; \
		exit 1; \
	fi; \
	if [ ! -s "$(MSG_ABS)" ]; then \
		echo "错误: 信息文件为空: $(MSG_ABS)" >&2; \
		exit 1; \
	fi; \
	if git -C $(AGENT_WS_DIR)/$(NAME) rev-parse -q --verify MERGE_HEAD >/dev/null 2>&1; then \
		if [ -n "$$(git -C $(AGENT_WS_DIR)/$(NAME) ls-files -u)" ]; then \
			echo "错误: ws 内合并主干进行中但仍有未解决冲突:" >&2; \
			git -C $(AGENT_WS_DIR)/$(NAME) status --porcelain | grep -E "^(UU|AA|DD|AU|UA|DU|UD)" | sed "s/^/  /" >&2; \
			echo "请先在 ws 内解决冲突（executor 编辑冲突文件后正常 make agent-commit 完成合并提交），再重新执行 make agent-ws-merge NAME=$(NAME) MSG_FILE=<信息文件路径>" >&2; \
			exit 1; \
		fi; \
		if ! git -C $(AGENT_WS_DIR)/$(NAME) commit -m "merge: main"; then \
			echo "错误: ws 内合并提交失败（冲突已解决但提交失败，请排查）" >&2; \
			exit 1; \
		fi; \
		echo "ws 内合并主干 main 完成（冲突已解决，单独 commit）"; \
	else \
		if [ "$$(git rev-list --count origin/main..task/$(NAME))" -eq 0 ]; then \
			echo "错误: workspace $(NAME) 没有新提交可合并（请先在 ws 内执行 make agent-commit MSG_FILE=<信息文件路径>）" >&2; \
			exit 1; \
		fi; \
		if [ -n "$$(git -C $(AGENT_WS_DIR)/$(NAME) status --porcelain)" ]; then \
			echo "错误: ws 内有未提交改动，请先 make agent-commit 或处理后再合并" >&2; \
			exit 1; \
		fi; \
		if ! git -C $(AGENT_WS_DIR)/$(NAME) merge origin/main -m "merge: main"; then \
			echo "错误: ws 内合并远端主干 origin/main 发生冲突（ws 内已保留 MERGE_HEAD 合并状态，worktree/分支保留），冲突文件:" >&2; \
			git -C $(AGENT_WS_DIR)/$(NAME) status --porcelain | grep -E "^(UU|AA|DD|AU|UA|DU|UD)" | sed "s/^/  /" >&2; \
			echo "请先在 ws 内解决冲突（executor 编辑冲突文件后正常 make agent-commit 完成合并提交），再重新执行 make agent-ws-merge NAME=$(NAME) MSG_FILE=<信息文件路径>" >&2; \
			exit 1; \
		fi; \
		echo "ws 内合并远端主干 origin/main 成功"; \
	fi; \
	if ! git -C $(AGENT_WS_DIR)/$(NAME) push -u origin task/$(NAME); then \
		echo "错误: 推送远端任务分支 task/$(NAME) 失败（MSG 已保留: $(MSG_ABS)）" >&2; \
		exit 1; \
	fi; \
	PR_TITLE=$$(head -n 1 "$(MSG_ABS)" | sed "s/\r$$//"); \
	PR_BODY_FILE="/tmp/opencode/pr-body-$(NAME)-$$$$.txt"; \
	if ! tail -n +2 "$(MSG_ABS)" > "$$PR_BODY_FILE"; then \
		echo "错误: 写入 PR 正文临时文件失败: $$PR_BODY_FILE（MSG 已保留: $(MSG_ABS)）" >&2; \
		exit 1; \
	fi; \
	if [ "$$PR_STATE" = "OPEN" ]; then \
		if ! gh pr edit "$$PR_URL" --title "$$PR_TITLE" --body-file "$$PR_BODY_FILE"; then \
			echo "错误: 更新 PR 标题/正文失败（MSG 已保留: $(MSG_ABS)）" >&2; \
			rm -f "$$PR_BODY_FILE"; \
			exit 1; \
		fi; \
		rm -f "$$PR_BODY_FILE"; \
		rm -f "$(MSG_ABS)"; \
		echo "PR 已更新（task/$(NAME) 提交已推送）: $$PR_URL"; \
	else \
		if ! PR_OUT=$$(gh pr create --base main --head "task/$(NAME)" --title "$$PR_TITLE" --body-file "$$PR_BODY_FILE"); then \
			echo "错误: 创建 PR 失败（MSG 已保留: $(MSG_ABS)）" >&2; \
			rm -f "$$PR_BODY_FILE"; \
			exit 1; \
		fi; \
		rm -f "$$PR_BODY_FILE"; \
		PR_URL="$$PR_OUT"; \
		rm -f "$(MSG_ABS)"; \
		echo "PR 已创建（task/$(NAME) 提交已推送）: $$PR_URL"; \
	fi; \
	echo "请到 GitHub 用 Squash and merge 合并；合并完成后在 /ws-merge 确认以继续清理"'

agent-ws-clean:
	@bash -c '\
	if [ -z "$(NAME)" ] || [ ! -d "$(AGENT_WS_DIR)/$(NAME)" ]; then \
		echo "错误: workspace $(NAME) 不存在（用法: make agent-ws-clean NAME=<任务名>）" >&2; \
		exit 1; \
	fi; \
	git worktree remove --force $(AGENT_WS_DIR)/$(NAME) || exit 1; \
	git branch -D task/$(NAME) 2>/dev/null || true; \
	echo "已清理 workspace $(NAME)：worktree 目录已删除，分支 task/$(NAME) 已强制删除"'

agent-ws-status:
	@git worktree list
	@echo "  ---"
	@$(foreach n,$(patsubst $(AGENT_WS_DIR)/%/,%,$(wildcard $(AGENT_WS_DIR)/*/)),printf 'workspace %s: 后端端口 %s  前端端口 %s\n' '$(n)' '$(word 1,$(call AGENT_DERIVED_PORTS,$(n)))' '$(word 2,$(call AGENT_DERIVED_PORTS,$(n)))';)

# ---- agent 查询脚本沙箱（固定容器入口，主工作区 / ws 内均可运行）----
# 脚本统一放 OpenCode 临时目录（os.tmpdir()/opencode/scripts），权限模式 **/opencode/scripts/*。
# 入口按执行目录确定查询目标：当前工作区根只读挂到 /workspace，OpenCode 临时目录 out/
# 读写挂到 /out，脚本目录只读挂到 /script。工具不足时扩展 scripts/sandbox/Containerfile
# 后执行 make agent-sandbox-image 重建镜像。
SANDBOX_IMAGE := localhost/jiance-sandbox
SANDBOX_DIR := $(CURDIR)/scripts/sandbox

agent-sandbox-image:
	docker build -f $(SANDBOX_DIR)/Containerfile -t $(SANDBOX_IMAGE) $(SANDBOX_DIR)

agent-script:
	node $(CURDIR)/scripts/agent-script.mjs "$(CURDIR)" "$(SCRIPT)"

# ---- 生产链路（build/test/run/package）----
# 使用默认项目名 jiance（不传 JIANCE_APP_NAME）：默认数据目录 = 系统数据目录 + 项目名 = ~/.local/share/jiance，
# 由后端 AppConfig 派生（db/jiance.db + thumbnails/），与 dev 的 jiance-dev、agent 的 --data-dir 完全隔离。
build:
	cd backend && cargo build --release
	cd frontend && pnpm build

# e2e 镜像 tag 按 ws 名派生：多 ws 并行构建互不覆盖，同 ws 恒定（构建与运行共用）
JIANCE_E2E_IMAGE := jiance-e2e-$(shell printf '%s' '$(AGENT_WS_NAME)' | sha256sum | cut -c1-8)

# 门禁分片并行数：默认 4，可 make test TEST_SHARDS=N 覆盖；合法性由 test 配方开头校验
TEST_SHARDS ?= 4

test:
	cd frontend && pnpm build
	docker build -f e2e/Containerfile -t $(JIANCE_E2E_IMAGE) .
	# JIANCE_E2E_MODE / JIANCE_DATA_DIR 已由 Containerfile ENV 注入镜像（构建期写入），
	# docker run 无需额外 -e 传递；global-setup 前置硬校验 JIANCE_E2E_MODE=container，
	# 宿主机直连（npx playwright test）未设该变量即以非 0 退出，物理封死直连污染。
	@bash -c '\
	SHARDS="$(TEST_SHARDS)"; \
	case "$$SHARDS" in ""|*[!0-9]*) echo "错误: TEST_SHARDS 必须为正整数（当前值: $${SHARDS:-空}）" >&2; exit 1;; esac; \
	if [ "$$SHARDS" -le 0 ]; then echo "错误: TEST_SHARDS 必须为正整数（当前值: $$SHARDS）" >&2; exit 1; fi; \
	SHARDS=$$((10#$$SHARDS)); \
	OUT=$$(mktemp -d) || exit 1; \
	trap "rm -rf $$OUT" EXIT; \
	set -o pipefail; \
	docker run --rm -v "$$OUT:/e2e-shard-out" --entrypoint node $(JIANCE_E2E_IMAGE) /e2e/shard-plan.mjs --out /e2e-shard-out --shards $$SHARDS 2>&1 | sed -u "s#^#[plan] #" || { echo "错误: 分片计划阶段失败" >&2; exit 1; }; \
	PIDS=(); \
	for ((i=1; i<=$$SHARDS; i++)); do \
		( set -o pipefail; docker run --rm -v "$$OUT:/e2e-shard:ro" $(JIANCE_E2E_IMAGE) --test-list /e2e-shard/shard-$$i.txt 2>&1 | sed -u "s#^#[shard $$i/$$SHARDS] #" ) & \
		PIDS+=($$!); \
	done; \
	FAILED=(); \
	for ((i=1; i<=$$SHARDS; i++)); do \
		if ! wait $${PIDS[$$i - 1]}; then FAILED+=("shard $$i/$$SHARDS"); fi; \
	done; \
	if [ $${#FAILED[@]} -gt 0 ]; then echo "失败分片: $${FAILED[*]}" >&2; exit 1; fi; \
	exit 0'

# ---- license 头管理（addlicense 工具，make init 安装到 tools/addlicense/，gitignored）----
ADDLICENSE := tools/addlicense/addlicense
LICENSE_SRC := backend/src launcher/tauri/src launcher/vite frontend/src e2e/global-setup.ts e2e/global-teardown.ts e2e/playwright.config.ts e2e/tests scripts

tools-addlicense:
	@bash scripts/install-addlicense.sh

license:
	$(ADDLICENSE) -c "Arayuz" -y $(shell date +%Y) -l "AGPL-3.0-only" -s=only $(LICENSE_SRC)

license-check:
	$(ADDLICENSE) -check -c "Arayuz" -y $(shell date +%Y) -l "AGPL-3.0-only" -s=only $(LICENSE_SRC)

lint:
	cd backend && cargo clippy -- -D warnings
	cd frontend && npx eslint src/ vite.config.ts && npx tsc --noEmit
	$(MAKE) license-check

# COMIC_ROOT：宿主机漫画库根目录，run 时挂载进容器供后端扫描。
# 由用户在仓库根 .env 配置（Makefile -include .env；模板见 .env.example），
# 数据根归用户配置，Makefile 不设默认值。
run:
	@if [ -z "$(strip $(COMIC_ROOT))" ]; then \
		echo "错误: COMIC_ROOT 未配置 —— make run 会把它挂载进容器作为漫画库根目录，缺失将导致库为空。" >&2; \
		echo "配置方法: 在仓库根 .env 中添加（可参考 .env.example）:" >&2; \
		echo "  COMIC_ROOT=/path/to/your/comics" >&2; \
		exit 1; \
	fi
	cd frontend && pnpm build
	docker build -t localhost/jiance -f Containerfile .
	@docker rm -f jiance >/dev/null 2>&1 || true
	docker run -d -p $(JIANCE_PORT):8080 \
		--name jiance \
		-v ~/.local/share/jiance:/root/.local/share/jiance \
		-v $(COMIC_ROOT):$(COMIC_ROOT) \
		localhost/jiance
	@echo ""
	@echo "简册已启动 → http://localhost:$(JIANCE_PORT)"
	@echo "查看日志: docker logs -f jiance"
	@echo "停止服务: make stop"

stop:
	docker stop --time 0 jiance 2>/dev/null || true

clean:
	cd backend && cargo clean
	cd frontend && rm -rf node_modules dist
	rm -rf launcher/tauri/dist-desktop
	rm -f target/debug/jiance

package:
ifneq ($(filter mihon,$(MAKECMDGOALS)),)
	./clients/mihon/build.sh $(MIHON_BUILD)
else
	@set -e; \
	cleanup() { rm -rf $(PACKAGE_DIR)/_tmp; }; \
	trap cleanup EXIT; \
	VERSION=$$(sed -n 's/^version = "\(.*\)"/\1/p' backend/Cargo.toml); \
	echo "=== 检查打包依赖 ==="; \
	err=0; \
	for cmd in pnpm node tar zip cargo cargo-xwin; do \
		if command -v $$cmd >/dev/null 2>&1; then echo "  [✓] $$cmd"; \
		else echo "  [✗] $$cmd"; err=1; fi; \
	done; \
	for target in $(LINUX_TARGET) $(WINDOWS_TARGET); do \
		if rustup target list --installed 2>/dev/null | grep -q "$$target"; then echo "  [✓] rustup target $$target"; \
		else echo "  [✗] rustup target $$target"; err=1; fi; \
	done; \
	if [ "$$err" -ne 0 ]; then \
		echo ""; \
		echo "错误: 依赖不满足，请安装缺失组件后重试。"; \
		echo "  打包需要:"; \
		echo "    apt-get install zip  (Windows 产物打 zip 包)"; \
		echo "  Windows 交叉编译需要:"; \
		echo "    cargo install cargo-xwin"; \
		echo "    rustup target add $(WINDOWS_TARGET)"; \
		exit 1; \
	fi; \
	echo "  所有依赖已满足"; \
	echo ""; \
	echo "=== 构建前端（web 工件：nginx 等 web 用户产物，行为不变）==="; \
	( cd frontend && pnpm build ); \
	echo ""; \
	echo "=== 构建前端（桌面内嵌工件第二段：VITE_THUMBNAIL_BASE_URL 空串 → 缩略图走 root 相对 /api/...，任意路由可解析，避免点相对在 /read/:id 下被协议处理器 SPA 回退）==="; \
	( cd frontend && VITE_THUMBNAIL_BASE_URL= npx vite build --outDir ../launcher/tauri/dist-desktop --emptyOutDir ); \
	echo ""; \
	echo "=== 构建 Linux 后端 ==="; \
	( cd backend && cargo build --release --target $(LINUX_TARGET) ); \
	echo ""; \
	echo "=== 构建 Windows 后端 ==="; \
	( cd backend && cargo xwin build --release --target $(WINDOWS_TARGET) ); \
	echo ""; \
	echo "=== 构建 desktop 壳（Windows 单 exe，内嵌第二段 launcher/tauri/dist-desktop）==="; \
	CARGO_TARGET_DIR=$(CURDIR)/target cargo xwin build --release --manifest-path launcher/tauri/Cargo.toml --target $(WINDOWS_TARGET); \
	echo ""; \
	echo "=== 打包 ==="; \
	mkdir -p $(PACKAGE_DIR)/_tmp; \
	echo "  -> jiance-frontend-$${VERSION}.tar.gz"; \
	cp -r frontend/dist/* $(PACKAGE_DIR)/_tmp/; \
	( cd $(PACKAGE_DIR)/_tmp && tar czf ../jiance-frontend-$${VERSION}.tar.gz . ); \
	rm -rf $(PACKAGE_DIR)/_tmp/*; \
	echo "  -> jiance-backend-$${VERSION}-$(LINUX_TARGET).tar.gz"; \
	cp target/$(LINUX_TARGET)/release/jiance $(PACKAGE_DIR)/_tmp/; \
	( cd $(PACKAGE_DIR)/_tmp && tar czf ../jiance-backend-$${VERSION}-$(LINUX_TARGET).tar.gz jiance ); \
	rm -rf $(PACKAGE_DIR)/_tmp/*; \
	echo "  -> jiance-backend-$${VERSION}-$(WINDOWS_TARGET).zip"; \
	cp target/$(WINDOWS_TARGET)/release/jiance.exe $(PACKAGE_DIR)/_tmp/; \
	( cd $(PACKAGE_DIR)/_tmp && rm -f ../jiance-backend-$${VERSION}-$(WINDOWS_TARGET).zip && zip -q -UN=UTF8 ../jiance-backend-$${VERSION}-$(WINDOWS_TARGET).zip jiance.exe ); \
	rm -rf $(PACKAGE_DIR)/_tmp/*; \
	echo "  -> jiance-desktop-$${VERSION}.zip（内含 简册.exe）"; \
	cp target/$(WINDOWS_TARGET)/release/简册.exe $(PACKAGE_DIR)/_tmp/; \
	( cd $(PACKAGE_DIR)/_tmp && rm -f ../jiance-desktop-$${VERSION}.zip && zip -q -UN=UTF8 ../jiance-desktop-$${VERSION}.zip 简册.exe ); \
	rm -rf $(PACKAGE_DIR)/_tmp/*; \
	echo ""; \
	echo "=== 全部打包完成 ==="; \
	ls -lh $(PACKAGE_DIR)/jiance-*
endif

mihon: package
