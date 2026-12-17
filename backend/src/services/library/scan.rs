// Copyright 2026 Arayuz
// SPDX-License-Identifier: AGPL-3.0-only

//! 书库服务的扫描能力：库根遍历、双键 diff 与卷增删改落库。
//!
//! 能力：
//! - 两种扫描模式：完整扫描（路径优先、指纹兜底，见下）与快速扫描（纯文件系统路径 diff）
//! - 遍历库根收集卷条目（压缩包文件 / 直属含图且无子目录的目录）
//! - 完整扫描的双键 diff：路径优先匹配，路径失配时按内容指纹兜底（按指纹匹配到新路径后更新
//!   卷记录、卷 id 延续，并分别判定移动 / 改名两个变更向量 / 同内容副本去重）
//! - 内容变更判定：`volume_stat_sig` 预筛 + 指纹判定文件是否变化——签名未变的卷零成本跳过；
//!   签名变化再重算指纹比对，指纹变化的卷按内容变更处理，指纹未变的卷视为文件未变、不产事件不写库
//! - 卷探测与顺带写索引：完整扫描对路径失配候选与签名预筛命中卷按路径探测（一次打开
//!   同时取指纹与页数），失败不阻塞扫描；探测成功的变动卷连同页数与索引状态一并写入
//! - 卷事件产出（经发布入口 `push`）：diff 计划产出后构建卷事件并 push，push 内部一次完成
//!   事务 → 按类型分批分发（卷记录写入归卷域处理方）→ 提交 → 逐事件日志 → 延迟任务
//!   （见 `services::library::event` 模块注释）
//! - 扫描日志以事件为唯一来源：逐事件输出（类型 + 关键字段 + 处理方名），
//!   阶段计数由实际产出的扫描事件派生，不用落库计划的预测值
//!
//! 契约：
//! - 完整扫描（默认）：只为本轮变动的卷探测——新出现路径（兜底候选）与签名预筛命中卷；
//!   路径命中且签名未变的卷一律不动，指纹为空的存量卷也不在此补算（其指纹只经打开层
//!   统一契约在打开卷时补算）
//! - 顺带写索引：探测成功的卷随手写下页数与索引状态——新卷入库即 `indexed = 1` 与
//!   `page_count`，内容变更卷在索引状态重置后同样写回；由此变动卷首次访问即可早退、
//!   不再为索引重复开包。探测失败（源不可得）的卷保持 `indexed = 0` 与空指纹待重试
//! - 扫描器不直接写 `volume` 行：新增 / 删除 / 改绑 / 内容变更都由卷域处理方
//!   按批承担（见 `services::library::event` 模块注释）；新增卷的实际 id 由卷域处理方回填，
//!   扫描器在 push 后读回用于收敛事件与摘要（未入库者不产事件、不计摘要）
//! - 快速扫描：不打开压缩包、不算任何指纹、不做指纹兜底——路径命中卷一律不动（签名变化
//!   也不写回，避免污染完整扫描的签名预筛）、路径未命中条目真新增、绑定路径消失卷真删除；
//!   移动 / 改名表现为「删除 + 新增」，`updated` 恒为 0（移动 / 改名 / 去重明细均为 0）
//! - 两模式共用的识别与联动口径一致：folder 识别规则、容器卷口径、五类联动分发、
//!   真增真删、确定性配对
//! - 更新后的变更向量按卷的绝对路径独立判定：目录部分（绝对路径父目录）变化 → `VolumeMoved`；
//!   卷自身名字部分（`display_title`）变化 → `VolumeRenamed`；原地改名只产改名事件、
//!   纯移动只产移动事件、目录与名字两段都变则两个事件都产
//!
//! 注意：
//! - 遍历只读文件系统元数据，不打开压缩包；完整扫描的卷探测按需打开压缩包 / 遍历目录，
//!   在阻塞线程分块执行——用后即弃、不进句柄缓存、不落失败标记
//! - 卷识别的两类分类都取单一来源：容器卷与目录卷的区分取自本模块的 `kind_from_path` 与
//!   卷类型枚举（`Folder` 即目录卷），图片判定取自卷 IO 的图片判定（与页集合同一份扩展名清单，含 `tif`/`tiff`）
//! - `disk_usage` 口径由卷类型属性给出（目录卷 = 直属图片字节和，容器卷 = 文件大小）
//! - diff 决策与 DB 写入分段：决策结果由 `DiffPlan` 承载，写入由处理方按事件批完成
//! - 指纹未变（文件未变）不产任何事件、不写库：库中签名保持旧值，下一轮完整扫描会再次探测该卷；
//!   去重条目（同内容副本不入库）不产事件，只作诊断信息写进 debug 级阶段日志，
//!   不进入 info 级扫描总结
//! - 日志分级约定：info = 启动一次性与每次扫描的开始 / 摘要两行及逐事件明细；
//!   debug = 阶段耗时与阶段统计；warn = 单卷级可继续的失败；error = 致命错误
//! - 每次扫描在 info 级输出一行固定七项总结「扫描完成：总数 / 新增 / 删除 / 修改 / 移动 / 更名 / 无操作」，
//!   恒等式为 `总数 = 新增 + 删除 + 修改 + 无操作`：总数为「扫描前库中卷数（阶段 2 存量卷）+ 新增数」，
//!   即**本次扫描涉及的卷总数**，不是阶段 1 遍历到的条目数（条目数只在 debug 级阶段 1 行输出）；
//!   新增 / 删除 / 修改 / 移动 / 更名一律由实际产出的扫描事件派生（不用计划预测值），其中
//!   修改 = 内容变更 ∪ 移动 ∪ 更名涉及的卷数（同一卷命中多个向量只计一次），移动 / 更名是向量细分
//!   （同一卷两段都变时各计一次，两项之和可大于修改）；无操作由恒等式回推，必然非负
//! - 去重条目（同内容副本不入库）不产 info 事件，既不进任何计数也不进 info 总结行

use std::collections::{BTreeMap, HashMap, HashSet};
use std::path::{Component, Path, PathBuf};
use std::time::Instant;

use crate::error::AppError;
use crate::models::scan::{ScanMode, ScanResult};
use crate::models::volume::{is_image_filename, Volume, VolumeProbe};
use crate::models::volume_event::{
    VolumeAddedEvent, VolumeContentChangedEvent, VolumeEvent, VolumeEventType, VolumeMovedEvent,
    VolumeRemovedEvent, VolumeRenamedEvent, VolumeSnapshot,
};
use crate::models::volume_kind::VolumeKind;
use crate::services::volume::probe_volume;
use crate::util::path::relative_parent_dir;

use super::LibraryService;

impl LibraryService {
    pub async fn scan_all_roots(&self, mode: ScanMode) -> Result<ScanResult, AppError> {
        Ok(self.run_scan(mode).await?.0)
    }

    /// 执行一次完整扫描流程并返回（响应计数, info 总结）。
    ///
    /// 端点走 [`LibraryService::scan_all_roots`] 只取响应计数；总结随扫描过程产出并在此一并返回，
    /// 供端点记录 info 日志、测试直接断言总结行与恒等式。
    async fn run_scan(&self, mode: ScanMode) -> Result<(ScanResult, ScanSummary), AppError> {
        let t0 = Instant::now();
        log::info!("扫描开始（模式：{:?}）", mode);

        let mut ctx = ScanContext::new(mode);
        self.collect_filesystem(&mut ctx).await?;
        self.load_db_state(&mut ctx).await?;
        diff_and_probe(&mut ctx).await?;
        self.persist(&mut ctx).await?;

        // 响应计数与 info 级总结一律由实际产出的扫描事件派生（不用落库计划的预测值）
        let counts = count_events(&ctx.events);
        // info 级总结：每次扫描一行、恰好七项、内容不随库规模增长。
        // 总数 = 扫描前库中卷数（阶段 2 存量卷 `ctx.db_volumes`）+ 实际新增数；无操作由恒等式得出、必然非负。
        let summary = summarize(ctx.db_volumes.len(), &ctx.events);
        log::info!("{}", summary.line(t0.elapsed()));

        Ok((
            ScanResult {
                added: counts.added,
                updated: counts.updated,
                removed: counts.removed,
            },
            summary,
        ))
    }
}

/// 扫描过程的中间状态：跨阶段传递的产物集中承载，避免阶段函数参数爆炸。
struct ScanContext {
    mode: ScanMode,
    /// 阶段1：文件系统遍历收集的卷条目。
    entries: Vec<Volume>,
    /// 阶段1：磁盘上出现的全部卷路径。
    disk_paths: HashSet<String>,
    /// 阶段2：存量卷 `source_path → (id, 签名, 指纹)`。
    db_volumes: HashMap<String, (i64, Option<String>, Option<String>)>,
    /// 阶段3：变动卷的探测结果（磁盘条目下标 → 探测值）。
    probes: HashMap<usize, VolumeProbe>,
    /// 阶段3：按新路径更新卷记录前的旧路径（卷 id → 旧路径），事件新旧路径判定的来源。
    old_path_by_id: HashMap<i64, String>,
    /// 阶段3：双键 diff 的落库计划。
    plan: DiffPlan,
    /// 阶段4：实际产出的扫描事件（落库后由计划与实际入库 id 构建）。
    events: Vec<VolumeEvent>,
}

impl ScanContext {
    fn new(mode: ScanMode) -> Self {
        Self {
            mode,
            entries: Vec::new(),
            disk_paths: HashSet::new(),
            db_volumes: HashMap::new(),
            probes: HashMap::new(),
            old_path_by_id: HashMap::new(),
            plan: DiffPlan::default(),
            events: Vec::new(),
        }
    }
}

impl LibraryService {
    /// 阶段1：遍历全部库根收集卷条目（只读文件系统元数据）。
    ///
    /// 并发遍历各库根（库根不存在按空处理），汇总条目与其磁盘路径集合写入上下文。
    /// 日志：`阶段1: 文件系统遍历完成`。
    async fn collect_filesystem(&self, ctx: &mut ScanContext) -> Result<(), AppError> {
        let stage_start = Instant::now();
        let roots: Vec<(i64, String)> =
            sqlx::query_as("SELECT id, path FROM library_root ORDER BY sort_order, id")
                .fetch_all(&self.pool)
                .await?;

        let mut entries: Vec<Volume> = Vec::new();
        let mut disk_paths: HashSet<String> = HashSet::new();

        // 并发遍历所有 root
        let tasks: Vec<_> = roots
            .iter()
            .map(|(root_id, root_path)| {
                let root_path = root_path.clone();
                let root_id = *root_id; // i64: Copy
                tokio::task::spawn_blocking(move || {
                    let root = Path::new(&root_path);
                    if root.exists() {
                        collect_entries(root_id, root)
                    } else {
                        Vec::new()
                    }
                })
            })
            .collect();

        for task in tasks {
            let batch = task.await.map_err(|e| AppError::Internal(e.to_string()))?;
            for e in batch {
                disk_paths.insert(e.source_path.clone());
                entries.push(e);
            }
        }

        log::debug!("阶段1: 文件系统遍历完成，共 {} 条目，耗时 {:?}", entries.len(), stage_start.elapsed());

        ctx.entries = entries;
        ctx.disk_paths = disk_paths;
        Ok(())
    }

