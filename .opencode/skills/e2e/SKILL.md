---
name: e2e
description: 本仓库 e2e 的强制规范源（运行门禁与注意事项、开发与门禁流程、框架结构与取数约定、数据生命周期、失败诊断行为）。任何 e2e 相关任务（编写 / 修改 / 调试 e2e 用例或框架、运行 e2e）开始前必须先加载本 skill 并遵守其中全部 MUST / MUST NOT。
---

# e2e 规范

本 skill 是 e2e 的**强制规范源**：覆盖运行门禁、开发流程、框架结构与取数约定、用例数据生命周期与失败诊断。规则以 MUST / MUST NOT 标记严格程度。

## 0. 落点与命名（MUST）

- 用例统一落 `e2e/tests/<module>.spec.ts`；同一模块多个关注面可拆多个 spec，文件名以模块名开头。
- 用例名：`test('正常 - <功能> 在 <条件> 下应该 <结果>')` / `test('异常 - <功能> 在 <条件> 下应该 <结果>')`。
- 选择器：`data-testid` 或语义化 `aria-label`，禁止 `class*=` 模糊匹配。
- 设计文档对应用到哪些 spec 见 `docs/README.md`；不要求每个 spec 都有对应设计文档。

## 1. 运行门禁与 E2E 注意事项（MUST）

- **两种运行环境**（端口按命名端口解析（`agent-frontend` / `agent-backend`；`e2e-env.ts` 运行时解析：容器 18080 / 18081，ws 模式按 ws 名派生）；角色与阶段归属见 §2）：
  - **容器门禁 `make test`**：全量回归门禁。先由计划阶段（`e2e/shard-plan.mjs`，按 `e2e/shard-weights.json` 的 100 基数权值（整数）做用例级 LPT 分桶，写出各片 `--test-list` 并做覆盖校验）一次产出各分片列表，再由 N 个独立容器（默认 N=4，`TEST_SHARDS` 可调）各自 `--test-list` 并行执行；容器之间网络命名空间 / 数据目录 / 文件系统各自独立，互不共享状态。输出按行带 `[shard i/N] ` 前缀，任一 shard 失败则整体非 0 并点名失败分片。
  - **ws 调试 `make agent-e2e-dev` / `make agent-e2e-stop`**：在 ws 内起停一套供 e2e 用例运行的栈。服务与数据目录由 agent 起停与控制，e2e 只连接——`global-setup.ts` 探测不到 ws 后端即报错，不 spawn。
- **放行校验单一事实源 = `e2e/e2e-env.ts`**：仅「容器模式（`JIANCE_E2E_MODE=container`）」或「工作区位于 `.agent-workspaces/<name>/` 之下」放行；在主工作区直连 `npx playwright test` 一律拒绝（越界运行时测试数据会写入项目代码或用户数据目录），校验早于任何网络操作。
- **ws 模式数据目录**：`<ws>/.agent-workspace/e2e-data`，与手工调试的 `.agent-workspace` 物理分离；由 `make agent-e2e-dev` 指定给后端（`--data-dir`）。`agent-e2e-dev` 与 `agent-e2e-stop` **默认都清空**该目录，需要保留（续用 / 追查）时两条命令都加 `KEEP=1`。
- **e2e 环境变量单一来源 = Containerfile `ENV`**（容器模式；镜像构建期写入，runner / worker 进程均继承）：
  - `JIANCE_E2E_MODE=container`：容器模式标记（`e2e-env.ts` 据此判定放行；ws 模式不设置，按工作区路径判定）
  - `JIANCE_DATA_DIR=/tmp/jiance-e2e-data`：容器内隔离数据目录（容器入口以 `--data-dir` 传给后端），`db/jiance.db` 与 `thumbnails/` 均由后端从它派生；`global-teardown.ts` 整目录清理（ws 模式不清理，见下）
  - `JIANCE_FIXTURES_PATH`：基础组根（`e2e/fixtures/groups/base`，由 `global-setup.ts` 写入 env）；共享组布局、mtime 带与链位以 `e2e/fixtures/data/registry.ts` 为单一事实源
