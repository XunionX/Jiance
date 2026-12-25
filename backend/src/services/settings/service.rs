// Copyright 2026 Arayuz
// SPDX-License-Identifier: AGPL-3.0-only

//! 设置服务的实现。
//!
//! 能力：
//! - 设置模块定义与更新处理器的登记，登记时应用模块完整配置
//! - 可见设置定义与取值的按需读取
//! - 批量更新：逐一应用候选全量配置，仅成功模块的变更以单事务写库
//!
//! 注意：模块职责与对外契约见同模块入口 `mod.rs`；设置语义见 `docs/设置系统.md`。

use std::collections::{HashMap, HashSet};
use std::sync::{Arc, Mutex};

use sqlx::SqlitePool;

use crate::error::AppError;
use crate::models::settings::{SettingModuleDef, SettingsApplyHandler, SettingsModuleRegistration};

use super::registry::SettingsRegistry;

/// 设置服务：统一持有设置定义、全量原始设置更新处理器与数据库连接。
#[derive(Clone)]
pub struct SettingsService {
    pool: SqlitePool,
    registry: Arc<Mutex<SettingsRegistry>>,
    update_lock: Arc<tokio::sync::Mutex<()>>,
}

struct PendingSettingsModule {
    name: String,
    candidate: HashMap<String, String>,
    changes: HashMap<String, String>,
    update: SettingsApplyHandler,
}

impl SettingsService {
    pub(super) fn new(pool: SqlitePool, registry: SettingsRegistry) -> Self {
        Self {
            pool,
            registry: Arc::new(Mutex::new(registry)),
            update_lock: Arc::new(tokio::sync::Mutex::new(())),
        }
    }

    /// 登记一个设置模块定义与更新处理器，并立即应用该模块的完整持久化配置。
    ///
    /// 同模块名合并字段并覆盖更新处理器。数据库读取失败时返回错误；更新处理器的失败只记日志，
    /// 不影响登记结果。
    pub async fn register_module(
        &self,
        registration: SettingsModuleRegistration,
    ) -> Result<(), AppError> {
        let module = registration.definition.module;
        let registry = {
            let mut registry = self.registry.lock().unwrap();
            registry.register_module(registration);
            registry.clone()
        };

        let rows: Vec<(String, String)> =
            sqlx::query_as("SELECT key, value FROM setting WHERE module = ?")
                .bind(module)
                .fetch_all(&self.pool)
                .await?;
        let stored = rows.into_iter().collect();
        let settings = registry
            .raw_values_for_module(module, &stored)
            .map_err(|err| {
                AppError::Internal(format!("构造设置模块 {} 全量值失败：{}", module, err))
            })?;
        let update = registry.update_for_module(module).cloned().ok_or_else(|| {
            AppError::Internal(format!("设置模块 {} 未登记更新处理器", module))
        })?;
        if let Err(err) = update.apply(&settings) {
            log::error!("设置模块 {} 注册应用失败：{}", module, err);
        }
        Ok(())
    }

    /// 返回当前已登记的可见设置字段定义；没有可见字段的模块不返回。
    pub fn visible_schema(&self) -> Vec<SettingModuleDef> {
        self.registry
            .lock()
            .unwrap()
            .all()
            .into_iter()
            .filter_map(|mut module| {
                module.fields.retain(|field| field.visible);
                (!module.fields.is_empty()).then_some(module)
            })
            .collect()
    }

    /// 从数据库读取已登记模块的可见设置，未落库字段回填默认值。
    ///
    /// 未注册的残留键与隐藏字段不会进入返回值；数据库读取失败时返回错误。
    pub async fn visible_values(&self) -> Result<HashMap<String, String>, AppError> {
        let modules = self.registry.lock().unwrap().all();
        let visible_fields: HashSet<_> = modules
            .iter()
            .flat_map(|module| {
                module
                    .fields
                    .iter()
                    .filter(|field| field.visible)
                    .map(move |field| (module.module, field.key))
            })
            .collect();
        let mut result = HashMap::with_capacity(visible_fields.len());
        for module in &modules {
            for field in module.fields.iter().filter(|field| field.visible) {
                result.insert(
                    format!("{}.{}", module.module, field.key),
                    field.default_value.clone(),
                );
            }
        }
        if visible_fields.is_empty() {
            return Ok(result);
        }

        let rows: Vec<(String, String, String)> =
            sqlx::query_as("SELECT module, key, value FROM setting")
                .fetch_all(&self.pool)
                .await?;

        for (module, key, value) in rows {
            if visible_fields.contains(&(module.as_str(), key.as_str())) {
                result.insert(format!("{}.{}", module, key), value);
            }
        }
        Ok(result)
    }