    /// 阶段2：读取存量卷的 id、签名与指纹，建立 `source_path → (id, 签名, 指纹)` 映射。
    ///
    /// 存量指纹用于路径失配时的兜底匹配，签名用于路径命中后的变更判定。
    /// 日志：`阶段2: 数据库查询完成`。
    async fn load_db_state(&self, ctx: &mut ScanContext) -> Result<(), AppError> {
        let stage_start = Instant::now();
        let db_volumes: HashMap<String, (i64, Option<String>, Option<String>)> =
            sqlx::query_as::<_, (i64, String, Option<String>, Option<String>)>(
                "SELECT id, source_path, volume_stat_sig, content_fingerprint FROM volume",
            )
            .fetch_all(&self.pool)
            .await?
            .into_iter()
            .map(|(id, path, sig, fp)| (path, (id, sig, fp)))
            .collect();

        log::debug!("阶段2: 数据库查询完成，共 {} 已有卷，耗时 {:?}", db_volumes.len(), stage_start.elapsed());

        ctx.db_volumes = db_volumes;
        Ok(())
    }
}

/// 阶段3：双键 diff 与变动卷探测，产出落库计划。
///
/// 先做纯路径比对（第一段），再对路径未命中候选与签名预筛命中卷按路径探测（仅完整扫描，
/// 一次打开同时取指纹与页数；其余卷维持遍历不打开压缩包的现状），最后经指纹兜底决策
/// （完整扫描）或路径 diff（快速扫描）得出 `DiffPlan`；同时记录按新路径更新记录前的旧路径供事件使用。
/// 日志：`阶段3: 路径比对完成`、`卷探测完成`、`阶段3: 无事件项`；
/// 单个卷探测失败另记 warn（含卷路径，说明保持未索引与空指纹待重试）。
async fn diff_and_probe(ctx: &mut ScanContext) -> Result<(), AppError> {
    // 双键 diff 第一段：纯路径比对（用索引引用条目，避免借用冲突）
    let stage_start = Instant::now();
    let matched = match_by_path(&ctx.entries, &ctx.db_volumes, &ctx.disk_paths);
    log::debug!(
        "阶段3: 路径比对完成，命中 {} 未命中 {} 消失 {}，耗时 {:?}",
        ctx.entries.len() - matched.unmatched.len(),
        matched.unmatched.len(),
        matched.vanished.len(),
        stage_start.elapsed()
    );

    // 卷探测（仅完整扫描）：路径兜底候选与签名预筛命中卷按路径按需打开，一次打开同时取
    // 指纹（用于兜底匹配与指纹判定文件是否变化）与页数（顺带写入索引状态）；路径命中且签名未变
    // 的存量卷不参与（含指纹为空的存量卷）。探测失败的卷保持空指纹与未索引，待后续
    // 扫描 / 打开该卷时重试。
    let stage_start = Instant::now();
    let targets: Vec<usize> = match ctx.mode {
        ScanMode::Complete => complete_probe_targets(&matched),
        ScanMode::Quick => Vec::new(),
    };
    let probe_targets: Vec<(usize, VolumeKind, String)> = targets
        .into_iter()
        .map(|idx| {
            let e = &ctx.entries[idx];
            (idx, e.source_kind, e.source_path.clone())
        })
        .collect();

    let mut probes: HashMap<usize, VolumeProbe> = HashMap::new();
    if !probe_targets.is_empty() {
        // 分块投递阻塞任务控制并发打开压缩包的数量；结果按下标回填，顺序不影响指纹值
        const PROBE_CHUNK: usize = 16;
        let handles: Vec<_> = probe_targets
            .chunks(PROBE_CHUNK)
            .map(|chunk| {
                let chunk = chunk.to_vec();
                tokio::task::spawn_blocking(move || {
                    chunk
                        .into_iter()
                        .map(|(idx, kind, path)| {
                            let probe = probe_volume(kind, Path::new(&path));
                            (idx, kind, path, probe)
                        })
                        .collect::<Vec<_>>()
                })
            })
            .collect();
        for handle in handles {
            let chunk = handle.await.map_err(|e| AppError::Internal(e.to_string()))?;
            for (idx, kind, path, probe) in chunk {
                match probe {
                    Ok(probe) => {
                        probes.insert(idx, probe);
                    }
                    // 探测失败：源不可得（文件不存在 / 压缩包打不开 / 目录不可读），
                    // 该卷保持未索引与空指纹待重试；不阻塞扫描、不落失败标记
                    Err(_) => log::warn!(
                        "卷探测失败：{} {}（源不可得，保持未索引与空指纹，待重试）",
                        kind.as_str(),
                        path
                    ),
                }
            }
        }
    }
    log::debug!(
        "卷探测完成：目标 {}（未命中兜底候选 {} / 签名预筛命中 {}），成功 {}，耗时 {:?}",
        probe_targets.len(),
        matched.unmatched.len(),
        matched.sig_changed.len(),
        probes.len(),
        stage_start.elapsed()
    );

    // 双键 diff 第二段：指纹兜底决策（完整扫描，纯函数）或路径 diff 计划（快速扫描），
    // 产出落库计划；DB 写入按计划分段执行
    let stage_start = Instant::now();
    // 按新路径更新记录前的旧路径：事件需携带「新旧路径」，路径失配的存量卷记录即旧路径来源
    let old_path_by_id: HashMap<i64, String> = matched
        .vanished
        .iter()
        .map(|v| (v.id, v.source_path.clone()))
        .collect();
    let plan = match ctx.mode {
        ScanMode::Complete => plan_diff(&ctx.entries, matched, &probes),
        ScanMode::Quick => plan_quick(matched),
    };
    // 去重条目不产 info 事件：单独以「诊断项」记录，不与事件计数混写
    log::debug!(
        "阶段3: 诊断项：去重条目 {} 个，耗时 {:?}",
        plan.deduped.len(),
        stage_start.elapsed()
    );

    ctx.probes = probes;
    ctx.old_path_by_id = old_path_by_id;
    ctx.plan = plan;
    Ok(())
}

impl LibraryService {
    /// 阶段4：构建扫描事件并发布（`push` 内部完成事务、分发、提交、日志与延迟任务）。
    ///
    /// 扫描器不直接写 `volume` 行：全部写入由各领域处理方按事件类型分批承担（卷记录写入归卷域
    /// 处理方）。事件由计划、探测结果与旧路径构建后经发布入口 `push` 一次性处理——开事务 →
    /// 分发（与卷增删改同生共死，任一处理方出错即整体回滚）→ 提交 → 逐事件 info 日志 →
    /// 延迟任务。push 返回新增卷的实际入库 id：未入库（路径冲突）者不产事件、不计入摘要，
    /// 已入库者的真实 id 已由 push 记入逐事件日志。
    /// 日志：`阶段4: 事件计数`（由实际产出的事件派生）；提交耗时由 push 内部记 debug。
    async fn persist(&self, ctx: &mut ScanContext) -> Result<(), AppError> {
        let events_start = Instant::now();

        let built = build_events(&ctx.plan, &ctx.entries, &ctx.probes, &ctx.old_path_by_id);
        let outcome = self.events.push(&built).await?;

        // 用新增卷落库结果收敛新增事件：未入库（路径冲突）者不产事件、不计入摘要
        let mut added_cursor = 0usize;
        let mut events: Vec<VolumeEvent> = Vec::with_capacity(built.len());
        for event in built {
            match event {
                VolumeEvent::VolumeAdded(e) => {
                    if outcome.added_ids.get(added_cursor).copied().flatten().is_some() {
                        events.push(VolumeEvent::VolumeAdded(e));
                    }
                    added_cursor += 1;
                }
                other => events.push(other),
            }
        }

        let counts = count_events(&events);
        log::debug!(
            "阶段4: 事件计数：新增 {} 删除 {} 内容变更 {} 移动 {} 更名 {}，耗时 {:?}",
            counts.added,
            counts.removed,
            counts.content_changed,
            counts.moved,
            counts.renamed,
            events_start.elapsed()
        );

        ctx.events = events;
        Ok(())
    }
}

/// 路径匹配结果：双键 diff 的第一段（纯路径比对），同时界定指纹计算的目标。
struct PathMatched {
    /// 路径命中且 `volume_stat_sig` 变化 → 指纹判定候选（指纹判定的预筛结果）：
    /// (卷 id, 磁盘条目下标, 存量指纹)
    sig_changed: Vec<(i64, usize, Option<String>)>,
    /// 路径未命中的磁盘条目下标：指纹兜底候选
    unmatched: Vec<usize>,
    /// 绑定路径消失的存量卷：指纹匹配候选，未被指纹匹配到则真删除
    vanished: Vec<VanishedVolume>,
    /// 仍存活卷（路径命中）的存量指纹集合：去重判定的初始存活索引，空指纹不计入
    alive_fingerprints: HashSet<String>,
}

/// 绑定路径消失的存量卷。
struct VanishedVolume {
    id: i64,
    /// 原绑定路径（移动事件的 `old_path` 来源）。
    source_path: String,
    /// 存量指纹；为空不参与兜底匹配（该卷只能真删除）
    fingerprint: Option<String>,
}

/// 双键 diff 的决策结果：`scan_all_roots` 按计划分段写入 DB。
#[derive(Default)]
struct DiffPlan {
    /// 内容变更（路径命中、签名预筛命中且指纹变化，或指纹不可得）：(卷 id, 磁盘条目下标)
    to_update: Vec<(i64, usize)>,
    /// 按指纹匹配到新路径后更新卷记录：(卷 id, 磁盘条目下标)。卷 id 不变，改绑到条目路径。
    to_move: Vec<(i64, usize)>,
    /// 真新增的磁盘条目下标
    to_add: Vec<usize>,
    /// 去重忽略（不入库）的磁盘条目下标
    deduped: Vec<usize>,
    /// 真删除的卷 id（被指纹匹配接续的消失卷不在此列）
    to_remove: Vec<i64>,
}

/// 双键 diff 第一段——纯路径比对（无 IO）。
///
/// 磁盘路径与库路径相等即命中：签名变化记为指纹判定候选（附存量指纹），
/// 未变化不动（预筛零成本跳过）；
/// 未命中的磁盘条目与绑定路径消失的存量卷分别是指纹兜底的两端，
/// 存活卷的存量指纹同时作为去重判定的初始存活索引。
fn match_by_path(
    entries: &[Volume],
    db_volumes: &HashMap<String, (i64, Option<String>, Option<String>)>,
    disk_paths: &HashSet<String>,
) -> PathMatched {
    let mut matched = PathMatched {
        sig_changed: Vec::new(),
        unmatched: Vec::new(),
        vanished: Vec::new(),
        alive_fingerprints: HashSet::new(),
    };
    for (idx, entry) in entries.iter().enumerate() {
        match db_volumes.get(&entry.source_path) {
            Some((id, sig, fp)) => {
                if sig.as_deref() != entry.volume_stat_sig.as_deref() {
                    matched.sig_changed.push((*id, idx, fp.clone()));
                }
                if let Some(fp) = fp {
                    matched.alive_fingerprints.insert(fp.clone());
                }
            }
            None => matched.unmatched.push(idx),
        }
    }
    for (path, (id, _, fp)) in db_volumes {
        if !disk_paths.contains(path.as_str()) {
            matched.vanished.push(VanishedVolume {
                id: *id,
                source_path: path.clone(),
                fingerprint: fp.clone(),
            });
        }
    }
    // 库路径来自 HashMap 遍历，输出前按 id 升序，保证结果与查询顺序无关
    matched.vanished.sort_by_key(|v| v.id);
    matched
}

/// 完整扫描的卷探测目标：路径未命中条目与签名预筛命中条目的下标（去重后）。
///
/// 探测一次打开同时给出指纹与页数。路径命中且签名未变的存量卷不在目标内——指纹为空的
/// 存量卷也不在此补算，其指纹只经打开层统一契约在打开卷时补算，避免扫描期为存量卷逐个打开压缩包。
fn complete_probe_targets(matched: &PathMatched) -> Vec<usize> {
    let mut seen: HashSet<usize> = HashSet::new();
    matched
        .unmatched
        .iter()
        .copied()
        .chain(matched.sig_changed.iter().map(|&(_, idx, _)| idx))
        .filter(|idx| seen.insert(*idx))
        .collect()
}

