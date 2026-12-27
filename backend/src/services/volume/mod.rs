// Copyright 2026 Arayuz
// SPDX-License-Identifier: AGPL-3.0-only

//! 卷业务服务层。
//!
//! 能力：
//! - 卷查询与过滤
//! - 页内容访问与缓存
//! - 卷内容指纹与页数探测
//! - 单卷重新索引
//! - 缩略图
//! - 打开即就绪（打开卷并补齐「打开后才能确定的状态」）
//! - 读取实现缓存、同卷并发首次打开串行化与 TTL 清扫
//! - 失败卷拦截
//! - io 句柄缓存按卷失效（绑定路径被改写或内容被原地改写后作废缓存句柄）
//! - 监控统计
//! - 卷设置注册与 IO 初始化（缩略图参数、页缓存容量与句柄生命周期）
//!
//! 契约：
//! - **打开层统一契约**：卷信息请求（单卷查询、批量缩略图预热）经打开层幂等补齐「打开后才能
//!   确定的状态」——页数与索引状态（`page_count` / `indexed`）、内容指纹（DB 中为空才补算，
//!   有值不动）、`failure_mask` 归零；页取用、缩略图与布局只经打开层打开读取实现、校验失败位
//! - 对外入口只收卷 id：路径与类型由打开层查询卷行得到，调用方不读库、不传 kind
//! - 打开失败统一落 `Open` 位并清该卷页缓存、失效该卷句柄缓存；请求内返错与后台静默的差异由调用方选择
//! - 已索引、页数已知且指纹非空的卷早退、不开包；指纹补算只发生在确实打开时
//! - 补齐探测成功才写库；写库失败记日志、不中断已成功的打开（打开本身已成功）
//! - 读 / 解码失败与缩略图生成失败同归 `Thumb` 位；页越界（`BadRequest`）原样透传、不落位
//! - 失败落位失效该卷句柄缓存并清该卷页缓存——失败卷不保留句柄与页缓存
//! - 读页阻塞操作（打开读取实现、读取与解码）在阻塞线程池执行，不占用异步执行线程；zip、
//!   folder 与解压缓存目录读取实现无锁，同卷多页可并行读取，rar / 7z 由读取实现串行
//!   （格式顺序约束）（见 `docs/卷管理.md`）
//! - 构造只组装内存依赖，IO 清扫任务由初始化显式启动
//! - 卷的绑定路径被改写（移动 / 改名更新卷记录）或内容被原地改写（内容变更）后经
//!   `invalidate_io_handles` 按卷 id 失效 io 读取实现缓存（前者实现持有旧路径、后者实现可能仍
//!   指向旧内容）；移动 / 改名内容未变，页缓存与缩略图保持有效
//! - **内容指纹契约**：内容指纹按 `(kind, 清单)` 计算，形如 `<kind>:<64 位十六进制>`，kind 取
//!   `VolumeKind::as_str()`，kind 前缀使不同类型卷的指纹空间互不相交；清单按路径经
//!   `io::meta::open` 构造元数据实现后取（只经 `VolumeIOHandle::listing` / `page_count` 取数）
//! - 稳定性：条目名分隔符统一为 `/`（`\` 归一化），按名称 UTF-8 字节序排序后，逐条目依次写入
//!   u64 LE 名称字节长度、名称 UTF-8 字节、u64 LE 大小，流入 SHA-256（纯 Rust 实现，无平台
//!   差异），跨运行、跨平台结果一致
//! - 清单只反映内部条目集合，不含卷自身路径：移动 / 改名不变；内部条目增删 / 改名即变；
//!   条目字节内容不参与（清单级指纹）
//! - 清单不可得（文件不存在、压缩包打不开、目录不可读）返回失败原因文本（`Result<_, String>`），
//!   空指纹语义由调用方决定
//! - 单卷重新索引 = 重新探测 + 页数大于零时验证第一张图片可读（读取并解码第一页，不生成缩略图、
//!   不落盘）；探测失败置 `Open` 位、首图读取失败置 `Thumb` 位，均保留原有失败位并走失败落位
//!
//! 注意：
//! - 指纹计算只读条目元数据（压缩包目录区 / 目录树），不解压条目内容；`probe_volume`
//!   按路径构造元数据实现、用后即弃，不进读取实现缓存、不落失败标记
//! - 指纹计算是阻塞 IO，调用方须在阻塞线程（如 `tokio::task::spawn_blocking`）中执行

mod cache;
mod event_handlers;
mod io;
mod service;
mod settings;

pub use event_handlers::{
    AddedWriteHandler, CachePurgeHandler, ContentProbeWriteHandler, HandleInvalidateHandler,
    MovedWriteHandler, RemovedWriteHandler, RenamedWriteHandler, ResetWriteHandler,
};
pub use service::VolumeService;
pub(crate) use service::probe_volume;

use self::cache::PageCache;
use self::settings::VolumeSettings;
use sqlx::SqlitePool;

use crate::services::compression_cache::CompressionCacheService;
use crate::services::task::TaskService;

/// 构造卷服务并完成本模块内部组装。
///
/// 跨模块装配（设置登记、事件处理方注册、后台任务启动）由启动装配编排。
pub fn init(
    pool: SqlitePool,
    compression_cache: CompressionCacheService,
    task_service: TaskService,
) -> VolumeService {
    let settings = VolumeSettings::default();
    let page_cache = PageCache::new(settings.page_cache_max_entries, settings.page_cache_max_bytes);
    VolumeService::new(pool, compression_cache, settings, page_cache, task_service)
}