- **单个运行栈内 `workers: 1`**——同栈内用例共享同一后端实例 / 数据库，栈内串行；`fullyParallel: true` 使同一 spec 文件的用例可落不同分片（`beforeAll` / `afterAll` 在每个落到该文件的分片各执行一次）。门禁分片按权重表 LPT 到用例级（不依赖 Playwright 内置 `--shard`）。
- **权重表维护**：`e2e/shard-weights.json` 键为 `<相对 testDir 的文件名> › <titlePath>`，值为 100 基数整数权值（`该用例耗时 ÷ 基线用例耗时 × 100` 取整，基线用例 = 100，最小 1）；基线用例 = `e2e/tests/baseline.spec.ts`。写 / 改动用例后在 ws 栈上跑 `node e2e/shard-weights.mjs <用例名…>`（执行基线 + 所给用例并更新对应用例权值）；未列用例缺省 100。
- **后端设置总数固定（当前 6 个）**，修改后需同步 `api.spec.ts` 中的计数断言。

## 2. 开发与门禁流程（MUST）

- **按层级分流验证手段**：
  - **任务执行**（executor）：按任务书完成本任务范围内的设计文档 / 业务代码 / 测试代码；编译、`make agent-e2e-dev` 起 ws 栈 → 定向跑本任务涉及的 spec → `make agent-e2e-stop`，并做功能调试；任务必须编译通过、测试通过。
  - **功能验证**（quick-check）：`make agent-dev` 启动程序，用 Playwright 驱动真实界面验证功能（不跑 e2e 套件）。
  - **全量回归阶段**（阶段7 及其失败修复循环）：`make test` 是唯一合法入口，由 check 执行与守门；其他角色一律不得执行（权限已拒绝）。
- **e2e 不负责启停**：ws 模式下 `global-setup.ts` 只探测、不 spawn，服务未起即报错；`global-teardown.ts` 不 kill、不清理数据目录。
- **ws 数据目录生命周期**：`<ws>/.agent-workspace/e2e-data`；`agent-e2e-dev` 与 `agent-e2e-stop` **默认都清空**（起停口径一致，不需要额外开关），需要保留时加 `KEEP=1`（如失败后保留现场追查，下次起栈也带 `KEEP=1` 才会续用）。**用例级自生成自清理原则不变**（§4），运行级目录清理不能替代用例级清理。
- **容器只出现在门禁 `make test`**；❌ 禁止任何非门禁的容器用法，❌ 禁止手写 / 复制容器入口命令。
- `make test` 只应在已确认代码可编译后使用（任务验证通过之后）。

## 3. 框架结构与取数约定（MUST）

- **`e2e/fixtures/` 分层**：
  - `core/`：测试基座与基础设施（`test.ts` 自动夹具、`api.ts`、`paths.ts`、`diagnostics.ts`）
  - `data/`：共享组数据与特征表（`registry.ts` 为全部卷特征唯一事实源，物化规则见 `materialize.ts`，构造字节见 `builders.ts`，完整性清单见 `integrity.ts`，私有根见 `private-root.ts`，链位见 `chain.ts`）
  - `tools/`：交互与取数助手（`navigation.ts`、`media.ts`、`state.ts`、`routes.ts`、`db.ts`）
  - `groups/`：已物化共享组根
- **`e2e/fixtures/index.ts` 是唯一契约面**：spec 的 `test` / `expect` 与取数 / 就绪断言 / 链位断言 / 私有根助手一律从该入口导入（`import { test, expect, ... } from '../fixtures'`），不直接导入 `@playwright/test` 的 test 对象。
- **取数必须用助手**：取卷 / 就绪断言 / 链位断言 / 私有根构造一律经 `e2e/fixtures/index.ts` 导出的助手；新增或改动用例时不得在用例内硬编码既有 fixtures 路径与卷特征，❌ 禁止在用例内散落魔法数字（卷页数 / 尺寸 / mtime / 链位等特征一律从 `registry.ts` 与助手读取）。

