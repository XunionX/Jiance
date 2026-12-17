// Copyright 2026 Arayuz
// SPDX-License-Identifier: AGPL-3.0-only

//! 模型使用基类：公共默认流程与可覆盖的抽象项。
//!
//! 能力：
//! - 抽象项：模型集合、推理运行时、懒加载缓存与按功能加载会话
//! - 默认流程：执行提供器选择、取址、就绪校验、会话加载、缓存锁与懒加载使用（可覆盖）

use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex, MutexGuard};

use ort::session::builder::GraphOptimizationLevel;
use ort::session::Session;

use crate::services::model_manager::ModelService;

use super::error::ModelUsageError;
use super::inference::{ort_unavailable, ExecutionProvider, InferenceRuntime};

/// 模型使用基类：公共流程走默认方法，子类实现模型集合、运行时、缓存与加载，可按需覆盖默认方法。
pub trait ModelUsage: Send + Sync {
    /// 已加载的模型资源（会话等）。
    type Loaded: Send + 'static;

    /// 模型管理服务；未装配时为 `None`。
    fn models(&self) -> Option<&ModelService>;

    /// 本功能持有的推理运行时。
    fn runtime(&self) -> &Arc<InferenceRuntime>;

    /// 懒加载缓存。
    fn cache(&self) -> &Arc<Mutex<Option<Self::Loaded>>>;

    /// 按本功能所需模型加载会话（内部用 `model_dir` / `ensure_ready` / `load_session`）。
    fn load(&self, provider: &Arc<dyn ExecutionProvider>) -> Result<Self::Loaded, ModelUsageError>;

    /// 选择可用执行提供器（按优先级与可用性，全部不可用 → 提供器不可用错误）。
    fn select_provider(&self) -> Result<Arc<dyn ExecutionProvider>, ModelUsageError> {
        self.runtime().select()
    }

    /// 按模型名解析固定子目录；模型管理服务未注入或清单无此模型 → `NotConfigured(label)`。
    fn model_dir(&self, name: &str, label: &str) -> Result<PathBuf, ModelUsageError> {
        let models = self
            .models()
            .ok_or_else(|| ModelUsageError::NotConfigured(label.to_string()))?;
        models
            .model_dir(name)
            .ok_or_else(|| ModelUsageError::NotConfigured(label.to_string()))
    }

    /// 校验所需文件均已存在；任一缺失 → `NotReady { label, path }`。
    fn ensure_ready(&self, label: &str, paths: &[&Path]) -> Result<(), ModelUsageError> {
        for path in paths {
            if !path.exists() {
                return Err(ModelUsageError::NotReady {
                    label: label.to_string(),
                    path: path.to_path_buf(),
                });
            }
        }
        Ok(())
    }

    /// 构建单个 ONNX 会话：注册执行提供器、从固定路径加载模型。
    ///
    /// 执行提供器未接入 → `ProviderUnavailable`；ONNX Runtime 错误 → `LoadFailed`。
    fn load_session(
        &self,
        provider: &Arc<dyn ExecutionProvider>,
        path: &Path,
    ) -> Result<Session, ModelUsageError> {
        let dispatch = provider.dispatch().ok_or_else(|| {
            ModelUsageError::ProviderUnavailable(format!(
                "执行提供器 {} 未接入",
                provider.kind().as_str()
            ))
        })?;
        Session::builder()
            .map_err(ort_unavailable)?
            .with_execution_providers([dispatch])
            .map_err(ort_unavailable)?
            .with_optimization_level(GraphOptimizationLevel::Level3)
            .map_err(ort_unavailable)?
            .commit_from_file(path)
            .map_err(ort_unavailable)
    }

    /// 取会话缓存锁；锁失效 → `LockFailed(label)`。
    fn lock_cache(
        &self,
        label: &str,
    ) -> Result<MutexGuard<'_, Option<Self::Loaded>>, ModelUsageError> {
        self.cache()
            .lock()
            .map_err(|_| ModelUsageError::LockFailed(label.to_string()))
    }

    /// 锁 + 懒加载 + 使用：锁内若为空先 `load(provider)`，再以 `&mut Loaded` 调 `f`。
    ///
    /// 外层 `ModelUsageError` 表示锁 / 加载失败；`f` 的功能错误原样透传。
    fn with_loaded<R, E>(
        &self,
        provider: &Arc<dyn ExecutionProvider>,
        label: &str,
        f: impl FnOnce(&mut Self::Loaded) -> Result<R, E>,
    ) -> Result<Result<R, E>, ModelUsageError> {
        let mut guard = self.lock_cache(label)?;
        if guard.is_none() {
            *guard = Some(self.load(provider)?);
        }
        let loaded = guard.as_mut().expect("模型已加载");
        Ok(f(loaded))
    }
}

#[cfg(test)]
mod tests {
    use std::sync::atomic::{AtomicUsize, Ordering};

    use super::*;

