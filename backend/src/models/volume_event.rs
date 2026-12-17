// Copyright 2026 Arayuz
// SPDX-License-Identifier: AGPL-3.0-only

//! 卷事件的对外契约：事件载荷、处理方接口与发布结果。
//!
//! 能力：
//! - 卷事件类型清单：五类卷变更事件（新增 / 删除 / 移动 / 改名 / 内容变更）各成一个载荷类型，
//!   外加一类全库重置事件——[`VolumeEvent`] 为其枚举，[`VolumeEventType::ALL`] 是类型清单与分发顺序的唯一定义处
//! - 按事件载荷类型强类型化的处理方接口
//! - 单次处理的上下文：事务句柄、延迟任务登记、新增卷落库结果写回
//! - 处理方登记的延迟任务
//! - 注册表描述与发布结果
//!
//! 契约：
//! - 处理方接口按事件载荷强类型化且接收**同类型的一批事件**：注册时绑定类型（编译期保证），
//!   处理方不做运行时类型判断
//! - 分发与批处理语义见 `services::library::event` 模块注释
//! - `VolumeAdded` 载荷不含 id，其实际 id 由卷域处理方经 [`EventContext`] 回填，路径冲突未入库者回填 `None`

use async_trait::async_trait;
use sqlx::SqliteConnection;

use crate::error::AppError;
use crate::models::volume::{Volume, VolumeProbe};
use crate::models::volume_kind::VolumeKind;

/// 卷的磁盘条目快照：卷记录写入所需的全部字段（**不含卷 id**）。
///
/// 由磁盘条目构造，随各卷记录写入事件下发给卷域处理方；卷 id 由写入方在落库后
/// 回填，不经载荷传递。
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct VolumeSnapshot {
    pub source_path: String,
    pub library_root_id: i64,
    pub disk_usage: i64,
    pub path_under_library_root: String,
    pub source_kind: VolumeKind,
    pub display_title: String,
    pub mtime_ns: Option<i64>,
    pub volume_stat_sig: Option<String>,
}

impl From<&Volume> for VolumeSnapshot {
    fn from(v: &Volume) -> Self {
        Self {
            source_path: v.source_path.clone(),
            library_root_id: v.library_root_id.unwrap_or(0),
            disk_usage: v.disk_usage,
            path_under_library_root: v.path_under_library_root.clone(),
            source_kind: v.source_kind,
            display_title: v.display_title.clone(),
            mtime_ns: v.mtime_ns,
            volume_stat_sig: v.volume_stat_sig.clone(),
        }
    }
}

/// `VolumeMoved` 事件载荷：绑定路径消失、新路径内容一致，按指纹匹配到新路径后更新卷记录，
/// 卷 id 延续（`old_path` → `new_path`）；`snapshot` 为更新卷记录所需的磁盘条目字段。
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct VolumeMovedEvent {
    pub id: i64,
    pub old_path: String,
    pub new_path: String,
    pub snapshot: VolumeSnapshot,
}

/// `VolumeRenamed` 事件载荷：卷自身名字部分变化（`display_title` 变化），
/// 卷 id 延续（`old_title` → `new_title`）；`snapshot` 为更新卷记录所需的磁盘条目字段。
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct VolumeRenamedEvent {
    pub id: i64,
    pub old_title: String,
    pub new_title: String,
    pub snapshot: VolumeSnapshot,
}

/// `VolumeContentChanged` 事件载荷：路径命中、签名预筛命中且指纹比对确认变化；
/// `snapshot` 为卷记录元数据（路径派生字段与签名）、`probe` 为本次探测结果
/// （指纹与页数，清单不可得为 `None`）。
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct VolumeContentChangedEvent {
    pub id: i64,
    pub snapshot: VolumeSnapshot,
    pub probe: Option<VolumeProbe>,
}