/// 快速扫描的落库计划：纯文件系统路径 diff。
///
/// 路径未命中条目真新增、绑定路径消失卷真删除，移动表现为「删除 + 新增」；
/// 路径命中卷一律不动——不打开压缩包无法判定内容，回写新签名会使后续完整扫描的
/// 签名预筛漏判内容变更，而重置索引又无法同时写回新指纹（会丢移动识别所需的身份）。
/// 不算指纹，无按指纹更新卷记录、无去重。
fn plan_quick(matched: PathMatched) -> DiffPlan {
    DiffPlan {
        to_update: Vec::new(),
        to_move: Vec::new(),
        to_add: matched.unmatched,
        deduped: Vec::new(),
        to_remove: matched.vanished.iter().map(|v| v.id).collect(),
    }
}

/// 扫描事件的分类计数：全部由实际产出的 `events` 派生（阶段日志与 API 摘要的唯一来源）。
struct EventCounts {
    added: u32,
    /// API 摘要 `updated`：内容变更 ∪ 移动 ∪ 改名涉及的卷数，同一卷命中多个向量只计一次。
    updated: u32,
    removed: u32,
    moved: u32,
    renamed: u32,
    content_changed: u32,
}

/// 按事件类型统计实际产出的事件数，并计算 `updated` 并集口径。
///
/// 去重条目不产事件，自然不计入；指纹未变（文件未变）的路径命中卷同样不产事件。移动与改名是
/// 同一批被指纹匹配接续的卷的两个向量，明细（`moved` / `renamed`）各计一次而 `updated` 按卷去重。
fn count_events(events: &[VolumeEvent]) -> EventCounts {
    let count_of =
        |t: VolumeEventType| events.iter().filter(|e| e.event_type() == t).count() as u32;
    let updated: HashSet<i64> = events
        .iter()
        .filter_map(|e| match e {
            VolumeEvent::VolumeContentChanged(p) => Some(p.id),
            VolumeEvent::VolumeMoved(p) => Some(p.id),
            VolumeEvent::VolumeRenamed(p) => Some(p.id),
            _ => None,
        })
        .collect();
    EventCounts {
        added: count_of(VolumeEventType::VolumeAdded),
        updated: updated.len() as u32,
        removed: count_of(VolumeEventType::VolumeRemoved),
        moved: count_of(VolumeEventType::VolumeMoved),
        renamed: count_of(VolumeEventType::VolumeRenamed),
        content_changed: count_of(VolumeEventType::VolumeContentChanged),
    }
}

/// info 级扫描总结的固定七项（顺序固定，内容不随库规模增长）。
///
/// 恒等式：`总数 = 新增 + 删除 + 修改 + 无操作`。新增 / 删除 / 修改 / 移动 / 更名
/// 五项一律由实际产出的扫描事件派生；`total` 见 [`summarize`]；`noop` 由恒等式回推、必然非负。
struct ScanSummary {
    /// 本次扫描涉及的卷总数 = 扫描前库中卷数 + 新增数。不是阶段 1 遍历到的条目数
    /// （条目数只在 debug 级阶段 1 行输出）。
    total: u32,
    /// 实际入库的新卷数（`VolumeAdded` 事件数）。
    added: u32,
    /// 真删除的存量卷数（`VolumeRemoved` 事件数）。
    removed: u32,
    /// 修改：内容变更 ∪ 移动 ∪ 更名涉及的卷数（同一卷命中多个向量只计一次）。
    changed: u32,
    /// 移动向量细分（`VolumeMoved` 事件数；与更名可同卷各计一次）。
    moved: u32,
    /// 更名向量细分（`VolumeRenamed` 事件数）。
    renamed: u32,
    /// 无操作 = 总数 − 新增 − 删除 − 修改（由恒等式得出，必然非负）：
    /// 涵盖未变动的存量卷；去重条目与指纹未变的路径命中卷不产事件，也不进任何计数。
    noop: u32,
}

impl ScanSummary {
    /// 渲染 info 级总结行：恰好七项 + 耗时，顺序与文案固定，不含去重等诊断信息。
    fn line(&self, elapsed: std::time::Duration) -> String {
        format!(
            "扫描完成：总数 {}，新增 {}，删除 {}，修改 {}，移动 {}，更名 {}，无操作 {}，耗时 {:?}",
            self.total,
            self.added,
            self.removed,
            self.changed,
            self.moved,
            self.renamed,
            self.noop,
            elapsed,
        )
    }
}

/// 由「扫描前库中卷数 + 实际新增数」得出的总数与实际产出的扫描事件派生固定七项总结。
///
/// 恒等式：`总数 = 新增 + 删除 + 修改 + 无操作`——
/// - `总数` = `db_volume_count`（扫描前库中卷数，取阶段 2 的存量卷 `ctx.db_volumes` 规模）+ `新增`，
///   即本次扫描涉及的卷总数，不是阶段 1 遍历到的条目数（条目数只在 debug 级阶段 1 行输出）；
/// - `新增` = `VolumeAdded` 事件数（实际入库）；
/// - `删除` = `VolumeRemoved` 事件数（真删除）；
/// - `修改` = 内容变更 ∪ 移动 ∪ 更名事件涉及的去重卷 id 数（同一卷只计一次）；
/// - `移动` / `更名` 为向量细分（同一卷两段都变时各计一次，两项之和可大于 `修改`）；
/// - `无操作` 由恒等式回推 = `总数 − 新增 − 删除 − 修改`，故必然非负。
///
/// 被真删除的存量卷计入 `删除`（扫描前库中卷数已含它们），因此「删空」等场景恒等式依然闭合。
fn summarize(db_volume_count: usize, events: &[VolumeEvent]) -> ScanSummary {
    let counts = count_events(events);
    let total = db_volume_count as u32 + counts.added;
    // 修改 = 内容变更 ∪ 移动 ∪ 更名按卷去重后的并集口径（`count_events` 的 updated 即该并集）
    let changed = counts.updated;
    // 无操作由恒等式回推；口径正确时不会下溢（saturating 仅作防御，恒等式断言兜底）
    let noop = total
        .saturating_sub(counts.added)
        .saturating_sub(counts.removed)
        .saturating_sub(changed);
    debug_assert_eq!(
        total,
        counts.added + counts.removed + changed + noop,
        "扫描总结恒等式被破坏：总数 != 新增 + 删除 + 修改 + 无操作"
    );
    ScanSummary {
        total,
        added: counts.added,
        removed: counts.removed,
        changed,
        moved: counts.moved,
        renamed: counts.renamed,
        noop,
    }
}

/// 双键 diff 第二段——指纹兜底决策（纯函数，无 IO）。
///
/// `entry_probes` 为按下标的卷探测结果：命中即探测成功（指纹可用），缺席即探测失败
/// （清单不可得，指纹视为空）。
///
/// 决策顺序与确定性规则：
/// - 更新消失卷优先于副本去重：新路径指纹同时命中消失的卷与存活的卷时，
///   优先更新消失的那条卷记录（而不是把新路径当作副本忽略）——延续消失卷的 id，
///   以 id 为锚的阅读进度、缩略图与关联随卷保留
/// - 确定性配对：指纹相等的消失卷与新路径各自成组，按指纹字节序逐组处理，
///   组内消失卷按卷 id 升序、新路径按路径字节序升序，逐一配对——id 升序即
///   入库先后，与「先入库者持有绑定」同向
/// - 配对后剩余的新路径按同序判定：指纹命中存活索引 → 去重忽略；否则真新增，
///   并把指纹登记进存活索引——同轮扫描出现的多个同内容路径只有按序第一个入库
/// - 未被指纹匹配到的消失卷真删除；指纹为 `None` 的条目与消失卷都不参与兜底匹配，
///   分别按真新增 / 真删除处理
/// - 签名预筛命中卷的指纹判定：指纹变化或任一侧不可得 → 内容变更（`to_update`，产
///   `VolumeContentChanged` 事件）；指纹未变 → 文件未变，不产事件、不写库
fn plan_diff(
    entries: &[Volume],
    matched: PathMatched,
    entry_probes: &HashMap<usize, VolumeProbe>,
) -> DiffPlan {
    // 指纹分组；组内排序保证多消失卷 / 多新路径交叉时配对结果唯一
    let mut vanished_by_fp: BTreeMap<&str, Vec<i64>> = BTreeMap::new();
    for v in &matched.vanished {
        if let Some(fp) = v.fingerprint.as_deref() {
            vanished_by_fp.entry(fp).or_default().push(v.id);
        }
    }
    for ids in vanished_by_fp.values_mut() {
        ids.sort_unstable();
    }

    let mut candidates_by_fp: BTreeMap<&str, Vec<usize>> = BTreeMap::new();
    for &idx in &matched.unmatched {
        if let Some(probe) = entry_probes.get(&idx) {
            candidates_by_fp
                .entry(probe.fingerprint.as_str())
                .or_default()
                .push(idx);
        }
    }
    for idxs in candidates_by_fp.values_mut() {
        idxs.sort_by(|a, b| {
            entries[*a]
                .source_path
                .as_bytes()
                .cmp(entries[*b].source_path.as_bytes())
        });
    }

    let mut alive: HashSet<String> = matched.alive_fingerprints;
    let mut to_move: Vec<(i64, usize)> = Vec::new();
    let mut paired: HashSet<usize> = HashSet::new();
    for (fp, ids) in &vanished_by_fp {
        if let Some(idxs) = candidates_by_fp.get(*fp) {
            for (&id, &idx) in ids.iter().zip(idxs.iter()) {
                to_move.push((id, idx));
                paired.insert(idx);
                // 被指纹匹配接续的卷在新路径继续存活，登记指纹供后续去重判定
                alive.insert((*fp).to_string());
            }
        }
    }

    // 剩余候选：去重 / 真新增（遍历序 = 指纹、路径字节序，先入库者持有绑定）
    let mut to_add: Vec<usize> = Vec::new();
    let mut deduped: Vec<usize> = Vec::new();
    for idxs in candidates_by_fp.values() {
        for &idx in idxs {
            if paired.contains(&idx) {
                continue;
            }
            let fp = entry_probes
                .get(&idx)
                .map(|p| p.fingerprint.as_str())
                .unwrap_or_default();
            if alive.contains(fp) {
                deduped.push(idx);
            } else {
                to_add.push(idx);
                alive.insert(fp.to_string());
            }
        }
    }
    // 探测失败（缺席）的条目不参与兜底匹配，按真新增处理
    to_add.extend(
        matched
            .unmatched
            .iter()
            .copied()
            .filter(|&idx| !entry_probes.contains_key(&idx)),
    );

    let moved_ids: HashSet<i64> = to_move.iter().map(|&(id, _)| id).collect();
    let to_remove = matched
        .vanished
        .iter()
        .filter(|v| !moved_ids.contains(&v.id))
        .map(|v| v.id)
        .collect();

    // 指纹判定（纯函数）：预筛命中的卷以本次重算指纹与存量指纹比对——指纹变化即文件变了，
    // 按内容变更处理；存量或重算任一侧为 `None`（清单打不开）时无法证明文件未变，同样保守
    // 按内容变更处理（重置 + 清缓存，待下次扫描重试）。指纹未变即文件未变，不产事件、不写库
    // （库中签名保持旧值，该卷下一轮完整扫描会被再次探测）
    let mut to_update: Vec<(i64, usize)> = Vec::new();
    for (id, idx, old_fp) in matched.sig_changed {
        let new_fp = entry_probes.get(&idx).map(|p| p.fingerprint.as_str());
        let unchanged = match (old_fp.as_deref(), new_fp) {
            (Some(old), Some(new)) => old == new,
            _ => false,
        };
        if !unchanged {
            to_update.push((id, idx));
        }
    }

    DiffPlan {
        to_update,
        to_move,
        to_add,
        deduped,
        to_remove,
    }
}