    /// `load` 的行为：返回固定值或加载失败。
    #[derive(Clone, Copy)]
    enum LoadBehavior {
        Loaded(u32),
        Failed,
    }

    /// `ModelUsage` 的假实现：不注入模型管理服务，仅用于测试默认方法。
    struct FakeUsage {
        models: Option<ModelService>,
        runtime: Arc<InferenceRuntime>,
        cache: Arc<Mutex<Option<u32>>>,
        load: LoadBehavior,
        load_calls: AtomicUsize,
    }

    impl FakeUsage {
        fn new(load: LoadBehavior) -> Self {
            Self {
                models: None,
                runtime: Arc::new(InferenceRuntime::new()),
                cache: Arc::new(Mutex::new(None)),
                load,
                load_calls: AtomicUsize::new(0),
            }
        }
    }

    impl ModelUsage for FakeUsage {
        type Loaded = u32;

        fn models(&self) -> Option<&ModelService> {
            self.models.as_ref()
        }

        fn runtime(&self) -> &Arc<InferenceRuntime> {
            &self.runtime
        }

        fn cache(&self) -> &Arc<Mutex<Option<u32>>> {
            &self.cache
        }

        fn load(
            &self,
            _provider: &Arc<dyn ExecutionProvider>,
        ) -> Result<Self::Loaded, ModelUsageError> {
            self.load_calls.fetch_add(1, Ordering::SeqCst);
            match self.load {
                LoadBehavior::Loaded(value) => Ok(value),
                LoadBehavior::Failed => Err(ModelUsageError::LoadFailed("加载失败".to_string())),
            }
        }
    }

    fn provider() -> Arc<dyn ExecutionProvider> {
        Arc::new(super::super::inference::MockExecutionProvider::new())
    }

    mod model_dir {
        use super::*;

        /// 异常：模型管理服务未注入 → NotConfigured。
        #[test]
        fn returns_not_configured_when_models_not_injected() {
            let usage = FakeUsage::new(LoadBehavior::Loaded(42));

            let err = usage.model_dir("sample", "M").unwrap_err();

            assert!(matches!(err, ModelUsageError::NotConfigured(label) if label == "M"));
        }
    }

    mod ensure_ready {
        use super::*;

        /// 正常 / 异常：全部路径存在通过；任一缺失 → NotReady 带标签与缺失路径。
        #[test]
        fn checks_paths_and_reports_missing_with_label() {
            let usage = FakeUsage::new(LoadBehavior::Loaded(42));
            let crate_dir = Path::new(env!("CARGO_MANIFEST_DIR"));
            let existing = crate_dir.join("Cargo.toml");
            assert!(usage.ensure_ready("M", &[existing.as_path()]).is_ok());

            let missing = crate_dir.join("model-usage-missing-file");
            let result = usage.ensure_ready("M", &[existing.as_path(), missing.as_path()]);
            match result {
                Err(ModelUsageError::NotReady { label, path }) => {
                    assert_eq!(label, "M");
                    assert_eq!(path, missing);
                }
                other => panic!("应返回 NotReady，got: {other:?}"),
            }
        }
    }

    mod with_loaded {
        use super::*;

        /// 正常：空缓存加载一次并写入缓存；再次调用复用缓存不重复加载。
        #[test]
        fn loads_once_and_reuses_cache() {
            let usage = FakeUsage::new(LoadBehavior::Loaded(42));
            let provider = provider();

            let first = usage
                .with_loaded(&provider, "M", |loaded| Ok::<u32, &'static str>(*loaded))
                .expect("加载不应失败")
                .expect("功能不应失败");
            assert_eq!(first, 42);
            assert_eq!(usage.load_calls.load(Ordering::SeqCst), 1);
            assert_eq!(*usage.cache.lock().unwrap(), Some(42));

            let second = usage
                .with_loaded(&provider, "M", |loaded| Ok::<u32, &'static str>(*loaded))
                .expect("缓存应命中")
                .expect("功能不应失败");
            assert_eq!(second, 42);
            assert_eq!(usage.load_calls.load(Ordering::SeqCst), 1);
        }

        /// 异常：功能闭包错误原样透传给外层 Ok(Err(..))。
        #[test]
        fn passes_through_feature_error() {
            let usage = FakeUsage::new(LoadBehavior::Loaded(42));
            let provider = provider();

            let result = usage.with_loaded(&provider, "M", |_| Err::<(), &'static str>("功能失败"));

            assert!(matches!(result, Ok(Err(message)) if message == "功能失败"));
        }

        /// 异常：加载失败以外层 Err 返回，缓存不写入。
        #[test]
        fn returns_load_error_from_outer_result() {
            let usage = FakeUsage::new(LoadBehavior::Failed);
            let provider = provider();

            let result = usage
                .with_loaded(&provider, "M", |loaded| Ok::<u32, &'static str>(*loaded));

            assert!(
                matches!(result, Err(ModelUsageError::LoadFailed(message)) if message == "加载失败")
            );
            assert!(usage.cache.lock().unwrap().is_none());
        }
    }
}
