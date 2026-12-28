// Copyright 2026 Arayuz
// SPDX-License-Identifier: AGPL-3.0-only

//! 书库服务内的事件管理机制：处理方注册、事件发布与分发。
//!
//! 能力：
//! - 卷事件类型清单：五类卷变更事件（新增 / 删除 / 移动 / 改名 / 内容变更）
//!   各成一个载荷类型（`VolumeMovedEvent` 等），外加一类全库重置事件（`VolumeResetEvent`，
//!   管理命令语义、独立于卷变更）——`VolumeEvent` 为其枚举，[`VolumeEventType::ALL`] 是类型
//!   清单与分发顺序的唯一定义处
//! - 按事件载荷类型注册处理方（单一接口，不分改库与清理）
//! - 发布入口 [`VolumeEventManager::push`]：内部一次做完「开事务 → 按事件类型分批分发
//!   （同类型一批、按注册顺序）→ 提交 → 逐事件 info 日志 → 执行处理方登记的延迟任务」，
//!   调用方只构造事件并 push，不再看见事务、分发与延迟任务
//! - 上下文三类能力：事务句柄、延迟任务登记、新增卷落库结果写回
//! - 延迟任务执行：提交后按登记顺序执行，单个任务 panic 被兜底拦截并记 warn
//! - 注册表描述：按事件类型的稳定顺序列出已注册处理方名，供启动日志使用
//!
//! 契约：
//! - 处理方接口按事件载荷强类型化且接收**同类型的一批事件**：`events` 即对应载荷批，
//!   注册时绑定类型（编译期保证），处理方不做运行时类型判断
//! - **卷记录写入方必须在每个事件类型的处理方池中第一个注册**：它是唯一写 `volume` 行的一方，
//!   `VolumeAdded` 由其批量 `INSERT ... RETURNING` 并回填实际 id；依赖该回填结果的处理方
//!   （标签来源）必须注册在其后，经 [`EventContext::added_ids`] 读取本批落库结果
//! - 分发按事件类型分批（[`VolumeEventType::ALL`] 顺序），批内保持事件产出顺序；同一类型内按注册顺序调用
//! - 调用方只构造事件并 [`VolumeEventManager::push`]：事务、分发、提交、逐事件日志、延迟任务
//!   全在 push 内部完成——处理方在事务内改库，与本次变更同生共死（任一处理方出错即整体回滚、
//!   已登记的延迟任务一并丢弃）；延迟任务在提交后执行、无事务语义
//! - `VolumeAdded` 载荷不含 id，其实际 id 由卷域处理方经上下文回填，路径冲突未入库者回填 `None`
//!   （该条目不产事件、不计入摘要、不产日志）
//! - `VolumeResetEvent` 表达一次全库重置（管理命令）：载荷只有三个重置意图开关、**不带卷 id**，
//!   各域处理方按自身归属的分支对本域数据做「清空」（卷域清索引与缩略图、各标签来源清空
//!   本来源生成的标签与关联；manual 不是来源生成的，不在重置范围内）——不依附卷变更事件、
//!   不按卷批、不做卷变更式的关联 / 孤儿重放
//! - 各处理方由各领域模块实现并导出，注册调用集中在启动装配处（`bootstrap`）；
//!   本模块只提供事件与发布机制，后果由各处理方自行决定
//! - 事件载荷与处理方契约定义于 `models/volume_event.rs`
//!
//! 注意：单个延迟任务 panic 被兜底拦截并记 warn，不阻断后续任务；info 级只输出启动期描述与逐事件明细

use std::panic::AssertUnwindSafe;
use std::sync::{Arc, Mutex};
use std::time::Instant;

use sqlx::{SqliteConnection, SqlitePool};

use crate::error::AppError;
use crate::models::volume_event::{
    DeferredTask, EventContext, EventHandlers, PushOutcome, VolumeAddedEvent,
    VolumeContentChangedEvent, VolumeEvent, VolumeEventHandler, VolumeEventType, VolumeMovedEvent,
    VolumeRemovedEvent, VolumeRenamedEvent, VolumeResetEvent,
};

use super::LibraryService;

impl LibraryService {
    /// 发布入口：把一批事件交给服务自持的事件管理器（事务、分发、提交、逐事件日志、
    /// 延迟任务全在发布入口内部完成）。
    pub async fn publish_events(&self, events: &[VolumeEvent]) -> Result<PushOutcome, AppError> {
        self.events.push(events).await
    }