/// 由落库计划构建扫描事件（变更联动批量分发的输入）。
///
/// 被指纹匹配更新记录的条目按卷的绝对路径独立判定两个变更向量：目录部分（绝对路径父目录）变化产
/// `VolumeMoved`（旧路径取自路径失配的存量卷记录、新路径取自磁盘条目），卷自身名字部分
/// （`display_title`）变化产 `VolumeRenamed`（旧标题由旧路径的 `file_stem` 得出、新标题取自
/// 磁盘条目）；原地改名只产改名事件、纯移动只产移动事件、目录与名字都变则两个事件都产。
/// 路径确实变了（旧路径消失、新路径出现）但目录与卷自身名字两段都没变时（典型：仅扩展名
/// 大小写变化），仍按移动事件表达——`to_move` 的每个条目都必须在事件层被表达、卷记录必须
/// 改绑到新路径，不得出现「已匹配但无事件、无写入」的情形。
///
/// - 内容变更：指纹变化或指纹不可得的路径命中卷产出，携带本次探测结果（指纹与页数；
///   探测失败为 `None`，由联动动作写空值待重试）与卷记录元数据；指纹未变（文件未变）不产事件
/// - 新增：载荷携带磁盘条目快照与探测结果（不含 id）；实际 id 由卷域处理方落库后回填
/// - 去重条目与按新路径更新卷记录的条目不产出删除 / 新增事件
fn build_events(
    plan: &DiffPlan,
    entries: &[Volume],
    probes: &HashMap<usize, VolumeProbe>,
    old_path_by_id: &HashMap<i64, String>,
) -> Vec<VolumeEvent> {
    let mut events: Vec<VolumeEvent> = Vec::new();
    for &(id, idx) in &plan.to_move {
        let Some(old_path) = old_path_by_id.get(&id) else {
            continue;
        };
        let entry = &entries[idx];
        let new_path = entry.source_path.as_str();
        let snapshot = VolumeSnapshot::from(entry);
        // 移动：绝对路径父目录变化（跨库根时相对路径可能相同，绝对父目录仍不同）
        let parent_changed = Path::new(old_path).parent() != Path::new(new_path).parent();
        // 改名：卷自身名字部分变化（display_title 口径，与 collect_entries 同源）
        let old_title = display_title_of(Path::new(old_path));
        let new_title = entry.display_title.clone();
        let renamed = old_title != new_title;
        if parent_changed {
            events.push(VolumeEvent::VolumeMoved(VolumeMovedEvent {
                id,
                old_path: old_path.clone(),
                new_path: new_path.to_string(),
                snapshot: snapshot.clone(),
            }));
        }
        if renamed {
            events.push(VolumeEvent::VolumeRenamed(VolumeRenamedEvent {
                id,
                old_title,
                new_title,
                snapshot: snapshot.clone(),
            }));
        }
        if !parent_changed && !renamed {
            // 路径确实变了但目录与卷自身名字两段都没变：仍须改绑卷记录，按移动事件表达
            events.push(VolumeEvent::VolumeMoved(VolumeMovedEvent {
                id,
                old_path: old_path.clone(),
                new_path: new_path.to_string(),
                snapshot,
            }));
        }
    }
    for &(id, idx) in &plan.to_update {
        events.push(VolumeEvent::VolumeContentChanged(VolumeContentChangedEvent {
            id,
            snapshot: VolumeSnapshot::from(&entries[idx]),
            probe: probes.get(&idx).cloned(),
        }));
    }
    for &idx in &plan.to_add {
        events.push(VolumeEvent::VolumeAdded(VolumeAddedEvent {
            snapshot: VolumeSnapshot::from(&entries[idx]),
            probe: probes.get(&idx).cloned(),
        }));
    }
    events.extend(
        plan.to_remove
            .iter()
            .map(|&id| VolumeEvent::VolumeRemoved(VolumeRemovedEvent { id })),
    );
    events
}

/// 卷显示标题：容器卷取去扩展名的文件名、目录卷取目录名（即路径的 `file_stem`）。
///
/// 扫描落库（新增 / 按新路径更新卷记录 / 内容变更）与移动 / 改名事件的新旧标题判定共用同一口径。
fn display_title_of(path: &Path) -> String {
    path.file_stem().unwrap_or_default().to_string_lossy().to_string()
}

/// 扫描条目：相对库根的路径（统一 "/" 分隔）、是否目录、文件字节数（目录为 0）。
struct ScanEntry {
    path: String,
    is_dir: bool,
    size: u64,
}

/// 识别结果：卷的相对路径、卷类型、disk_usage。
#[derive(Debug, PartialEq, Eq)]
struct ClassifiedVolume {
    path: String,
    kind: VolumeKind,
    disk_usage: i64,
}

/// 相对路径的父目录：`"A/B"` → `"A"`，库根直属条目 → 空串。
fn parent_dir(path: &str) -> &str {
    path.rfind('/').map(|i| &path[..i]).unwrap_or("")
}

/// 相对路径的末段名字（文件名 / 目录名）。
fn base_name(path: &str) -> &str {
    path.rsplit('/').next().unwrap_or(path)
}

/// 仅看扩展名解析卷类型（大小写不敏感）。调用前提：路径的文件系统类型已判定；
/// 本函数不判断 `is_file()`/`is_dir()`。未识别扩展名一律落到 `Folder`。
fn kind_from_path(path: &Path) -> VolumeKind {
    match path
        .extension()
        .and_then(|e| e.to_str())
        .unwrap_or("")
        .to_lowercase()
        .as_str()
    {
        "zip" => VolumeKind::Zip,
        "7z" => VolumeKind::SevenZ,
        "rar" => VolumeKind::Rar,
        _ => VolumeKind::Folder,
    }
}

/// 由扫描条目识别卷，返回按相对路径自然排序并去重后的卷清单。
///
/// 判定规则：
/// - 文件按 [`kind_from_path`] 解析容器类型（大小写不敏感）→ 容器卷，
///   `disk_usage` 取文件字节数
/// - 图片文件（[`is_image_filename`]，与页集合同一份扩展名清单，含 `tif`/`tiff`）
///   计入其父目录的直属图片字节；父目录为库根（空串）的图片不构成卷、不计入任何目录
/// - 目录条目标记其父目录「含子目录」；库根自身不是任何目录的直属子目录，不参与
/// - folder 卷 = 有直属图片且不含子目录的目录，`disk_usage` 取直属图片字节和
fn classify_entries(entries: &[ScanEntry]) -> Vec<ClassifiedVolume> {
    // 直属含图片的目录 → 直属图片字节总量（folder 卷 disk_usage 来源）
    let mut image_parents: HashMap<String, u64> = HashMap::new();
    // 直属含子目录的目录集合：识别排除项（卷内不允许再分层）
    let mut parents_with_subdirs: HashSet<String> = HashSet::new();
    let mut volumes: Vec<ClassifiedVolume> = Vec::new();

    for entry in entries {
        if entry.is_dir {
            if entry.path.is_empty() {
                continue;
            }
            parents_with_subdirs.insert(parent_dir(&entry.path).to_string());
            continue;
        }

        let kind = kind_from_path(Path::new(&entry.path));
        if kind != VolumeKind::Folder {
            volumes.push(ClassifiedVolume {
                path: entry.path.clone(),
                kind,
                disk_usage: entry.size as i64,
            });
            continue;
        }
        if is_image_filename(base_name(&entry.path)) {
            let parent = parent_dir(&entry.path);
            // 库根直属图片不构成卷，不计入任何目录的直属图片量
            if !parent.is_empty() {
                *image_parents.entry(parent.to_string()).or_insert(0) += entry.size;
            }
        }
    }

    // folder 卷候选 = 直属含图 且 直属无子目录；含图子目录独立成卷，父目录失格
    volumes.extend(
        image_parents
            .into_iter()
            .filter(|(dir, _)| !parents_with_subdirs.contains(dir.as_str()))
            .map(|(path, bytes)| ClassifiedVolume {
                path,
                kind: VolumeKind::Folder,
                disk_usage: bytes as i64,
            }),
    );
    volumes.sort_by(|a, b| natord::compare(&a.path, &b.path));
    volumes.dedup_by(|a, b| a.path == b.path);
    volumes
}

/// 相对路径字符串 → 遍历时该条目的精确绝对路径。
///
/// 取遍历映射中的原生路径（保留平台分隔符与原始文件名字节），用于卷的元数据、`source_path`、
/// `path_under_library_root` 与显示标题——相对路径字符串经 `to_string_lossy` 生成，直接
/// 拼回库根会丢失原生分隔符与非 UTF-8 文件名的原字节，取不到对应条目。映射缺失
/// （相对路径并非来自本轮遍历）时按 `/` 分段拼回库根下的路径兜底。
fn absolute_path_of(root: &Path, rel: &str, walked: &HashMap<String, PathBuf>) -> PathBuf {
    if let Some(path) = walked.get(rel) {
        return path.clone();
    }
    if rel.is_empty() {
        return root.to_path_buf();
    }
    rel.split('/')
        .fold(root.to_path_buf(), |acc, seg| acc.join(seg))
}

/// 遍历库根收集卷条目（只读文件系统元数据，不打开压缩包）。
///
/// 本函数是 IO 薄层：walkdir 遍历库根取条目与元数据（相对库根的路径统一 `/` 分隔、目录
/// 大小记 0），识别判定交给 [`classify_entries`]；对每个识别结果补 `mtime_ns` /
/// `volume_stat_sig` / `display_title` / `path_under_library_root`（卷所在父目录相对库根的
/// 路径，不含卷自身名字，卷直接在库根下为空串）后组装为卷条目。遍历时一并登记
/// 「相对路径 → 精确绝对路径」，组装期经 [`absolute_path_of`] 取回该路径。
fn collect_entries(root_id: i64, root: &Path) -> Vec<Volume> {
    let mut scan_entries: Vec<ScanEntry> = Vec::new();
    // 相对路径字符串 → 遍历时的精确绝对路径（组装期取回原生分隔符与原始文件名）
    let mut walked: HashMap<String, PathBuf> = HashMap::new();
    for entry in walkdir::WalkDir::new(root)
        .into_iter()
        .filter_map(|e| e.ok())
    {
        let file_type = entry.file_type();
        let is_dir = file_type.is_dir();
        if !is_dir && !file_type.is_file() {
            continue;
        }
        let rel = entry.path().strip_prefix(root).unwrap_or(entry.path());
        let path = rel
            .components()
            .filter_map(|c| match c {
                Component::Normal(seg) => Some(seg.to_string_lossy().to_string()),
                _ => None,
            })
            .collect::<Vec<_>>()
            .join("/");
        let size = if is_dir {
            0
        } else {
            entry.metadata().map(|m| m.len()).unwrap_or(0)
        };
        walked.insert(path.clone(), entry.path().to_path_buf());
        scan_entries.push(ScanEntry { path, is_dir, size });
    }

    classify_entries(&scan_entries)
        .into_iter()
        .map(|v| {
            let abs = absolute_path_of(root, &v.path, &walked);
            let meta = std::fs::metadata(&abs).ok();
            let mtime_ns = meta
                .as_ref()
                .and_then(|m| m.modified().ok())
                .and_then(|t| t.duration_since(std::time::UNIX_EPOCH).ok())
                .map(|d| d.as_nanos() as i64);
            let stat_sig = meta.as_ref().map(|m| {
                let size = m.len();
                format!("{}|{}", size, mtime_ns.unwrap_or(0))
            });

            Volume {
                id: 0,
                source_path: abs.to_string_lossy().to_string(),
                library_root_id: Some(root_id),
                // 卷所在父目录相对库根：压缩包取所在目录、目录卷取自身父目录（卷自身名字不计）
                path_under_library_root: relative_parent_dir(root, &abs),
                source_kind: v.kind,
                display_title: display_title_of(&abs),
                page_count: 0,
                disk_usage: v.disk_usage,
                indexed: 0,
                failure_mask: 0,
                mtime_ns,
                volume_stat_sig: stat_sig,
                // 遍历期恒为空：指纹只在完整扫描对部分候选卷计算，或经打开层统一契约在打开卷时补算
                content_fingerprint: None,
                created_at: String::new(),
                updated_at: String::new(),
            }
        })
        .collect()
}