/// `VolumeAdded` 事件载荷：新卷的磁盘条目快照（`snapshot`）与本次探测结果（`probe`）。
///
/// **不含卷 id**：卷域处理方按批 `INSERT ... RETURNING` 落库后经 [`EventContext`] 回填实际 id；
/// 路径冲突未入库者回填 `None`，其条目不产事件、不计入摘要。
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct VolumeAddedEvent {
    pub snapshot: VolumeSnapshot,
    pub probe: Option<VolumeProbe>,
}

/// `VolumeRemoved` 事件载荷：卷真删除（被指纹匹配接续的卷不产出）。
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct VolumeRemovedEvent {
    pub id: i64,
}

/// `VolumeReset` 事件载荷：一次全库重置（管理命令）——载荷只有三个重置意图开关，**不带卷 id**。
///
/// 语义独立于卷变更事件：它不是「对一批卷做变更式清理」，而是「一次全库重置」；各域处理方按
/// 自身归属的分支对本域数据做「清空」——卷域清零全库卷的索引状态、清空缩略图目录，各标签来源
/// 清空本来源生成的标签与关联（manual 不是来源生成的，不在重置范围内）。三个开关相互独立，
/// 处理方只处理与自己归属相关的那个开关。
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct VolumeResetEvent {
    /// 清索引状态（卷域，全库）。
    pub clear_index: bool,
    /// 清标签与关联（各标签来源清空本来源生成的标签与关联，全库；manual 不在重置范围内）。
    pub clear_labels: bool,
    /// 清空缩略图目录（卷域）。
    pub clear_thumbnails: bool,
}

/// 卷事件：事件源产出后构建，驱动各域处理方。
///
/// 各变体携带对应载荷类型；载荷类型同时是处理方接口与注册池的类型键。
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum VolumeEvent {
    VolumeMoved(VolumeMovedEvent),
    VolumeRenamed(VolumeRenamedEvent),
    VolumeContentChanged(VolumeContentChangedEvent),
    VolumeAdded(VolumeAddedEvent),
    VolumeRemoved(VolumeRemovedEvent),
    VolumeReset(VolumeResetEvent),
}

impl VolumeEvent {
    /// 事件所属类型。
    pub fn event_type(&self) -> VolumeEventType {
        match self {
            VolumeEvent::VolumeMoved(_) => VolumeEventType::VolumeMoved,
            VolumeEvent::VolumeRenamed(_) => VolumeEventType::VolumeRenamed,
            VolumeEvent::VolumeContentChanged(_) => VolumeEventType::VolumeContentChanged,
            VolumeEvent::VolumeAdded(_) => VolumeEventType::VolumeAdded,
            VolumeEvent::VolumeRemoved(_) => VolumeEventType::VolumeRemoved,
            VolumeEvent::VolumeReset(_) => VolumeEventType::VolumeReset,
        }
    }
}

/// 事件类型：注册与分发的键。
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub enum VolumeEventType {
    VolumeMoved,
    VolumeRenamed,
    VolumeContentChanged,
    VolumeAdded,
    VolumeRemoved,
    VolumeReset,
}

impl VolumeEventType {
    /// 全部事件类型，按声明序排列——注册表描述与启动日志的稳定展示顺序，也是批量分发的类型序。
    pub const ALL: [VolumeEventType; 6] = [
        VolumeEventType::VolumeAdded,
        VolumeEventType::VolumeRemoved,
        VolumeEventType::VolumeMoved,
        VolumeEventType::VolumeRenamed,
        VolumeEventType::VolumeContentChanged,
        VolumeEventType::VolumeReset,
    ];

    /// 事件类型的稳定名称（日志与注册表描述用）。
    pub fn as_str(&self) -> &'static str {
        match self {
            VolumeEventType::VolumeMoved => "VolumeMoved",
            VolumeEventType::VolumeRenamed => "VolumeRenamed",
            VolumeEventType::VolumeContentChanged => "VolumeContentChanged",
            VolumeEventType::VolumeAdded => "VolumeAdded",
            VolumeEventType::VolumeRemoved => "VolumeRemoved",
            VolumeEventType::VolumeReset => "VolumeReset",
        }
    }
}