    /// 注册 `VolumeAdded` 处理方；同一类型可注册多个，按注册顺序执行。
    pub fn on_volume_added(&self, handler: Arc<dyn VolumeEventHandler<VolumeAddedEvent>>) {
        self.events.on_volume_added(handler);
    }

    /// 注册 `VolumeRemoved` 处理方；同一类型可注册多个，按注册顺序执行。
    pub fn on_volume_removed(&self, handler: Arc<dyn VolumeEventHandler<VolumeRemovedEvent>>) {
        self.events.on_volume_removed(handler);
    }

    /// 注册 `VolumeMoved` 处理方；同一类型可注册多个，按注册顺序执行。
    pub fn on_volume_moved(&self, handler: Arc<dyn VolumeEventHandler<VolumeMovedEvent>>) {
        self.events.on_volume_moved(handler);
    }

    /// 注册 `VolumeRenamed` 处理方；同一类型可注册多个，按注册顺序执行。
    pub fn on_volume_renamed(&self, handler: Arc<dyn VolumeEventHandler<VolumeRenamedEvent>>) {
        self.events.on_volume_renamed(handler);
    }

    /// 注册 `VolumeContentChanged` 处理方；同一类型可注册多个，按注册顺序执行。
    pub fn on_volume_content_changed(
        &self,
        handler: Arc<dyn VolumeEventHandler<VolumeContentChangedEvent>>,
    ) {
        self.events.on_volume_content_changed(handler);
    }

    /// 注册 `VolumeReset` 处理方；同一类型可注册多个，按注册顺序执行。
    pub fn on_volume_reset(&self, handler: Arc<dyn VolumeEventHandler<VolumeResetEvent>>) {
        self.events.on_volume_reset(handler);
    }

    /// 注册表描述：事件按声明序、处理方按注册序，列出各事件已注册的处理方名。
    pub fn describe_events(&self) -> Vec<EventHandlers> {
        self.events.describe()
    }
}

/// 事件的关键字段描述（事件日志用）：定位该事件的卷 id 与变更前后取值。
///
/// `VolumeAdded` 的载荷不含卷 id，其真实 id 由落库回填结果经 `added_id` 传入；其余变体自带 id，
/// 忽略该参数。
fn describe_event(event: &VolumeEvent, added_id: Option<i64>) -> String {
    match event {
        VolumeEvent::VolumeMoved(e) => {
            format!("卷 {} 路径 {} → {}", e.id, e.old_path, e.new_path)
        }
        VolumeEvent::VolumeRenamed(e) => {
            format!("卷 {} 标题 [{}] → [{}]", e.id, e.old_title, e.new_title)
        }
        VolumeEvent::VolumeContentChanged(e) => format!("卷 {}", e.id),
        VolumeEvent::VolumeAdded(_) => match added_id {
            Some(id) => format!("卷 {}", id),
            None => "未入库".to_string(),
        },
        VolumeEvent::VolumeRemoved(e) => format!("卷 {}", e.id),
        VolumeEvent::VolumeReset(e) => format!(
            "全库重置（清索引={} 清标签={} 清缩略图={}）",
            e.clear_index, e.clear_labels, e.clear_thumbnails
        ),
    }
}

/// 单条事件的日志行：事件类型 + 关键字段 + 该事件类型注册的处理方名。
///
/// 无处理方的事件同样成行、处理方标「无」，保证每个事件都有日志行、事件类型不遗漏。
/// `added_id` 为 `VolumeAdded` 事件的落库回填 id（其余事件为 `None`）。
fn event_log_line(event: &VolumeEvent, handlers: &[&str], added_id: Option<i64>) -> String {
    let handlers = if handlers.is_empty() {
        "无".to_string()
    } else {
        handlers.join("、")
    };
    format!(
        "事件 {}: {}（处理方：{}）",
        event.event_type().as_str(),
        describe_event(event, added_id),
        handlers
    )
}

/// 批量分发的结果（内部）：提交后待执行的延迟任务与新增卷落库结果。
struct DispatchOutcome {
    /// 处理方登记的延迟任务（事务提交后按登记顺序执行）。
    deferred: Vec<DeferredTask>,
    /// 本批新增卷的实际入库 id（与 `VolumeAdded` 事件批一一对应，未入库为 `None`）。
    added_ids: Vec<Option<i64>>,
}