#[cfg(test)]
mod tests {
    use super::*;

    use crate::models::volume::VolumeProbe;

    fn make_entry(path: &str, sig: Option<&str>) -> Volume {
        Volume {
            id: 0,
            source_path: path.to_string(),
            library_root_id: Some(1),
            path_under_library_root: path.to_string(),
            source_kind: VolumeKind::Zip,
            display_title: String::new(),
            page_count: 0,
            disk_usage: 0,
            indexed: 0,
            failure_mask: 0,
            mtime_ns: None,
            volume_stat_sig: sig.map(|s| s.to_string()),
            content_fingerprint: None,
            created_at: String::new(),
            updated_at: String::new(),
        }
    }

    fn db_row(id: i64, sig: Option<&str>, fp: Option<&str>) -> (i64, Option<String>, Option<String>) {
        (id, sig.map(|s| s.to_string()), fp.map(|f| f.to_string()))
    }

    /// 计数 / 汇总测试用的占位卷条目快照（字段内容与计数无关）。
    fn snap() -> VolumeSnapshot {
        VolumeSnapshot {
            source_path: "/r/v.zip".into(),
            library_root_id: 1,
            disk_usage: 0,
            path_under_library_root: String::new(),
            source_kind: VolumeKind::Zip,
            display_title: "v".into(),
            mtime_ns: None,
            volume_stat_sig: None,
        }
    }

    /// 构造 `PathMatched`：指纹兜底决策测试只关心第二段的输入。
    /// 消失卷元组为 `(id, 原路径, 存量指纹)`；签名预筛命中元组为 `(id, 下标, 存量指纹)`。
    fn matched_with(
        sig_changed: Vec<(i64, usize, Option<&str>)>,
        unmatched: Vec<usize>,
        vanished: Vec<(i64, &str, Option<&str>)>,
        alive: &[&str],
    ) -> PathMatched {
        PathMatched {
            sig_changed: sig_changed
                .into_iter()
                .map(|(id, idx, fp)| (id, idx, fp.map(|f| f.to_string())))
                .collect(),
            unmatched,
            vanished: vanished
                .into_iter()
                .map(|(id, path, fp)| VanishedVolume {
                    id,
                    source_path: path.to_string(),
                    fingerprint: fp.map(|f| f.to_string()),
                })
                .collect(),
            alive_fingerprints: alive.iter().map(|s| s.to_string()).collect(),
        }
    }

    /// 探测结果映射（下标 → 探针）：`None` 表示探测失败，与真实探测的「失败即缺席」同口径。
    /// 页数用固定占位值——diff 决策不读页数（页数只影响落库列）。
    fn probes_of(pairs: &[(usize, Option<&str>)]) -> HashMap<usize, VolumeProbe> {
        pairs
            .iter()
            .filter_map(|&(idx, fp)| {
                fp.map(|f| {
                    (
                        idx,
                        VolumeProbe {
                            fingerprint: f.to_string(),
                            page_count: 2,
                        },
                    )
                })
            })
            .collect()
    }

    /// 按被测函数归组：测试路径为 `services::library::scan::tests::match_by_path::<用例>`。
    mod match_by_path {
        use super::*;

        #[test]
        fn path_match_separates_hit_change_unmatched_and_vanished() {
            let entries = vec![
                make_entry("/r/a.zip", Some("1|100")),   // 命中，签名未变
                make_entry("/r/b.zip", Some("2|200")),   // 命中，签名变化
                make_entry("/r/new.zip", Some("3|300")), // 新路径
            ];
            let mut db = HashMap::new();
            db.insert("/r/a.zip".to_string(), db_row(1, Some("1|100"), Some("zip:x")));
            db.insert("/r/b.zip".to_string(), db_row(2, Some("old"), None));
            db.insert("/r/gone.zip".to_string(), db_row(3, Some("g"), Some("zip:g")));
            db.insert("/r/empty.zip".to_string(), db_row(4, Some("e"), None));
            let disk: HashSet<String> = entries.iter().map(|e| e.source_path.clone()).collect();

            let m = match_by_path(&entries, &db, &disk);
            assert_eq!(
                m.sig_changed,
                vec![(2, 1, None)],
                "签名变化记为指纹判定候选，附存量指纹"
            );
            assert_eq!(m.unmatched, vec![2]);
            assert_eq!(
                m.vanished.iter().map(|v| v.id).collect::<Vec<_>>(),
                vec![3, 4],
                "绑定路径消失的存量卷进入兜底段"
            );
            // 存活指纹索引只含路径命中卷的存量指纹，消失卷指纹不计入
            assert!(m.alive_fingerprints.contains("zip:x"));
            assert!(!m.alive_fingerprints.contains("zip:g"));
        }
    }

    /// 按被测函数归组：测试路径为 `services::library::scan::tests::plan_diff::<用例>`。
    mod plan_diff {
        use super::*;

        #[test]
        fn vanished_plus_same_fingerprint_entry_takes_over_keeping_id() {
            let entries = vec![make_entry("/r/renamed.zip", Some("9|900"))];
            let m = matched_with(vec![], vec![0], vec![(7, "/r/old.zip", Some("zip:x"))], &[]);
            let plan = plan_diff(&entries, m, &probes_of(&[(0, Some("zip:x"))]));
            assert_eq!(plan.to_move, vec![(7, 0)], "同指纹更新卷记录：id 不变、原地改绑");
            assert!(plan.to_add.is_empty());
            assert!(plan.deduped.is_empty());
            assert!(plan.to_remove.is_empty(), "被指纹匹配接续的卷必须从删除集合移除");
        }

        #[test]
        fn duplicate_fingerprint_of_alive_volume_is_deduped() {
            let entries = vec![make_entry("/r/copy.zip", Some("5|500"))];
            let m = matched_with(vec![], vec![0], vec![], &["zip:x"]);
            let plan = plan_diff(&entries, m, &probes_of(&[(0, Some("zip:x"))]));
            assert_eq!(plan.deduped, vec![0]);
            assert!(plan.to_add.is_empty());
            assert!(plan.to_remove.is_empty());
        }

        #[test]
        fn unmatched_fingerprint_without_any_db_match_is_added() {
            let entries = vec![make_entry("/r/new.zip", Some("1|1"))];
            let m = matched_with(vec![], vec![0], vec![], &[]);
            let plan = plan_diff(&entries, m, &probes_of(&[(0, Some("zip:y"))]));
            assert_eq!(plan.to_add, vec![0]);
            assert!(plan.deduped.is_empty());
            assert!(plan.to_move.is_empty());
            assert!(plan.to_remove.is_empty());
        }

        #[test]
        fn vanished_without_takeover_candidate_is_removed() {
            let entries = vec![];
            let m = matched_with(vec![], vec![], vec![(9, "/r/gone.zip", Some("zip:g"))], &[]);
            let plan = plan_diff(&entries, m, &HashMap::new());
            assert_eq!(plan.to_remove, vec![9]);
        }

        #[test]
        fn taken_over_volume_is_excluded_from_removal() {
            let entries = vec![make_entry("/r/back.zip", Some("3|3"))];
            let m = matched_with(
                vec![],
                vec![0],
                vec![(6, "/r/back.zip", Some("zip:x")), (8, "/r/gone.zip", Some("zip:g"))],
                &[],
            );
            let plan = plan_diff(&entries, m, &probes_of(&[(0, Some("zip:x"))]));
            assert_eq!(plan.to_move, vec![(6, 0)]);
            assert_eq!(plan.to_remove, vec![8], "只有未被指纹匹配到的消失卷进入删除集合");
        }

        #[test]
        fn move_and_content_change_coexist() {
            let entries = vec![
                make_entry("/r/renamed.zip", Some("9|900")), // 指纹匹配更新卷记录
                make_entry("/r/edited.zip", Some("4|400")),  // 路径命中、签名变化、指纹变化
            ];
            let m = matched_with(
                vec![(3, 1, Some("zip:c"))],
                vec![0],
                vec![(7, "/r/renamed.zip", Some("zip:x"))],
                &["zip:c"], // 内容变更卷的存量指纹仍属存活索引
            );
            let plan = plan_diff(&entries, m, &probes_of(&[(0, Some("zip:x")), (1, Some("zip:d"))]));
            assert_eq!(plan.to_move, vec![(7, 0)]);
            assert_eq!(plan.to_update, vec![(3, 1)]);
            assert!(plan.to_add.is_empty());
            assert!(plan.to_remove.is_empty());
        }

        #[test]
        fn sig_change_with_unchanged_fingerprint_is_ignored() {
            // 签名变化但指纹未变（清单未变）：文件没变，不按内容变更处理、不产事件、不写库
            let entries = vec![make_entry("/r/a.zip", Some("2|200"))];
            let m = matched_with(vec![(3, 0, Some("zip:x"))], vec![], vec![], &[]);
            let probes = probes_of(&[(0, Some("zip:x"))]);
            let plan = plan_diff(&entries, m, &probes);
            assert!(plan.to_update.is_empty(), "指纹未变不应重置索引状态");
            assert!(plan.to_move.is_empty());
            assert!(plan.to_remove.is_empty());
            assert!(
                build_events(&plan, &entries, &probes, &HashMap::new()).is_empty(),
                "指纹未变（文件未变）不产任何事件"
            );
        }

        #[test]
        fn sig_change_with_unknown_fingerprint_stays_content_change() {
            // 存量指纹或本次重算任一侧不可得：无法证明清单未变，保守按内容变更处理
            let entries = vec![
                make_entry("/r/old-none.zip", Some("1|1")),
                make_entry("/r/new-none.zip", Some("2|2")),
            ];
            let m = matched_with(
                vec![(3, 0, None), (4, 1, Some("zip:old"))],
                vec![],
                vec![],
                &[],
            );
            let plan = plan_diff(&entries, m, &probes_of(&[(0, Some("zip:x")), (1, None)]));
            assert_eq!(
                plan.to_update,
                vec![(3, 0), (4, 1)],
                "指纹不可得（任一侧为空）按内容变更，待下次扫描重试"
            );
        }

        #[test]
        fn fingerprint_none_entry_bypasses_matching_and_is_added() {
            let entries = vec![make_entry("/r/broken.zip", Some("2|2"))];
            let m = matched_with(vec![], vec![0], vec![(5, "/r/gone.zip", Some("zip:g"))], &[]);
            let plan = plan_diff(&entries, m, &probes_of(&[(0, None)]));
            assert_eq!(plan.to_add, vec![0], "指纹计算失败按真新增处理，不阻塞扫描");
            assert!(plan.to_move.is_empty(), "空指纹不参与兜底匹配");
            assert_eq!(plan.to_remove, vec![5]);
        }

