# Jiance（简册）文档索引

## 设计文档

| 文档 | 说明 |
|------|------|
| [画廊.md](画廊.md) | 画廊的全栈功能设计：过滤 / 排序与唯一重载入口、后端卷查询与页码定位、封面缩略图供给、阅读进度管理（记录 / 已读完 / 进度管理页）、随窗自适应分页、显示模式底座与接口 |
| [阅读器.md](阅读器.md) | 阅读器作为中心节点的会话状态与对外服务、翻页与换卷、显示基座、切换显示模式与缩放方式、状态栏、消息窗口与附加效果图层管理；当前卷的阅读进度触发与判定 |
| [显示模式.md](显示模式.md) | 阅读器的四种显示模式（单页 / 双页 / 横向连页 / 行填充）实现规格：每模式的页面组织与布置、展示页 / 全部页取值、翻页与跳页语义、缩放与设置、特有边界，以及四模式与基座契约的模式侧接入与差异 |
| [自动播放.md](自动播放.md) | 自动播放的编排逻辑、运行循环与跨模块协作 |
| [自动翻译.md](自动翻译.md) | 阅读器内对漫画页自动「日文→中文」识别与翻译并以译文图层覆盖原文字的跨模块设计：识别与翻译两个独立功能点（各自可选实现、各自内置管线）、推理运行时执行提供器抽象与降级边界 |
| [模型管理.md](模型管理.md) | 模型管理：模型清单与固定位置、下载与校验、加载 / 删除与待删重试、状态与设置页区块 |
| [图片显示.md](图片显示.md) | 图片呈现单元的对外规格：图片事实（加载状态 / 图形种类 / 原始字节 / 实例标识 / 加载落定）、播放控制（播放 / 暂停 / 冻结与解冻）、呈现路径与播放链、图层容器（图层构成、开关声明与求值分离、图层指令、坐标与原图像素一一对应）、手动播放与进度呈现 |
| [画廊显示模式.md](画廊显示模式.md) | 画廊显示模式插件：模式声明与登记、设置接入；封面网格模式的布局求解、每页条数推导与卡片交互规格 |
| [设置系统.md](设置系统.md) | 设置系统的跨模块功能设计：模块自持的字段声明与统一注册、变更批与外部快照两条值路径、按字段的存储路由、默认值与清洗 |
| [桌面特殊功能.md](桌面特殊功能.md) | 桌面版本的特殊功能设计：单 exe 交付、自定义 URI 协议、音量转轮拦截、localStorage 落盘、前端 native/ 事件系统 |
| [标签.md](标签.md) | 标签的功能设计：标签管理与关联的两条触发线（自动 / 手动触发，事件驱动 / 手动驱动）、标签服务的底子、整体流程、手动标签、软禁用语义、画廊过滤、标签重算；实现器规格见 标签实现.md |
| [标签实现.md](标签实现.md) | 标签实现器规格：path / bracket 如何管理自己的标签、如何维护自己的关联（事件驱动）；重复文本识别与图形识别（预留，手动触发） |
| [数据库管理.md](数据库管理.md) | 数据库管理这一跨功能基础层：库结构总览与表归属，数据库版本定义、管理和升级策略（含结构哈希），系统表（`dict` / `schema_history`） |
| [数据摆放原则.md](数据摆放原则.md) | BS 架构下的数据放置原则：五类存储位置与选位准则（写入来源 / 读写频率 / 体积 / 持久化需求）、前后端数据边界、缓存介质分工；各模块数据的实际放置见各自文档 |
| [卷管理.md](卷管理.md) | 后台卷管理全卷域：发现与入库（扫描、库根）、卷身份（指纹 / 双键 / 移动改名 / 去重）、卷变更事件、打开层（打开即就绪）、查询与供给（清单 / 单卷 / 失败卷重新索引 / 相邻 / 页码定位 / 页与缩略图） |
| [任务系统.md](任务系统.md) | 通用任务调度、状态、进度、错误、停止与查询 |
| [大型压缩包图片缓存.md](大型压缩包图片缓存.md) | 大型单卷压缩包的按需图片缓存、解压任务接入、目录、容量与 LRU |
| [Mihon客户端.md](Mihon客户端.md) | 独立 Mihon Source 扩展：局域网连接后端、卷到漫画 / 整卷章节 / 页面的映射、浏览搜索与最近更新、封面、逐页阅读和章节下载、Mihon 本地书库与阅读状态、显式失败边界 |
| 模块职责总览 | 后端各模块说明见 backend/src/ 源码模块注释；前端见 frontend/src/ 对应 store/组件注释；桌面壳见 launcher/tauri/src/ 源码模块注释；Mihon 客户端设计见 [Mihon客户端.md](Mihon客户端.md)；HTTP 端点与关键陷阱见 AGENTS.md 与 backend/src/handlers/ 注释 |

### 设计文档 ↔ e2e 用例对应