/// 某类事件的处理方池：内部持锁的共享处理方列表。
///
/// 锁归池自身所有，注册、快照与名单只经池方法访问，外部无法直接持锁。
/// 克隆共享同一底池：任一克隆上注册的处理方，其余克隆的 [`Self::snapshot`] 与 [`Self::names`]
/// 均可见，顺序为注册序。
struct HandlerPool<E: 'static> {
    handlers: Arc<Mutex<Vec<Arc<dyn VolumeEventHandler<E>>>>>,
}

impl<E: 'static> Clone for HandlerPool<E> {
    fn clone(&self) -> Self {
        Self {
            handlers: self.handlers.clone(),
        }
    }
}

impl<E: 'static> HandlerPool<E> {
    fn new() -> Self {
        Self {
            handlers: Arc::new(Mutex::new(Vec::new())),
        }
    }

    /// 在列表尾追加一个处理方（按注册顺序执行）。
    fn register(&self, handler: Arc<dyn VolumeEventHandler<E>>) {
        self.handlers.lock().unwrap().push(handler);
    }

    /// 取当前处理方列表的一致快照（按注册序），锁在返回前释放。
    ///
    /// 调用方持有快照在锁外逐个调用处理方，分发期间的新注册不影响本次快照。
    fn snapshot(&self) -> Vec<Arc<dyn VolumeEventHandler<E>>> {
        self.handlers.lock().unwrap().clone()
    }

    /// 当前处理方的名字（按注册序）。
    fn names(&self) -> Vec<&'static str> {
        names_of(&self.handlers.lock().unwrap())
    }
}

/// 卷事件管理器：持有连接池与按事件载荷类型组织的处理方集合。
///
/// 对外只暴露两件事：注册处理方与发布事件（[`Self::push`]）——事务、分发、提交、
/// 逐事件日志与延迟任务全在 push 内部完成，调用方不接触事务与延迟任务。
#[derive(Clone)]
pub(super) struct VolumeEventManager {
    pool: SqlitePool,
    added: HandlerPool<VolumeAddedEvent>,
    removed: HandlerPool<VolumeRemovedEvent>,
    moved: HandlerPool<VolumeMovedEvent>,
    renamed: HandlerPool<VolumeRenamedEvent>,
    content_changed: HandlerPool<VolumeContentChangedEvent>,
    reset: HandlerPool<VolumeResetEvent>,
}

impl VolumeEventManager {
    /// 以连接池构造管理器（池供发布入口开事务使用）。
    pub(super) fn new(pool: SqlitePool) -> Self {
        Self {
            pool,
            added: HandlerPool::new(),
            removed: HandlerPool::new(),
            moved: HandlerPool::new(),
            renamed: HandlerPool::new(),
            content_changed: HandlerPool::new(),
            reset: HandlerPool::new(),
        }
    }

    /// 发布入口：内部一次做完「开事务 → 按事件类型分批分发 → 提交 → 逐事件 info 日志 →
    /// 执行处理方登记的延迟任务」。
    ///
    /// 调用方只构造事件并 push。处理方在事务内改库，与本次变更同生共死——任一处理方出错即
    /// 整体回滚、已登记的延迟任务一并丢弃，且不产日志（事件未生效）。提交成功后按事件顺序
    /// 逐条打 info 日志（`VolumeAdded` 用回填的真实 id；路径冲突未入库者不产日志），随后按
    /// 登记顺序执行延迟任务（无事务语义）。返回新增卷回填的 id（与 `VolumeAdded` 事件批一一
    /// 对应），供调用方收敛摘要 / 事件。
    pub(super) async fn push(&self, events: &[VolumeEvent]) -> Result<PushOutcome, AppError> {
        let start = Instant::now();
        let mut tx = self.pool.begin().await?;
        let outcome = self.dispatch(&mut tx, events).await?;
        let commit_start = Instant::now();
        tx.commit().await?;
        log::debug!(
            "卷事件提交完成：{} 条事件，分发 {} ms，提交 {} ms",
            events.len(),
            commit_start.duration_since(start).as_millis(),
            commit_start.elapsed().as_millis()
        );
        self.log_events(events, &outcome.added_ids);
        Self::run_deferred(outcome.deferred);
        Ok(PushOutcome {
            added_ids: outcome.added_ids,
        })
    }