        #[test]
        fn cross_matching_same_fingerprint_pairs_deterministically() {
            // 两个消失卷与两个同指纹新路径交叉：消失卷按 id 升序、新路径按路径字节序
            // 升序，逐一配对（输入顺序刻意与配对序相反）
            let entries = vec![
                make_entry("/r/zeta.zip", Some("1|1")),
                make_entry("/r/alpha.zip", Some("2|2")),
            ];
            let m = matched_with(
                vec![],
                vec![0, 1],
                vec![(9, "/r/nine.zip", Some("zip:x")), (4, "/r/four.zip", Some("zip:x"))],
                &[],
            );
            let plan = plan_diff(&entries, m, &probes_of(&[(0, Some("zip:x")), (1, Some("zip:x"))]));
            assert_eq!(plan.to_move, vec![(4, 1), (9, 0)], "id 4↔alpha、id 9↔zeta");
            assert!(plan.to_remove.is_empty());
            assert!(plan.to_add.is_empty());
        }

        #[test]
        fn takeover_wins_over_dedup_when_both_match() {
            let entries = vec![make_entry("/r/back.zip", Some("3|3"))];
            let m = matched_with(vec![], vec![0], vec![(6, "/r/back.zip", Some("zip:x"))], &["zip:x"]);
            let plan = plan_diff(&entries, m, &probes_of(&[(0, Some("zip:x"))]));
            assert_eq!(plan.to_move, vec![(6, 0)], "更新消失卷优先于副本去重：延续消失卷 id");
            assert!(plan.deduped.is_empty());
            assert!(plan.to_remove.is_empty());
        }

        #[test]
        fn same_scan_duplicates_keep_first_path_only() {
            // 无任何存量卷时同轮出现两个同内容路径：按路径字节序先入库者持有绑定
            let entries = vec![
                make_entry("/r/b-copy.zip", Some("1|1")),
                make_entry("/r/a-master.zip", Some("1|1")),
            ];
            let m = matched_with(vec![], vec![0, 1], vec![], &[]);
            let plan = plan_diff(&entries, m, &probes_of(&[(0, Some("zip:x")), (1, Some("zip:x"))]));
            assert_eq!(plan.to_add, vec![1], "路径字节序在前者入库");
            assert_eq!(plan.deduped, vec![0]);
        }

        #[test]
        fn takeover_registers_fingerprint_for_subsequent_dedup() {
            // 一个消失卷被一个新路径按指纹匹配更新记录后，另一同指纹新路径应去重而不是再入库
            let entries = vec![
                make_entry("/r/x.zip", Some("1|1")),
                make_entry("/r/y.zip", Some("1|1")),
            ];
            let m = matched_with(vec![], vec![0, 1], vec![(7, "/r/x.zip", Some("zip:x"))], &[]);
            let plan = plan_diff(&entries, m, &probes_of(&[(0, Some("zip:x")), (1, Some("zip:x"))]));
            assert_eq!(plan.to_move, vec![(7, 0)]);
            assert_eq!(plan.deduped, vec![1]);
            assert!(plan.to_add.is_empty());
            assert!(plan.to_remove.is_empty());
        }
    }

    /// 按被测函数归组：测试路径为 `services::library::scan::tests::build_events::<用例>`。
    mod build_events {
        use super::*;

        #[test]
        fn build_events_carries_snapshots_paths_and_fingerprints() {
            let mut entries = vec![
                make_entry("/r/renamed.zip", Some("9|900")),
                make_entry("/r/edited.zip", Some("4|400")),
                make_entry("/r/new.zip", Some("2|200")),
            ];
            // 纯移动：目录部分变化、卷自身名字不变（旧目录 /r/old/renamed.zip → /r/renamed.zip）
            entries[0].display_title = "renamed".into();
            let plan = DiffPlan {
                to_move: vec![(7, 0)],
                to_update: vec![(3, 1)],
                to_add: vec![2],
                deduped: vec![],
                to_remove: vec![11, 12],
            };
            let mut probes = HashMap::new();
            probes.insert(
                1usize,
                VolumeProbe {
                    fingerprint: "zip:next".to_string(),
                    page_count: 3,
                },
            );
            probes.insert(
                2usize,
                VolumeProbe {
                    fingerprint: "zip:new".to_string(),
                    page_count: 5,
                },
            );

            let mut old_paths = HashMap::new();
            old_paths.insert(7i64, "/r/old/renamed.zip".to_string());

            let events = build_events(&plan, &entries, &probes, &old_paths);
            assert_eq!(
                events,
                vec![
                    VolumeEvent::VolumeMoved(VolumeMovedEvent {
                        id: 7,
                        old_path: "/r/old/renamed.zip".into(),
                        new_path: "/r/renamed.zip".into(),
                        snapshot: VolumeSnapshot::from(&entries[0]),
                    }),
                    VolumeEvent::VolumeContentChanged(VolumeContentChangedEvent {
                        id: 3,
                        snapshot: VolumeSnapshot::from(&entries[1]),
                        probe: Some(VolumeProbe {
                            fingerprint: "zip:next".into(),
                            page_count: 3,
                        }),
                    }),
                    VolumeEvent::VolumeAdded(VolumeAddedEvent {
                        snapshot: VolumeSnapshot::from(&entries[2]),
                        probe: Some(VolumeProbe {
                            fingerprint: "zip:new".into(),
                            page_count: 5,
                        }),
                    }),
                    VolumeEvent::VolumeRemoved(VolumeRemovedEvent { id: 11 }),
                    VolumeEvent::VolumeRemoved(VolumeRemovedEvent { id: 12 }),
                ],
                "事件应携带磁盘条目快照 / 新旧路径 / 探测结果，新增载荷不含 id，去重不产出事件"
            );

            // 探测失败：内容变更事件携带 None（联动写空值待重试）
            let probes_none: HashMap<usize, VolumeProbe> = HashMap::new();
            let plan_update = DiffPlan {
                to_move: vec![],
                to_update: vec![(3, 1)],
                to_add: vec![],
                deduped: vec![],
                to_remove: vec![],
            };
            let events = build_events(&plan_update, &entries, &probes_none, &old_paths);
            assert_eq!(
                events,
                vec![VolumeEvent::VolumeContentChanged(VolumeContentChangedEvent {
                    id: 3,
                    snapshot: VolumeSnapshot::from(&entries[1]),
                    probe: None
                })]
            );
        }

        // ------------------- 更新卷记录后变更向量的独立判定（build_events） -------------------

        /// 纯移动：目录部分变化、卷自身名字不变 → 只产 `VolumeMoved`。
        #[test]
        fn build_events_pure_move_yields_only_moved() {
            let mut entries = vec![make_entry("/r/新目录/v.zip", Some("9|900"))];
            entries[0].display_title = "v".into();
            let plan = DiffPlan {
                to_move: vec![(7, 0)],
                to_update: vec![],
                to_add: vec![],
                deduped: vec![],
                to_remove: vec![],
            };
            let mut old_paths = HashMap::new();
            old_paths.insert(7i64, "/r/旧目录/v.zip".to_string());
            let events = build_events(&plan, &entries, &HashMap::new(), &old_paths);
            assert_eq!(
                events,
                vec![VolumeEvent::VolumeMoved(VolumeMovedEvent {
                    id: 7,
                    old_path: "/r/旧目录/v.zip".into(),
                    new_path: "/r/新目录/v.zip".into(),
                    snapshot: VolumeSnapshot::from(&entries[0]),
                })],
                "纯移动只产移动事件、不产改名事件"
            );
        }

        /// 原地改名：目录部分不变、卷自身名字变化 → 只产 `VolumeRenamed`。
        #[test]
        fn build_events_rename_in_place_yields_only_renamed() {
            let mut entries = vec![make_entry("/r/[新作者] 卷", Some("9|900"))];
            entries[0].display_title = "[新作者] 卷".into();
            let plan = DiffPlan {
                to_move: vec![(7, 0)],
                to_update: vec![],
                to_add: vec![],
                deduped: vec![],
                to_remove: vec![],
            };
            let mut old_paths = HashMap::new();
            old_paths.insert(7i64, "/r/[旧作者] 卷".to_string());
            let events = build_events(&plan, &entries, &HashMap::new(), &old_paths);
            assert_eq!(
                events,
                vec![VolumeEvent::VolumeRenamed(VolumeRenamedEvent {
                    id: 7,
                    old_title: "[旧作者] 卷".into(),
                    new_title: "[新作者] 卷".into(),
                    snapshot: VolumeSnapshot::from(&entries[0]),
                })],
                "原地改名只产改名事件、不产移动事件"
            );
        }

        /// 跨库根移动：相对路径相同、绝对父目录不同 → 按绝对父目录判定产 `VolumeMoved`。
        #[test]
        fn build_events_cross_root_move_uses_absolute_parent() {
            let mut entries = vec![make_entry("/libB/系列/v.zip", Some("9|900"))];
            entries[0].display_title = "v".into();
            let plan = DiffPlan {
                to_move: vec![(7, 0)],
                to_update: vec![],
                to_add: vec![],
                deduped: vec![],
                to_remove: vec![],
            };
            let mut old_paths = HashMap::new();
            old_paths.insert(7i64, "/libA/系列/v.zip".to_string());
            let events = build_events(&plan, &entries, &HashMap::new(), &old_paths);
            assert_eq!(
                events,
                vec![VolumeEvent::VolumeMoved(VolumeMovedEvent {
                    id: 7,
                    old_path: "/libA/系列/v.zip".into(),
                    new_path: "/libB/系列/v.zip".into(),
                    snapshot: VolumeSnapshot::from(&entries[0]),
                })],
                "跨库根移动按绝对父目录判定（相对路径相同也算移动）"
            );
        }

        /// 目录与名字两段都变 → 两个事件都产（移动在前、改名在后）。
        #[test]
        fn build_events_directory_and_title_change_yield_both() {
            let mut entries = vec![make_entry("/r/新目录/[新作者] 卷", Some("9|900"))];
            entries[0].display_title = "[新作者] 卷".into();
            let plan = DiffPlan {
                to_move: vec![(7, 0)],
                to_update: vec![],
                to_add: vec![],
                deduped: vec![],
                to_remove: vec![],
            };
            let mut old_paths = HashMap::new();
            old_paths.insert(7i64, "/r/旧目录/[旧作者] 卷".to_string());
            let events = build_events(&plan, &entries, &HashMap::new(), &old_paths);
            assert_eq!(
                events,
                vec![
                    VolumeEvent::VolumeMoved(VolumeMovedEvent {
                        id: 7,
                        old_path: "/r/旧目录/[旧作者] 卷".into(),
                        new_path: "/r/新目录/[新作者] 卷".into(),
                        snapshot: VolumeSnapshot::from(&entries[0]),
                    }),
                    VolumeEvent::VolumeRenamed(VolumeRenamedEvent {
                        id: 7,
                        old_title: "[旧作者] 卷".into(),
                        new_title: "[新作者] 卷".into(),
                        snapshot: VolumeSnapshot::from(&entries[0]),
                    }),
                ],
                "目录与名字都变时两个事件都产"
            );
        }

