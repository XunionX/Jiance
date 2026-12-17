// Copyright 2026 Arayuz
// SPDX-License-Identifier: AGPL-3.0-only

//! 设置模块注册表：集中持有模块定义与全量原始设置更新处理器。
//!
//! 能力：
//! - 合并同模块字段并覆盖更新处理器
//! - 按模块名称稳定读取模块定义
//! - 拒绝未知或非法完整键
//! - 用持久化值与字段默认值构造模块全量原始设置
//!
//! 契约：
//! - 全量原始设置使用模块内字段键，包含隐藏字段
//! - 注册表不执行字段校验、类型转换或模块应用
//!
//! 边界：注册表不访问数据库，也不持有跨数据库或模块调用的锁。

use std::collections::{BTreeMap, HashMap};

use crate::models::settings::{
    SettingModuleDef, SettingsApplyHandler, SettingsModuleRegistration,
};

#[derive(Clone)]
struct RegisteredSettingsModule {
    definition: SettingModuleDef,
    update: SettingsApplyHandler,
}

#[derive(Default, Clone)]
pub struct SettingsRegistry {
    modules: BTreeMap<String, RegisteredSettingsModule>,
}

impl SettingsRegistry {
    /// 登记一个设置模块定义与更新处理器。同模块名合并字段并覆盖更新处理器，异名追加为新模块。
    pub(super) fn register_module(&mut self, registration: SettingsModuleRegistration) {
        let SettingsModuleRegistration { definition, update } = registration;
        let module = definition.module.to_string();
        if let Some(existing) = self.modules.get_mut(&module) {
            existing.definition.fields.extend(definition.fields);
            existing.update = update;
        } else {
            self.modules.insert(
                module,
                RegisteredSettingsModule { definition, update },
            );
        }
    }

    /// 校验完整键并按模块名稳定分组；未知键或非法完整键使整批拒绝。
    pub(super) fn group_changes(
        &self,
        changes: &HashMap<String, String>,
    ) -> Result<BTreeMap<String, HashMap<String, String>>, String> {
        let mut full_keys: Vec<_> = changes.keys().collect();
        full_keys.sort();

        let mut grouped = BTreeMap::new();
        for full_key in full_keys {
            let (module, key) = full_key
                .split_once('.')
                .filter(|(module, key)| !module.is_empty() && !key.is_empty())
                .ok_or_else(|| format!("Invalid setting key: {}", full_key))?;
            let registered = self
                .modules
                .get(module)
                .ok_or_else(|| format!("Unknown setting key: {}", full_key))?;
            if !registered
                .definition
                .fields
                .iter()
                .any(|field| field.key == key)
            {
                return Err(format!("Unknown setting key: {}", full_key));
            }
            grouped
                .entry(module.to_string())
                .or_insert_with(HashMap::new)
                .insert(key.to_string(), changes[full_key].clone());
        }
        Ok(grouped)
    }

    /// 用模块持久化值与字段默认值构造全量原始设置，包含隐藏字段。
    pub(super) fn raw_values_for_module(
        &self,
        module: &str,
        stored: &HashMap<String, String>,
    ) -> Result<HashMap<String, String>, String> {
        let registered = self
            .modules
            .get(module)
            .ok_or_else(|| format!("Unknown setting module: {}", module))?;
        Ok(registered
            .definition
            .fields
            .iter()
            .map(|field| {
                let value = stored
                    .get(field.key)
                    .cloned()
                    .unwrap_or_else(|| field.default_value.clone());
                (field.key.to_string(), value)
            })
            .collect())
    }

    pub(super) fn update_for_module(&self, module: &str) -> Option<&SettingsApplyHandler> {
        self.modules.get(module).map(|registered| &registered.update)
    }