| 设计文档 | 对应 e2e 用例 |
|----------|---------------|
| [画廊.md](画廊.md) | `e2e/tests/gallery-flow.spec.ts`（阅读进度由 reader-flow / gallery-display 间接覆盖） |
| [阅读器.md](阅读器.md) | `e2e/tests/reader-flow.spec.ts`、`e2e/tests/reader-messages.spec.ts` |
| [显示模式.md](显示模式.md) | `e2e/tests/reader-modes.spec.ts` |
| [自动播放.md](自动播放.md) | `e2e/tests/reader-autoplay.spec.ts` |
| [自动翻译.md](自动翻译.md) | `e2e/tests/translate.spec.ts` |
| [模型管理.md](模型管理.md) | `e2e/tests/models.spec.ts` |
| [图片显示.md](图片显示.md) | `e2e/tests/animated.spec.ts` |
| [画廊显示模式.md](画廊显示模式.md) | `e2e/tests/gallery-display.spec.ts`（卡片交互与封面网格规格） |
| [设置系统.md](设置系统.md) | `e2e/tests/settings.spec.ts` |
| [标签.md](标签.md) | `e2e/tests/labels.spec.ts` |
| [标签实现.md](标签实现.md) | `e2e/tests/labels.spec.ts` |
| [卷管理.md](卷管理.md) | `e2e/tests/scan.spec.ts`、`e2e/tests/volumes.spec.ts` |
| [任务系统.md](任务系统.md) | `e2e/tests/tasks.spec.ts`、`e2e/tests/task-viewer.spec.ts` |
| [数据库管理.md](数据库管理.md) | 无对应用例（数据库基础设施，由各功能用例间接覆盖） |
| [数据摆放原则.md](数据摆放原则.md) | 无对应用例（数据布局设计，由卷 / 扫描用例间接覆盖） |
| [桌面特殊功能.md](桌面特殊功能.md) | 无对应用例（桌面壳专属，容器化 e2e 不覆盖） |

无独立设计文档的用例：`e2e/tests/monitor-bar.spec.ts`、`e2e/tests/monitor-bar-scroll-fix.spec.ts`（监控栏）。

## 开发规范

开发规范由项目 skill（`.opencode/skills/`）与 agent / 命令的基础提示词共同承载，由 agent 在对应阶段加载或按内置规范执行；本索引不再重复规则正文。

| Skill | 说明 |
|------|------|
| `project-rules` | 通用行为规范：提交禁令、工作范围纪律、删除判据、接口设计与强制实现、数据隔离与 ws 机制、权限认知、路径绝对化、外部资料优先 |
| `code-rules` | 代码组织与代码编写：目录 / 文件落位、新增模块四问、前后端目录职责、依赖方向、可读性、函数拆解、核心函数可测性 |
| `test-cases` | 测试规范：落点与时序、单元 / e2e 分界、覆盖对象、替身选型、用例设计、测试专用成员禁令、可溯性 |
| `design-doc` / `doc-common` | 设计文档编写与文档通用约束（含目录布局与索引） |
| `module-doc` | 模块级 / 函数级代码注释 |
| `e2e` | e2e 运行门禁、框架结构、数据生命周期 |
| `pm-workflow` | PM 七阶段工作流总索引与跨阶段规则，阶段文档与任务规范按流程动态加载 |
| `task-commit` | 临时提交（任务登记提交）的登记格式与提交通知规则：PM 自动提交与用户手动 `/ws-ckpt` 共用 |

### 规则来源索引

同一规则只在上表对应来源展开，其他文件只引用、不复述。

| 规则域 | 唯一来源 | 适用角色 / 阶段 |
|--------|----------|-----------------|
| 通用行为（提交、权限、范围、路径、数据隔离、ws、接口纪律） | `.opencode/skills/project-rules/SKILL.md` | 所有 agent |
| 设计文档（L1） | `.opencode/skills/design-doc/SKILL.md` + `doc-common` | executor 写；PM 审 |
| 代码注释（L2 / L3） | `.opencode/skills/module-doc/SKILL.md` + `doc-common` | executor 写；PM 审 |
| 测试（落点、时序、分层、替身、用例设计） | `.opencode/skills/test-cases/SKILL.md` | executor 写；PM 验收 |
| e2e（落点、命名、运行、框架、数据生命周期） | `.opencode/skills/e2e/SKILL.md` | executor / quick-check / check |
| PM 工作流与门禁（含任务验收） | `.opencode/agents/product-manager.md` + `.opencode/skills/pm-workflow/`（`SKILL.md` + `references/`） | PM |
| 代码组织 / 代码编写 | `.opencode/skills/code-rules/SKILL.md` | executor / PM |
| 文档组织 | `.opencode/skills/doc-common/SKILL.md` | 所有写文档者 |
| 提交信息格式 | `.opencode/skills/commit-message/SKILL.md` | committer / 命令 |
| 任务提交登记格式 | `.opencode/skills/task-commit/SKILL.md` | PM / `/ws-ckpt` 执行者 |

## 残留事项

| 文档 | 说明 |
|------|------|
| [残留事项.md](残留事项.md) | 工作中发现的、与当次目的无关的残留问题清单；非设计文档，仅记录待用户决定处置的问题 |