        /// 路径变化但父目录与卷自身名字都没变（仅扩展名大小写，如 `v.zip` → `v.ZIP`）：
        /// 路径确实变了，仍须产移动事件改绑卷记录——不得出现「已匹配但无事件、无写入」。
        #[test]
        fn build_events_takeover_with_same_parent_and_title_yields_moved() {
            let mut entries = vec![make_entry("/r/v.ZIP", Some("9|900"))];
            entries[0].display_title = "v".into();
            let plan = DiffPlan {
                to_move: vec![(7, 0)],
                ..Default::default()
            };
            let mut old_paths = HashMap::new();
            old_paths.insert(7i64, "/r/v.zip".to_string());
            let events = build_events(&plan, &entries, &HashMap::new(), &old_paths);
            assert_eq!(
                events,
                vec![VolumeEvent::VolumeMoved(VolumeMovedEvent {
                    id: 7,
                    old_path: "/r/v.zip".into(),
                    new_path: "/r/v.ZIP".into(),
                    snapshot: VolumeSnapshot::from(&entries[0]),
                })],
                "父目录与标题都不变的路径变化仍须产移动事件改绑卷记录"
            );
        }
    }

    // ------------------- 双扫描模式（完整 / 快速）单测 -------------------

    /// 按被测函数归组：测试路径为 `services::library::scan::tests::complete_probe_targets::<用例>`。
    mod complete_probe_targets {
        use super::*;

        #[test]
        fn complete_probe_targets_exclude_untouched_existing_volumes() {
            // 路径命中且签名未变的存量卷（含指纹为空的）不在探测目标内——完整扫描不再
            // 为存量卷全量回填指纹
            let m = matched_with(
                vec![(9, 1, Some("zip:old"))],
                vec![2],
                vec![(7, "/r/gone.zip", Some("zip:g"))],
                &[],
            );
            assert_eq!(
                complete_probe_targets(&m),
                vec![2, 1],
                "只有未命中条目与签名预筛命中条目进入探测；路径命中未变卷（下标 0）被排除"
            );
        }

        #[test]
        fn complete_probe_targets_dedup_overlapping_indices() {
            // 同一下标同时是兜底候选与签名预筛命中时只保留一份
            let m = matched_with(vec![(9, 0, None), (10, 0, None)], vec![0], vec![], &[]);
            assert_eq!(complete_probe_targets(&m), vec![0]);
        }
    }

    /// 按被测函数归组：测试路径为 `services::library::scan::tests::plan_quick::<用例>`。
    mod plan_quick {
        use super::*;

        #[test]
        fn quick_plan_turns_move_into_remove_and_add_without_fingerprints() {
            // 快速扫描：旧路径消失 → 真删除，新路径 → 真新增；不算指纹、无按指纹更新卷记录与去重
            let m = matched_with(
                vec![],
                vec![0, 1],
                vec![(7, "/r/old.zip", Some("zip:x"))],
                &[],
            );
            let plan = plan_quick(m);
            assert_eq!(plan.to_add, vec![0, 1], "新路径一律真新增（不做去重）");
            assert_eq!(plan.to_remove, vec![7], "消失卷一律真删除（不被指纹匹配）");
            assert!(plan.to_move.is_empty());
            assert!(plan.deduped.is_empty());
            assert!(plan.to_update.is_empty(), "快速扫描不产内容变更");
        }

        #[test]
        fn quick_plan_leaves_path_hit_volumes_untouched_on_signature_change() {
            // 签名变化的路径命中卷在快速扫描中不写入：回写新签名会让后续完整扫描的签名预筛漏判
            let m = matched_with(vec![(3, 0, Some("zip:x"))], vec![], vec![], &[]);
            let plan = plan_quick(m);
            assert!(plan.to_update.is_empty());
            assert!(plan.to_add.is_empty() && plan.to_remove.is_empty());
        }

        #[test]
        fn quick_plan_events_carry_only_added_and_removed() {
            // 快速扫描事件只有新增与删除（无移动 / 内容变更事件）
            let entries = vec![make_entry("/r/new.zip", Some("1|1"))];
            let m = matched_with(vec![], vec![0], vec![(7, "/r/gone.zip", Some("zip:g"))], &[]);
            let plan = plan_quick(m);
            let events = build_events(&plan, &entries, &HashMap::new(), &HashMap::new());
            assert_eq!(
                events,
                vec![
                    VolumeEvent::VolumeAdded(VolumeAddedEvent {
                        snapshot: VolumeSnapshot::from(&entries[0]),
                        probe: None,
                    }),
                    VolumeEvent::VolumeRemoved(VolumeRemovedEvent { id: 7 })
                ]
            );
        }
    }

    // ------------------- 事件计数（日志与汇总的计数来源） -------------------

    /// 按被测函数归组：测试路径为 `services::library::scan::tests::count_events::<用例>`。
    mod count_events {
        use super::*;

        /// 日志与汇总用的事件计数 == `build_events` 实际产出的事件数：覆盖原地改名 / 纯移动 /
        /// 换目录 + 改名 / 内容变更 / 新增 / 删除 / 去重的组合；去重条目与指纹未变的路径命中卷
        /// 不产事件、移动 + 改名两向量各计一次、`updated` 并集按卷去重。
        #[test]
        fn event_counts_match_built_events_for_all_change_kinds() {
            let mut entries = vec![
                make_entry("/r/moved/v.zip", Some("1|1")), // 纯移动（目录变、名字不变）
                make_entry("/r/renamed.zip", Some("2|2")), // 原地改名（目录不变、名字变）
                make_entry("/r/dir/[新] 卷", Some("3|3")), // 换目录 + 改名（两向量都变）
                make_entry("/r/edited.zip", Some("4|4")),  // 内容变更
                make_entry("/r/new.zip", Some("5|5")),     // 新增
                make_entry("/r/copy.zip", Some("6|6")),    // 去重（同内容副本）
            ];
            entries[0].display_title = "v".into();
            entries[1].display_title = "renamed".into();
            entries[2].display_title = "[新] 卷".into();

            let plan = DiffPlan {
                to_move: vec![(10, 0), (11, 1), (12, 2)],
                to_update: vec![(3, 3)],
                to_add: vec![4],
                deduped: vec![5],
                to_remove: vec![30],
            };
            let mut old_paths = HashMap::new();
            old_paths.insert(10i64, "/r/old/v.zip".to_string());
            old_paths.insert(11i64, "/r/oldname.zip".to_string());
            old_paths.insert(12i64, "/r/old/[旧] 卷".to_string());

            let events = build_events(&plan, &entries, &HashMap::new(), &old_paths);
            let counts = count_events(&events);

            // 事件数 == 实际产出：纯移动 1 + 原地改名 1 + 换目录+改名 2 + 内容变更 1 + 新增 1 + 删除 1
            assert_eq!(
                (counts.moved, counts.renamed, counts.added, counts.removed),
                (2, 2, 1, 1),
                "移动 / 改名 / 新增 / 删除明细来自实际事件"
            );
            // updated 并集：卷 10、11、12（移动 / 改名）与卷 3（内容变更），卷 12 两向量只计一次
            assert_eq!(counts.updated, 4, "内容变更 ∪ 移动 ∪ 改名按卷去重");
            assert_eq!(events.len(), 7, "去重条目不产事件");
        }

        /// `updated` 并集口径：内容变更与移动 / 改名各计一次；同一卷既移动又改名只计一次。
        #[test]
        fn event_counts_updated_union_counts_once_per_volume() {
            let events = vec![
                VolumeEvent::VolumeContentChanged(VolumeContentChangedEvent {
                    id: 3,
                    snapshot: snap(),
                    probe: None,
                }),
                VolumeEvent::VolumeMoved(VolumeMovedEvent {
                    id: 7,
                    old_path: "/a/v.zip".into(),
                    new_path: "/b/v.zip".into(),
                    snapshot: snap(),
                }),
                VolumeEvent::VolumeRenamed(VolumeRenamedEvent {
                    id: 7,
                    old_title: "v".into(),
                    new_title: "w".into(),
                    snapshot: snap(),
                }),
            ];
            let counts = count_events(&events);
            assert_eq!(counts.updated, 2, "卷 3 内容变更 + 卷 7 移动并改名，各计一次");
            assert_eq!((counts.moved, counts.renamed), (1, 1), "移动与改名明细各计一次");
        }

        /// 真新增与真删除不进 `updated`。
        #[test]
        fn event_counts_updated_excludes_add_and_remove() {
            let events = vec![
                VolumeEvent::VolumeAdded(VolumeAddedEvent {
                    snapshot: snap(),
                    probe: None,
                }),
                VolumeEvent::VolumeRemoved(VolumeRemovedEvent { id: 4 }),
            ];
            let counts = count_events(&events);
            assert_eq!(counts.updated, 0, "新增与删除不进 updated");
            assert_eq!((counts.added, counts.removed), (1, 1));
        }

        /// 空事件集：全部计数为 0。
        #[test]
        fn event_counts_empty_is_zero() {
            let counts = count_events(&[]);
            assert_eq!(
                (counts.added, counts.updated, counts.removed, counts.moved, counts.renamed),
                (0, 0, 0, 0, 0)
            );
        }
    }

    // ------------------- info 级扫描总结固定七项 -------------------

    /// 按被测函数归组：测试路径为 `services::library::scan::tests::summarize::<用例>`。
    mod summarize {
        use super::*;

        /// 断言总结恒等式：总数 == 新增 + 删除 + 修改 + 无操作。
        fn assert_summary_invariant(s: &ScanSummary) {
            assert_eq!(
                s.total as u64,
                s.added as u64 + s.removed as u64 + s.changed as u64 + s.noop as u64,
                "恒等式：总数 == 新增 + 删除 + 修改 + 无操作（total={} added={} removed={} changed={} noop={}）",
                s.total,
                s.added,
                s.removed,
                s.changed,
                s.noop,
            );
        }

        /// 总结行渲染：恰好七项（+ 耗时）、顺序与文案固定，不含去重 / 明细；
        /// 修改取「内容变更 ∪ 移动 ∪ 更名」按卷去重后的并集口径，移动 / 更名是向量细分。
        #[test]
        fn summary_line_has_exactly_seven_items() {
            let events = vec![
                VolumeEvent::VolumeAdded(VolumeAddedEvent {
                    snapshot: snap(),
                    probe: None,
                }),
                VolumeEvent::VolumeRemoved(VolumeRemovedEvent { id: 5 }),
                VolumeEvent::VolumeContentChanged(VolumeContentChangedEvent {
                    id: 1,
                    snapshot: snap(),
                    probe: None,
                }),
                VolumeEvent::VolumeMoved(VolumeMovedEvent {
                    id: 2,
                    old_path: "/a/v.zip".into(),
                    new_path: "/b/v.zip".into(),
                    snapshot: snap(),
                }),
                VolumeEvent::VolumeMoved(VolumeMovedEvent {
                    id: 3,
                    old_path: "/a/w.zip".into(),
                    new_path: "/b/w.zip".into(),
                    snapshot: snap(),
                }),
                VolumeEvent::VolumeRenamed(VolumeRenamedEvent {
                    id: 2,
                    old_title: "v".into(),
                    new_title: "v2".into(),
                    snapshot: snap(),
                }),
                VolumeEvent::VolumeRenamed(VolumeRenamedEvent {
                    id: 4,
                    old_title: "x".into(),
                    new_title: "y".into(),
                    snapshot: snap(),
                }),
            ];
            // 总数 = 扫描前 6 卷 + 新增 1 = 7；修改 = {1,2,3,4} 去重 = 4；卷 2 移动并更名只计一次修改
            let summary = summarize(6, &events);
            let line = summary.line(std::time::Duration::from_millis(12));

            assert_summary_invariant(&summary);
            assert_eq!(
                (
                    summary.total,
                    summary.added,
                    summary.removed,
                    summary.changed,
                    summary.moved,
                    summary.renamed,
                    summary.noop,
                ),
                (7, 1, 1, 4, 2, 2, 1),
                "七项均由实际事件与扫描前库中卷数派生"
            );
            assert_eq!(
                line,
                "扫描完成：总数 7，新增 1，删除 1，修改 4，移动 2，更名 2，无操作 1，耗时 12ms",
                "总结行恰好七项、顺序与文案固定"
            );
            // 七项 + 耗时 = 8 段、7 个分隔逗号
            assert_eq!(line.split('，').count(), 8, "总结行恰好七项 + 耗时：{line}");
            assert!(
                !line.contains("去重"),
                "info 总结行不出现去重：{line}"
            );
            assert!(!line.contains("明细"), "info 总结行不出现明细：{line}");
        }