    /// 批量更新设置：拒绝未知或非法完整键，按模块名稳定顺序逐一应用候选全量原始配置；
    /// 仅将应用成功模块的本次字符串变更在单事务内原样写入，全部成功时返回更新后的可见设置。
    ///
    /// 模块应用失败不中断后续模块，失败原因汇总返回；没有任何模块成功时不写库。
    /// 部分成功时先写库再返回模块失败错误；写库失败不回滚模块运行态。
    /// 同一服务的克隆共享更新锁，非空更新从读取注册表快照到响应读取均串行执行。
    pub async fn update(
        &self,
        changes: &HashMap<String, String>,
    ) -> Result<HashMap<String, String>, AppError> {
        if changes.is_empty() {
            return self.visible_values().await;
        }

        let _update_guard = self.update_lock.lock().await;
        let registry = self.registry.lock().unwrap().clone();
        let grouped = registry.group_changes(changes).map_err(AppError::BadRequest)?;

        let rows: Vec<(String, String, String)> =
            sqlx::query_as("SELECT module, key, value FROM setting")
                .fetch_all(&self.pool)
                .await?;
        let mut stored: HashMap<String, HashMap<String, String>> = HashMap::new();
        for (module, key, value) in rows {
            stored.entry(module).or_default().insert(key, value);
        }

        let empty_stored = HashMap::new();
        let mut pending = Vec::with_capacity(grouped.len());
        for (module, module_changes) in grouped {
            let module_stored = stored.get(&module).unwrap_or(&empty_stored);
            let mut candidate = registry
                .raw_values_for_module(&module, module_stored)
                .map_err(|err| {
                    AppError::Internal(format!("构造设置模块 {} 全量值失败：{}", module, err))
                })?;
            candidate.extend(module_changes.clone());
            let update = registry.update_for_module(&module).cloned().ok_or_else(|| {
                AppError::Internal(format!("设置模块 {} 未登记更新处理器", module))
            })?;
            pending.push(PendingSettingsModule {
                name: module,
                candidate,
                changes: module_changes,
                update,
            });
        }

        let mut successful_changes = HashMap::new();
        let mut apply_failures = Vec::new();
        for module in pending {
            // 模块应用可能做同步文件系统 / 同步数据库操作，移入阻塞线程池执行
            let update = module.update;
            let candidate = module.candidate;
            let applied = tokio::task::spawn_blocking(move || update.apply(&candidate)).await;
            match applied {
                Ok(Ok(())) => {}
                Ok(Err(err)) => {
                    log::error!("设置应用失败（模块 {}）：{}", module.name, err);
                    apply_failures.push(format!("模块 {}：{}", module.name, err));
                    continue;
                }
                Err(join_err) => {
                    log::error!("设置应用任务异常（模块 {}）：{}", module.name, join_err);
                    apply_failures.push(format!("模块 {}：模块应用任务执行失败：{}", module.name, join_err));
                    continue;
                }
            }
            for (key, value) in module.changes {
                successful_changes.insert(format!("{}.{}", module.name, key), value);
            }
        }

        if !successful_changes.is_empty() {
            self.persist_changes(&successful_changes).await?;
        }
        if !apply_failures.is_empty() {
            return Err(AppError::BadRequest(format!(
                "设置模块应用失败：{}",
                apply_failures.join("；")
            )));
        }

        self.visible_values().await
    }

    async fn persist_changes(&self, changes: &HashMap<String, String>) -> Result<(), AppError> {
        let mut tx = self.pool.begin().await?;
        let mut full_keys: Vec<_> = changes.keys().collect();
        full_keys.sort();
        for full_key in full_keys {
            let (module, key) = full_key
                .split_once('.')
                .ok_or_else(|| AppError::BadRequest(format!("Invalid setting key: {}", full_key)))?;
            let value = &changes[full_key];
            sqlx::query(
                "INSERT INTO setting (module, key, value, updated_at) VALUES (?, ?, ?, datetime('now'))
                 ON CONFLICT(module, key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at",
            )
            .bind(module)
            .bind(key)
            .bind(value)
            .execute(&mut *tx)
            .await?;
        }
        tx.commit().await?;
        Ok(())
    }
}