## 4. 数据生命周期规范（MUST）

共享数据只有一套共享组（`e2e/fixtures/groups/` 下已物化组根），用例对它的唯一合法姿态是**只读**；需要改卷数据的用例自造私有根。以下条款对全部 e2e 用例生效：

- **共享组只读**：不得修改、移动、删除共享组根内任何条目；共享组根的注册绑定不得移除。
- **改数据用例独立 root + 用完删根**：写 / 移 / 删卷只在私有根内进行，用例或 describe 结束即删根（`createPrivateRoot` + `cleanupPrivateRoot` / `cleanupAllPrivateRoots`）。
- **链位只按特征表声明 / 私有 + 自证**：共享卷的 next/prev 只用 `assertSharedChain` 断言（期望值由 `registry.ts` 的共享顺序推导）；引入私有卷后不得复用共享链位，只能对自身边界用 `assertChainEdge`（或链位模块内的单方向断言 `assertNeighborIs`）对真实 API 自证。
- **禁 mock 伪造数据语义**：不得用 `page.route` 伪造卷数据 / 缩略图 / 列表等业务响应；route 只允许瞬态故障注入（500 / 超时），且必须在本用例内恢复。
- **失败标记自触发或私有**：失败落位用例自行触发失败入口（读页 / 缩略图）或使用私有损坏卷，不得依赖前序用例留下的失败标记。
- **零跨用例副作用**：用例结束时的库根集合、共享文件与全局状态（标签 / 设置等）必须与用例开始时一致；用例不得依赖执行顺序，只允许依赖 setup 边界的共享基线。
- **每用例完整性校验（机器强制）**：自动夹具用例前捕获共享组数据快照（不判罚），用例结束后按物化后生成的共享完整性清单（固定路径常量 `INTEGRITY_MANIFEST_PATH`，`e2e/fixtures/data/integrity.ts`）对照判罚并做快照窗口差分，违例即判当前用例失败并指明被改动对象；清单缺失同样判错（不静默跳过）。
- **私有 root 命名与 mtime 带纪律**：命名 `priv-<spec>__<case>`；卷 mtime 由 `allocatePrivateMtime` 分配——默认私有尾带（1980 及更早），需要排在全部共享卷之前时用私有头带（2020 及以后），带内逐卷错开、不得重复。
- **组清单摘要 + registry 指针**：mtime 带新 → 旧为「私有头带 2020 > base 2001 > abnormal 2000 > animated 1999 > sizes 1995 > tags 1994 > scale 1990 > 私有尾带 1980」；当前已物化 3 组 10 卷（base 4 卷、abnormal 2 卷含两个失败卷、animated 4 卷），sizes / tags / scale 声明为未物化。全部卷特征（标题 / 类型 / 页数 / 失败行为 / mtime / 链位 / 懒索引时机）的唯一事实源是 `e2e/fixtures/data/registry.ts`，物化规则见 `e2e/fixtures/data/materialize.ts`，构造字节见 `e2e/fixtures/data/builders.ts`。

## 5. 失败诊断行为（MUST）

- **每用例数据完整性校验**由 `e2e/fixtures/core/test.ts` 的自动夹具强制执行：用例前只捕获共享数据快照（不判罚），用例结束后统一判罚——清单对照（共享文件存在性 / 大小 / 内容摘要 / mtime、共享组根内清单外新增条目、共享组根注册集合）+ 快照窗口差分（用例期间目录 mtime 变化与条目增删，只判肇事用例）+ 库根集合差集。
- **用例失败诊断**由 `e2e/fixtures/core/test.ts` 的自动诊断统一输出：失败时 dump 该用例窗口内的全部日志（后端 / vite）与页面段（用例名 / 页面 URL / 关键 `data-testid` 锚点存在与文案 / 后端错误响应等诊断信息），**用例通过时零额外输出**；❌ 各 spec 不得自行增加失败输出，断言逻辑不受影响。