    /// 注册 `VolumeAdded` 处理方；同一类型可注册多个，按注册顺序执行。
    ///
    /// 卷域新增处理方（唯一写 `volume` 行、负责回填实际 id 的一方）必须在依赖回填结果的处理方
    /// 之前注册（契约见模块头注释）。
    pub(super) fn on_volume_added(&self, handler: Arc<dyn VolumeEventHandler<VolumeAddedEvent>>) {
        self.added.register(handler);
    }

    /// 注册 `VolumeRemoved` 处理方；同一类型可注册多个，按注册顺序执行。
    ///
    /// 卷域删除处理方（写 `volume` 行的一方）必须第一个注册。
    pub(super) fn on_volume_removed(&self, handler: Arc<dyn VolumeEventHandler<VolumeRemovedEvent>>) {
        self.removed.register(handler);
    }

    /// 注册 `VolumeMoved` 处理方；同一类型可注册多个，按注册顺序执行。
    ///
    /// 卷域改绑处理方（写 `volume` 行的一方）必须第一个注册。
    pub(super) fn on_volume_moved(&self, handler: Arc<dyn VolumeEventHandler<VolumeMovedEvent>>) {
        self.moved.register(handler);
    }

    /// 注册 `VolumeRenamed` 处理方；同一类型可注册多个，按注册顺序执行。
    ///
    /// 卷域改绑处理方（写 `volume` 行的一方）必须第一个注册。
    pub(super) fn on_volume_renamed(&self, handler: Arc<dyn VolumeEventHandler<VolumeRenamedEvent>>) {
        self.renamed.register(handler);
    }

    /// 注册 `VolumeContentChanged` 处理方；同一类型可注册多个，按注册顺序执行。
    ///
    /// 卷域写入处理方（写 `volume` 行的一方）必须第一个注册。
    pub(super) fn on_volume_content_changed(
        &self,
        handler: Arc<dyn VolumeEventHandler<VolumeContentChangedEvent>>,
    ) {
        self.content_changed.register(handler);
    }

    /// 注册 `VolumeReset` 处理方；同一类型可注册多个，按注册顺序执行。
    ///
    /// 卷域处理方（清索引 / 清缩略图目录）必须第一个注册；各处理方都是「清空本域数据」语义。
    pub(super) fn on_volume_reset(&self, handler: Arc<dyn VolumeEventHandler<VolumeResetEvent>>) {
        self.reset.register(handler);
    }

    /// 在事务内批量分发（内部，经 [`Self::push`] 调用）：把全部事件按类型分批
    /// （[`VolumeEventType::ALL`] 顺序），每类型一次性交给该类型的处理方（按注册顺序）；
    /// 批内保持事件产出顺序。
    ///
    /// 每种类型取该载荷的一批事件做穷尽转换（新增事件变体时该处编译报错，构成分发完整性检查）；
    /// 处理方经上下文的事务句柄改库、经 [`EventContext::defer`] 登记提交后任务，返回本次登记的全部
    /// 延迟任务与新增卷落库结果；处理方出错即返回，由 push 回滚整个事务（已登记的任务一并丢弃）。
    async fn dispatch(
        &self,
        tx: &mut SqliteConnection,
        events: &[VolumeEvent],
    ) -> Result<DispatchOutcome, AppError> {
        let mut ctx = EventContext::new(tx);

        let batch: Vec<VolumeAddedEvent> = collect(events);
        if !batch.is_empty() {
            let handlers = self.added.snapshot();
            for handler in &handlers {
                handler.handle(&mut ctx, &batch).await?;
            }
        }

        let batch: Vec<VolumeRemovedEvent> = collect(events);
        if !batch.is_empty() {
            let handlers = self.removed.snapshot();
            for handler in &handlers {
                handler.handle(&mut ctx, &batch).await?;
            }
        }

        let batch: Vec<VolumeMovedEvent> = collect(events);
        if !batch.is_empty() {
            let handlers = self.moved.snapshot();
            for handler in &handlers {
                handler.handle(&mut ctx, &batch).await?;
            }
        }

        let batch: Vec<VolumeRenamedEvent> = collect(events);
        if !batch.is_empty() {
            let handlers = self.renamed.snapshot();
            for handler in &handlers {
                handler.handle(&mut ctx, &batch).await?;
            }
        }

        let batch: Vec<VolumeContentChangedEvent> = collect(events);
        if !batch.is_empty() {
            let handlers = self.content_changed.snapshot();
            for handler in &handlers {
                handler.handle(&mut ctx, &batch).await?;
            }
        }

        let batch: Vec<VolumeResetEvent> = collect(events);
        if !batch.is_empty() {
            let handlers = self.reset.snapshot();
            for handler in &handlers {
                handler.handle(&mut ctx, &batch).await?;
            }
        }

        let (deferred, added_ids) = ctx.finish();
        Ok(DispatchOutcome {
            deferred,
            added_ids,
        })
    }