    /// 全部已注册模块定义的克隆列表（按模块名称排序）。
    pub(super) fn all(&self) -> Vec<SettingModuleDef> {
        self.modules
            .values()
            .map(|registered| registered.definition.clone())
            .collect()
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::{Arc, Mutex};

    use crate::models::settings::{FieldType, SettingFieldDef};

    fn field(key: &'static str, visible: bool, default_value: &str) -> SettingFieldDef {
        SettingFieldDef {
            key,
            label: key,
            field_type: FieldType::Text,
            default_value: default_value.to_string(),
            visible,
            unit: None,
            default_unit: None,
            unit_type: None,
            min: None,
            max: None,
        }
    }

    fn update() -> SettingsApplyHandler {
        Arc::new(|_: &HashMap<String, String>| Ok(()))
    }

    fn registry_with_fields(fields: Vec<SettingFieldDef>) -> SettingsRegistry {
        let mut registry = SettingsRegistry::default();
        registry.register_module(SettingsModuleRegistration {
            definition: SettingModuleDef {
                module: "demo",
                title: "Demo",
                order: 0,
                fields,
            },
            update: update(),
        });
        registry
    }

    mod register_module {
        use super::*;

        #[test]
        fn merges_fields_and_replaces_the_update_handler_for_the_same_module() {
            let mut registry = SettingsRegistry::default();
            let calls = Arc::new(Mutex::new(Vec::new()));
            registry.register_module(SettingsModuleRegistration {
                definition: SettingModuleDef {
                    module: "demo",
                    title: "Demo",
                    order: 0,
                    fields: vec![field("first", true, "1")],
                },
                update: {
                    let calls = Arc::clone(&calls);
                    Arc::new(move |_: &HashMap<String, String>| {
                        calls.lock().unwrap().push("first".to_string());
                        Ok(())
                    })
                },
            });
            registry.register_module(SettingsModuleRegistration {
                definition: SettingModuleDef {
                    module: "demo",
                    title: "Demo",
                    order: 0,
                    fields: vec![field("second", false, "2")],
                },
                update: {
                    let calls = Arc::clone(&calls);
                    Arc::new(move |_: &HashMap<String, String>| {
                        calls.lock().unwrap().push("second".to_string());
                        Ok(())
                    })
                },
            });

            let grouped = registry
                .group_changes(&HashMap::from([
                    ("demo.first".to_string(), "raw-first".to_string()),
                    ("demo.second".to_string(), "raw-second".to_string()),
                ]))
                .unwrap();
            assert_eq!(
                grouped["demo"],
                HashMap::from([
                    ("first".to_string(), "raw-first".to_string()),
                    ("second".to_string(), "raw-second".to_string()),
                ])
            );

            registry
                .update_for_module("demo")
                .unwrap()
                .apply(&HashMap::new())
                .unwrap();
            assert_eq!(*calls.lock().unwrap(), vec!["second".to_string()]);
        }
    }

    mod group_changes {
        use super::*;

        #[test]
        fn groups_complete_keys_by_module_and_preserves_multiple_fields() {
            let mut registry =
                registry_with_fields(vec![field("text", true, ""), field("number", true, "0")]);
            registry.register_module(SettingsModuleRegistration {
                definition: SettingModuleDef {
                    module: "other",
                    title: "Other",
                    order: 1,
                    fields: vec![field("flag", true, "false")],
                },
                update: update(),
            });

            let grouped = registry
                .group_changes(&HashMap::from([
                    ("demo.text".to_string(), "keep as text".to_string()),
                    ("other.flag".to_string(), "true".to_string()),
                    ("demo.number".to_string(), "0042".to_string()),
                ]))
                .unwrap();

            assert_eq!(grouped.len(), 2);
            assert_eq!(
                grouped["demo"],
                HashMap::from([
                    ("text".to_string(), "keep as text".to_string()),
                    ("number".to_string(), "0042".to_string()),
                ])
            );
            assert_eq!(
                grouped["other"],
                HashMap::from([("flag".to_string(), "true".to_string())])
            );
        }

        #[test]
        fn rejects_keys_without_a_module_prefix() {
            let registry = registry_with_fields(vec![field("known", true, "")]);

            let error = registry
                .group_changes(&HashMap::from([(
                    "noPrefixKey".to_string(),
                    "value".to_string(),
                )]))
                .unwrap_err();

            assert_eq!(error, "Invalid setting key: noPrefixKey");
        }

        #[test]
        fn rejects_unknown_modules() {
            let registry = registry_with_fields(vec![field("known", true, "")]);

            let error = registry
                .group_changes(&HashMap::from([(
                    "ghost.known".to_string(),
                    "value".to_string(),
                )]))
                .unwrap_err();

            assert_eq!(error, "Unknown setting key: ghost.known");
        }

        #[test]
        fn rejects_unknown_fields_in_registered_modules() {
            let registry = registry_with_fields(vec![field("known", true, "")]);

            let error = registry
                .group_changes(&HashMap::from([(
                    "demo.missing".to_string(),
                    "value".to_string(),
                )]))
                .unwrap_err();

            assert_eq!(error, "Unknown setting key: demo.missing");
        }
    }

    mod raw_values_for_module {
        use super::*;

        #[test]
        fn includes_hidden_fields_fills_defaults_and_ignores_unknown_stored_keys() {
            let registry = registry_with_fields(vec![
                field("visible", true, "visible-default"),
                field("hidden", false, "hidden-default"),
                field("stored", true, "stored-default"),
            ]);
            let stored = HashMap::from([
                ("stored".to_string(), "persisted-raw".to_string()),
                ("unknown".to_string(), "must-not-leak".to_string()),
            ]);

            let raw = registry.raw_values_for_module("demo", &stored).unwrap();

            assert_eq!(
                raw,
                HashMap::from([
                    ("visible".to_string(), "visible-default".to_string()),
                    ("hidden".to_string(), "hidden-default".to_string()),
                    ("stored".to_string(), "persisted-raw".to_string()),
                ])
            );
        }
    }
}