        /// 仅新增：无操作把未变动的存量卷计入（扫描前 3 卷 + 新增 1 → 总数 4、无操作 3）。
        #[test]
        fn summary_noop_counts_unchanged_volumes() {
            let events = vec![VolumeEvent::VolumeAdded(VolumeAddedEvent {
                snapshot: snap(),
                probe: None,
            })];
            let summary = summarize(3, &events);
            assert_summary_invariant(&summary);
            assert_eq!((summary.total, summary.added, summary.noop), (4, 1, 3));
        }

        /// 全未变动：五项变动计数全为 0，无操作 == 总数（扫描前存量卷）。
        #[test]
        fn summary_noop_equals_total_when_nothing_changed() {
            let summary = summarize(3, &[]);
            assert_summary_invariant(&summary);
            assert_eq!(
                (summary.added, summary.removed, summary.changed, summary.moved, summary.renamed),
                (0, 0, 0, 0, 0)
            );
            assert_eq!((summary.total, summary.noop), (3, 3));
        }

        /// 删空：被真删除的存量卷计入删除而非无操作——总数=扫描前存量、删除=存量、无操作=0（不为负）。
        #[test]
        fn summary_empty_out_counts_removed_and_never_negative() {
            let events = vec![
                VolumeEvent::VolumeRemoved(VolumeRemovedEvent { id: 1 }),
                VolumeEvent::VolumeRemoved(VolumeRemovedEvent { id: 2 }),
            ];
            let summary = summarize(2, &events);
            assert_summary_invariant(&summary);
            assert_eq!(
                (summary.total, summary.added, summary.removed, summary.changed, summary.noop),
                (2, 0, 2, 0, 0),
                "删空：总数=扫描前存量、删除=存量、无操作=0"
            );
            let line = summary.line(std::time::Duration::from_millis(1));
            assert!(line.contains("无操作 0"), "删空场景无操作为 0：{line}");
        }
    }

    // ------------------- 卷识别（classify_entries，字面量条目纯单测） -------------------

    /// 目录条目（目录大小恒记 0）。
    fn dir(path: &str) -> ScanEntry {
        ScanEntry {
            path: path.to_string(),
            is_dir: true,
            size: 0,
        }
    }

    /// 文件条目：`size` 为文件字节数。
    fn file(path: &str, size: u64) -> ScanEntry {
        ScanEntry {
            path: path.to_string(),
            is_dir: false,
            size,
        }
    }

    /// 卷识别用例：按被测函数归组，测试路径为 `services::library::scan::tests::classify_entries::<用例>`。
    mod classify_entries {
        use super::*;

        #[test]
        fn folder_volume_from_direct_images_without_subdirs() {
            let entries = [dir("A"), file("A/1.png", 10), file("A/2.png", 5)];
            assert_eq!(
                classify_entries(&entries),
                vec![ClassifiedVolume {
                    path: "A".to_string(),
                    kind: VolumeKind::Folder,
                    disk_usage: 15,
                }],
                "直属含图且直属无子目录 → folder 卷，disk_usage = 直属图片字节和"
            );
        }

        #[test]
        fn subdir_presence_disqualifies_parent_while_image_subdir_is_volume() {
            let entries = [
                dir("A"),
                dir("A/sub"),
                file("A/1.png", 10),
                file("A/sub/3.png", 4),
            ];
            assert_eq!(
                classify_entries(&entries),
                vec![ClassifiedVolume {
                    path: "A/sub".to_string(),
                    kind: VolumeKind::Folder,
                    disk_usage: 4,
                }],
                "直属出现子目录的父目录不成卷；含图子目录独立成卷"
            );
        }

        #[test]
        fn imageless_subdir_leaves_whole_tree_without_volumes() {
            let entries = [
                dir("A"),
                dir("A/sub"),
                file("A/1.png", 10),
                file("A/sub/notes.txt", 3),
            ];
            assert!(
                classify_entries(&entries).is_empty(),
                "父目录因子目录失格、子目录无图不成卷 → 整棵树无卷"
            );
        }

        #[test]
        fn direct_non_image_files_do_not_block_recognition() {
            let entries = [dir("A"), file("A/1.png", 10), file("A/notes.txt", 3)];
            assert_eq!(
                classify_entries(&entries),
                vec![ClassifiedVolume {
                    path: "A".to_string(),
                    kind: VolumeKind::Folder,
                    disk_usage: 10,
                }],
                "直属非图片文件不影响识别，也不计入直属图片字节"
            );
        }

        #[test]
        fn root_level_images_are_not_volumes() {
            let entries = [file("1.png", 10), file("2.png", 20)];
            assert!(
                classify_entries(&entries).is_empty(),
                "库根直属图片不构成卷，也不计入任何目录"
            );
        }

        #[test]
        fn tif_and_mixed_case_image_extensions_are_recognized() {
            let entries = [
                dir("A"),
                file("A/1.tif", 3),
                file("A/2.TIFF", 4),
                dir("B"),
                file("B/1.JpG", 5),
            ];
            assert_eq!(
                classify_entries(&entries),
                vec![
                    ClassifiedVolume {
                        path: "A".to_string(),
                        kind: VolumeKind::Folder,
                        disk_usage: 7,
                    },
                    ClassifiedVolume {
                        path: "B".to_string(),
                        kind: VolumeKind::Folder,
                        disk_usage: 5,
                    },
                ],
                "tif / tiff / 大小写混合扩展名都算图片"
            );
        }

        #[test]
        fn directory_without_images_is_not_a_volume() {
            let entries = [
                dir("A"),
                file("A/1.txt", 3),
                file("A/2.heic", 4),
                dir("B"),
                file("B/1.jpg", 2),
            ];
            assert_eq!(
                classify_entries(&entries),
                vec![ClassifiedVolume {
                    path: "B".to_string(),
                    kind: VolumeKind::Folder,
                    disk_usage: 2,
                }],
                "无图片文件的目录不成卷"
            );
        }

        #[test]
        fn container_extensions_resolve_to_container_kinds() {
            let entries = [
                file("a.zip", 1),
                file("b.7z", 2),
                file("c.ZIP", 3),
                file("d.rar", 4),
                file("notes.txt", 5),
            ];
            assert_eq!(
                classify_entries(&entries),
                vec![
                    ClassifiedVolume {
                        path: "a.zip".to_string(),
                        kind: VolumeKind::Zip,
                        disk_usage: 1,
                    },
                    ClassifiedVolume {
                        path: "b.7z".to_string(),
                        kind: VolumeKind::SevenZ,
                        disk_usage: 2,
                    },
                    ClassifiedVolume {
                        path: "c.ZIP".to_string(),
                        kind: VolumeKind::Zip,
                        disk_usage: 3,
                    },
                    ClassifiedVolume {
                        path: "d.rar".to_string(),
                        kind: VolumeKind::Rar,
                        disk_usage: 4,
                    },
                ],
                "zip / 7z / rar / 大写扩展名成容器卷，其余扩展名不成卷"
            );
        }

        #[test]
        fn container_disk_usage_is_container_file_size() {
            let entries = [file("v.zip", 12345)];
            assert_eq!(
                classify_entries(&entries),
                vec![ClassifiedVolume {
                    path: "v.zip".to_string(),
                    kind: VolumeKind::Zip,
                    disk_usage: 12345,
                }],
                "容器卷 disk_usage = 文件字节数"
            );
        }

        #[test]
        fn nested_directory_becomes_volume_with_relative_path() {
            let entries = [dir("A"), dir("A/B"), file("A/B/1.png", 6)];
            assert_eq!(
                classify_entries(&entries),
                vec![ClassifiedVolume {
                    path: "A/B".to_string(),
                    kind: VolumeKind::Folder,
                    disk_usage: 6,
                }],
                "多层目录自身成卷，路径为相对库根的目录路径"
            );
        }

        #[test]
        fn volumes_are_sorted_naturally() {
            let entries = [file("v10.zip", 1), file("v2.zip", 2)];
            assert_eq!(
                classify_entries(&entries),
                vec![
                    ClassifiedVolume {
                        path: "v2.zip".to_string(),
                        kind: VolumeKind::Zip,
                        disk_usage: 2,
                    },
                    ClassifiedVolume {
                        path: "v10.zip".to_string(),
                        kind: VolumeKind::Zip,
                        disk_usage: 1,
                    },
                ],
                "结果按自然排序（v2 在 v10 之前）"
            );
        }

        #[test]
        fn empty_entries_yield_no_volumes() {
            assert!(classify_entries(&[]).is_empty(), "空条目 → 空结果");
        }
    }

    /// 按被测函数归组：测试路径为 `services::library::scan::tests::kind_from_path::<用例>`。
    mod kind_from_path {
        use super::*;

        use std::path::Path;

        /// 卷类型的全部取值（测试遍历用；业务代码不持有该清单）。
        const ALL: [VolumeKind; 4] = [
            VolumeKind::Folder,
            VolumeKind::Zip,
            VolumeKind::SevenZ,
            VolumeKind::Rar,
        ];

        #[test]
        fn recognises_known_extensions() {
            assert_eq!(kind_from_path(Path::new("a.zip")), VolumeKind::Zip);
            assert_eq!(
                kind_from_path(Path::new("a.7z")),
                VolumeKind::SevenZ
            );
            assert_eq!(
                kind_from_path(Path::new("a.rar")),
                VolumeKind::Rar
            );
            assert_eq!(
                kind_from_path(Path::new("a.ZIP")),
                VolumeKind::Zip
            );
            assert_eq!(
                kind_from_path(Path::new("a.RAR")),
                VolumeKind::Rar
            );
            assert_eq!(
                kind_from_path(Path::new("a")),
                VolumeKind::Folder
            );
            assert_eq!(
                kind_from_path(Path::new("/abs/path/no-ext")),
                VolumeKind::Folder
            );
        }

        #[test]
        fn extension_resolution_covers_every_container_kind() {
            // 扩展名解析与 `ALL` 的一致性：`ALL` 中每个容器类型都必须有可解析出它的扩展名，
            // 目录类型由「未识别扩展名」承接
            let cases: &[(&str, VolumeKind)] = &[
                ("zip", VolumeKind::Zip),
                ("7z", VolumeKind::SevenZ),
                ("rar", VolumeKind::Rar),
            ];
            let mut covered: Vec<VolumeKind> = Vec::new();
            for (ext, kind) in cases {
                assert_eq!(
                    kind_from_path(Path::new(&format!("volume.{ext}"))),
                    *kind,
                    "扩展名 {ext} 应解析为 {}",
                    kind.as_str(),
                );
                assert_eq!(
                    kind_from_path(Path::new(&format!("volume.{}", ext.to_uppercase()))),
                    *kind,
                    "扩展名解析不区分大小写"
                );
                assert!(ALL.contains(kind), "{} 应在 ALL 中", kind.as_str());
                covered.push(*kind);
            }
            for kind in ALL {
                if kind != VolumeKind::Folder {
                    assert!(
                        covered.contains(&kind),
                        "容器类型 {} 没有对应的扩展名解析",
                        kind.as_str()
                    );
                }
            }
            assert_eq!(
                kind_from_path(Path::new("volume")),
                VolumeKind::Folder,
                "无扩展名落到目录类型"
            );
        }
    }
}