    /// 按登记顺序执行延迟任务；单个任务 panic 被兜底拦截并记 warn，不阻断后续任务。
    fn run_deferred(tasks: Vec<DeferredTask>) {
        for task in tasks {
            let DeferredTask { name, run } = task;
            let result = std::panic::catch_unwind(AssertUnwindSafe(run));
            if let Err(payload) = result {
                log::warn!("延迟联动任务 #{name}# panicked: {payload:?}");
            }
        }
    }

    /// 逐事件输出事件日志（info 级，每条一行：事件类型 + 关键字段 + 该事件类型注册的处理方名）。
    ///
    /// 由 [`Self::push`] 在事务提交成功后统一调用一次。`added_ids` 为 `VolumeAdded` 事件的
    /// 落库回填结果（与事件批一一对应，未入库为 `None`）：已入库者用回填的真实 id 成行，
    /// 未入库（路径冲突）者不产日志（与「不产事件、不计摘要」一致）；其余事件一律成行、
    /// 无例外。处理方名取自本管理器，不另写硬编码。
    fn log_events(&self, events: &[VolumeEvent], added_ids: &[Option<i64>]) {
        let mut added_cursor = 0usize;
        for event in events {
            let added_id = if matches!(event, VolumeEvent::VolumeAdded(_)) {
                let id = added_ids.get(added_cursor).copied().flatten();
                added_cursor += 1;
                if id.is_none() {
                    // 未入库的新增事件不产日志
                    continue;
                }
                id
            } else {
                None
            };
            let names = self.handler_names(event.event_type());
            log::info!("{}", event_log_line(event, &names, added_id));
        }
    }

    /// 注册表描述：事件按声明序、处理方按注册序，列出各事件已注册的处理方名。
    ///
    /// 无处理方的事件不出现在结果中；该顺序稳定，供启动日志输出。
    pub(super) fn describe(&self) -> Vec<EventHandlers> {
        VolumeEventType::ALL
            .iter()
            .filter_map(|&event_type| {
                let handlers = self.handler_names(event_type);
                if handlers.is_empty() {
                    None
                } else {
                    Some(EventHandlers {
                        event_type,
                        handlers,
                    })
                }
            })
            .collect()
    }

    /// 某事件类型已注册的处理方名（按注册序）。
    pub fn handler_names(&self, event_type: VolumeEventType) -> Vec<&'static str> {
        match event_type {
            VolumeEventType::VolumeAdded => self.added.names(),
            VolumeEventType::VolumeRemoved => self.removed.names(),
            VolumeEventType::VolumeMoved => self.moved.names(),
            VolumeEventType::VolumeRenamed => self.renamed.names(),
            VolumeEventType::VolumeContentChanged => self.content_changed.names(),
            VolumeEventType::VolumeReset => self.reset.names(),
        }
    }
}

/// 从事件集提取某载荷类型的一批事件（保持产出顺序）。
fn collect<P: Clone>(events: &[VolumeEvent]) -> Vec<P>
where
    VolumeEvent: HasPayload<P>,
{
    events.iter().filter_map(|e| e.payload()).collect()
}

/// 事件枚举到各载荷类型的转换（编译期穷尽：新增变体时 `payload` 的 `match` 报错）。
trait HasPayload<P> {
    fn payload(&self) -> Option<P>;
}

macro_rules! impl_payload {
    ($variant:ident, $payload:ty) => {
        impl HasPayload<$payload> for VolumeEvent {
            fn payload(&self) -> Option<$payload> {
                match self {
                    VolumeEvent::$variant(p) => Some(p.clone()),
                    _ => None,
                }
            }
        }
    };
}

impl_payload!(VolumeAdded, VolumeAddedEvent);
impl_payload!(VolumeRemoved, VolumeRemovedEvent);
impl_payload!(VolumeMoved, VolumeMovedEvent);
impl_payload!(VolumeRenamed, VolumeRenamedEvent);
impl_payload!(VolumeContentChanged, VolumeContentChangedEvent);
impl_payload!(VolumeReset, VolumeResetEvent);