/// 单次处理的上下文：处理方按需取用三类能力。
///
/// - 事务句柄：改库的处理方经 [`Self::tx`] 写入，随事务一起提交 / 回滚
/// - 延迟登记：无事务语义的清理经 [`Self::defer`] 登记，事务提交后执行
/// - 新增卷落库结果写回：卷域新增处理方经 [`Self::set_added_ids`] 回填本批实际 id，
///   依赖该结果的处理方经 [`Self::added_ids`] 读取
pub struct EventContext<'a> {
    tx: &'a mut SqliteConnection,
    deferred: Vec<DeferredTask>,
    added_ids: Vec<Option<i64>>,
}

impl<'a> EventContext<'a> {
    /// 以事务连接创建上下文。
    pub fn new(tx: &'a mut SqliteConnection) -> Self {
        Self {
            tx,
            deferred: Vec::new(),
            added_ids: Vec::new(),
        }
    }

    /// 事务连接：改库的处理方经此写入，与卷增删改同生共死。
    pub fn tx(&mut self) -> &mut SqliteConnection {
        self.tx
    }

    /// 登记延迟任务：事务提交后按登记顺序执行。
    pub fn defer(&mut self, task: DeferredTask) {
        self.deferred.push(task);
    }

    /// 写回本批新增卷的落库结果：与 `VolumeAdded` 事件批一一对应，未入库为 `None`。
    pub fn set_added_ids(&mut self, ids: Vec<Option<i64>>) {
        self.added_ids = ids;
    }

    /// 读取本批新增卷的落库结果（与 `VolumeAdded` 事件批一一对应，未入库为 `None`）。
    pub fn added_ids(&self) -> &[Option<i64>] {
        &self.added_ids
    }

    /// 取出已登记的全部延迟任务与新增卷落库结果（分发结束后交调用方使用）。
    pub(crate) fn finish(self) -> (Vec<DeferredTask>, Vec<Option<i64>>) {
        (self.deferred, self.added_ids)
    }
}

/// 处理方登记的延迟任务：事务提交后执行，无事务语义。
pub struct DeferredTask {
    /// 任务名（提交后执行日志与 panic 兜底日志用）。
    pub(crate) name: &'static str,
    pub(crate) run: Box<dyn FnOnce() + Send + Sync>,
}

impl DeferredTask {
    /// 以任务名与执行体构造；执行体在事务提交后调用。
    pub fn new(name: &'static str, run: impl FnOnce() + Send + Sync + 'static) -> Self {
        Self {
            name,
            run: Box::new(run),
        }
    }
}

/// 卷事件处理方（按事件载荷强类型化）：某个卷事件的后果由实现方自行决定。
///
/// 泛型参数 `E` 为该处理方处理的事件载荷类型；[`Self::handle`] 的 `events` 即对应载荷的
/// 一批同类型事件（批内保持事件产出顺序），实现方无需做运行时类型判断。注册时按载荷类型
/// 绑定到对应池（编译期保证类型匹配）；改库经 [`EventContext::tx`]，无事务语义的清理经
/// [`EventContext::defer`]。
#[async_trait]
pub trait VolumeEventHandler<E>: Send + Sync {
    /// 处理方名称：注册表描述、逐事件日志与启动日志展示用。
    fn name(&self) -> &'static str;

    /// 处理一批该载荷类型的事件；失败即中止分发，由调用方回滚整个事务。
    async fn handle(&self, ctx: &mut EventContext<'_>, events: &[E]) -> Result<(), AppError>;
}

/// 单个事件已注册的处理方描述。
///
/// 事件按声明序排列、处理方按注册顺序排列，供启动日志输出。
pub struct EventHandlers {
    pub event_type: VolumeEventType,
    /// 该事件注册的处理方名（按注册序）。
    pub handlers: Vec<&'static str>,
}

/// 卷事件发布的结果（对外）：调用方据以收敛摘要 / 事件。
pub struct PushOutcome {
    /// 本批新增卷的实际入库 id（与 `VolumeAdded` 事件批一一对应，未入库为 `None`）。
    pub added_ids: Vec<Option<i64>>,
}