/// 取出某载荷池里处理方的名字（按注册序）。
fn names_of<E>(handlers: &[Arc<dyn VolumeEventHandler<E>>]) -> Vec<&'static str> {
    handlers.iter().map(|h| h.name()).collect()
}

#[cfg(test)]
mod fixtures {
    use crate::models::volume_event::VolumeSnapshot;

    /// 卷快照字面量（事件载荷构造用）。
    pub(super) fn snap() -> VolumeSnapshot {
        VolumeSnapshot {
            source_path: "/r/v.zip".into(),
            library_root_id: 1,
            disk_usage: 0,
            path_under_library_root: String::new(),
            source_kind: crate::models::volume_kind::VolumeKind::Zip,
            display_title: "v".into(),
            mtime_ns: None,
            volume_stat_sig: None,
        }
    }
}

#[cfg(test)]
mod event_type {
    use super::fixtures::snap;
    use super::*;

    #[test]
    fn event_type_matches_variant() {
        assert_eq!(
            VolumeEvent::VolumeMoved(VolumeMovedEvent {
                id: 1,
                old_path: "/a.zip".into(),
                new_path: "/b.zip".into(),
                snapshot: snap(),
            })
            .event_type(),
            VolumeEventType::VolumeMoved
        );
        assert_eq!(
            VolumeEvent::VolumeRenamed(VolumeRenamedEvent {
                id: 1,
                old_title: "旧名".into(),
                new_title: "新名".into(),
                snapshot: snap(),
            })
            .event_type(),
            VolumeEventType::VolumeRenamed
        );
        assert_eq!(
            VolumeEvent::VolumeContentChanged(VolumeContentChangedEvent {
                id: 1,
                snapshot: snap(),
                probe: None,
            })
            .event_type(),
            VolumeEventType::VolumeContentChanged
        );
        assert_eq!(
            VolumeEvent::VolumeAdded(VolumeAddedEvent {
                snapshot: snap(),
                probe: None,
            })
            .event_type(),
            VolumeEventType::VolumeAdded
        );
        assert_eq!(
            VolumeEvent::VolumeRemoved(VolumeRemovedEvent { id: 1 }).event_type(),
            VolumeEventType::VolumeRemoved
        );
    }

    #[test]
    fn volume_event_type_as_str_is_stable() {
        assert_eq!(VolumeEventType::VolumeMoved.as_str(), "VolumeMoved");
        assert_eq!(
            VolumeEventType::VolumeContentChanged.as_str(),
            "VolumeContentChanged"
        );
        assert_eq!(VolumeEventType::VolumeRemoved.as_str(), "VolumeRemoved");
        assert_eq!(VolumeEventType::VolumeReset.as_str(), "VolumeReset");
        assert_eq!(VolumeEventType::ALL.len(), 6);
    }
}

#[cfg(test)]
mod event_log_line {
    use super::fixtures::snap;
    use super::*;

    /// 事件日志行含事件类型 + 关键字段 + 处理方名三要素。
    #[test]
    fn event_log_line_carries_type_fields_and_handlers() {
        let moved = VolumeEvent::VolumeMoved(VolumeMovedEvent {
            id: 12,
            old_path: "/a/old.zip".into(),
            new_path: "/b/new.zip".into(),
            snapshot: snap(),
        });
        let line = event_log_line(&moved, &["path 标签重算"], None);
        assert!(line.contains("VolumeMoved"), "含事件类型");
        assert!(line.contains("卷 12"), "含卷 id");
        assert!(line.contains("/a/old.zip"), "含旧路径");
        assert!(line.contains("/b/new.zip"), "含新路径");
        assert!(line.contains("处理方：path 标签重算"), "含处理方名");

        let renamed = VolumeEvent::VolumeRenamed(VolumeRenamedEvent {
            id: 12,
            old_title: "旧名".into(),
            new_title: "新名".into(),
            snapshot: snap(),
        });
        let line = event_log_line(&renamed, &["bracket 标签重算"], None);
        assert!(line.contains("VolumeRenamed"));
        assert!(line.contains("[旧名] → [新名]"));
        assert!(line.contains("处理方：bracket 标签重算"));
    }

    /// 多个处理方名并列于同一行，按注册序以「、」连接，不带类别标注。
    #[test]
    fn event_log_line_joins_handler_names_without_class_labels() {
        let moved = VolumeEvent::VolumeMoved(VolumeMovedEvent {
            id: 12,
            old_path: "/a/old.zip".into(),
            new_path: "/b/new.zip".into(),
            snapshot: snap(),
        });
        let line = event_log_line(&moved, &["path 标签重算", "io 句柄失效"], None);
        assert!(
            line.contains("处理方：path 标签重算、io 句柄失效"),
            "处理方名按注册序并列于同一行"
        );
        assert!(!line.contains("[db]"), "无 DB 类标注");
        assert!(!line.contains("[cache]"), "无缓存类标注");
    }

    /// 新增事件日志显示回填后的真实 id；无处理方的事件仍成行、处理方标「无」。
    #[test]
    fn event_log_line_marks_no_handler_and_added_id() {
        let added = VolumeEvent::VolumeAdded(VolumeAddedEvent {
            snapshot: snap(),
            probe: None,
        });
        let line = event_log_line(&added, &[], Some(15));
        assert!(line.contains("VolumeAdded"), "无处理方事件仍有日志行");
        assert!(line.contains("卷 15"), "新增事件显示回填后的真实 id");
        assert!(line.contains("处理方：无"), "无处理方时标「无」");
    }

    /// 重置事件日志行按「全库重置」口径输出，不再出现按卷批的「重置 N 卷」文案。
    #[test]
    fn event_log_line_describes_reset_as_library_wide() {
        let reset = VolumeEvent::VolumeReset(VolumeResetEvent {
            clear_index: true,
            clear_labels: false,
            clear_thumbnails: true,
        });
        let line = event_log_line(&reset, &["卷域重置"], None);
        assert!(line.contains("VolumeReset"), "含事件类型");
        assert!(line.contains("全库重置"), "重置按全库口径描述");
        assert!(line.contains("清索引=true"), "含开关状态");
        assert!(line.contains("处理方：卷域重置"), "含处理方名");
        assert!(!line.contains("重置 0 卷"), "不再按卷批口径描述");
    }
}

#[cfg(test)]
mod deferred_task {
    use super::*;
    use std::sync::Mutex;

    /// 延迟任务 panic 被兜底拦截、记 warn，不阻断后续任务。
    #[test]
    fn deferred_task_panic_does_not_block_others() {
        let log: Arc<Mutex<Vec<&'static str>>> = Arc::new(Mutex::new(Vec::new()));
        VolumeEventManager::run_deferred(vec![
            DeferredTask::new("boom", || panic!("boom")),
            DeferredTask::new("after-panic", {
                let log = log.clone();
                move || log.lock().unwrap().push("after-panic")
            }),
        ]);
        assert_eq!(
            *log.lock().unwrap(),
            vec!["after-panic"],
            "前序任务 panic 不应阻断后续任务"
        );
    }
}

#[cfg(test)]
mod handler_registry {
    use super::*;

    /// 具名处理方：只用于证明注册表共享，不做任何实际处理。
    struct NamedHandler(&'static str);

    #[async_trait::async_trait]
    impl VolumeEventHandler<VolumeRemovedEvent> for NamedHandler {
        fn name(&self) -> &'static str {
            self.0
        }

        async fn handle(
            &self,
            _ctx: &mut EventContext<'_>,
            _events: &[VolumeRemovedEvent],
        ) -> Result<(), AppError> {
            Ok(())
        }
    }

    /// 惰性连接池：只构造池对象，不建立连接、不打开数据库。
    fn manager() -> VolumeEventManager {
        let pool = SqlitePool::connect_lazy("sqlite::memory:").expect("惰性连接池");
        VolumeEventManager::new(pool)
    }

    /// 克隆与原始实例共享同一份注册表：在克隆上注册的处理方原始实例可见，反之亦然，
    /// 且注册顺序在两个实例上一致。
    #[tokio::test]
    async fn clones_share_registered_handlers() {
        let manager = manager();
        let clone = manager.clone();

        clone.on_volume_removed(Arc::new(NamedHandler("path 标签重算")));
        assert_eq!(
            manager.handler_names(VolumeEventType::VolumeRemoved),
            vec!["path 标签重算"],
            "原始实例看到克隆上注册的处理方"
        );

        manager.on_volume_removed(Arc::new(NamedHandler("io 句柄失效")));
        assert_eq!(
            clone.handler_names(VolumeEventType::VolumeRemoved),
            vec!["path 标签重算", "io 句柄失效"],
            "克隆看到原始实例后续注册的处理方，且注册顺序一致"
        );
    }
}
