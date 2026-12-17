// Copyright 2026 Arayuz
// SPDX-License-Identifier: AGPL-3.0-only

//! 模型使用的推理基建：执行提供器接缝、推理运行时与任务执行器。
//!
//! 能力：
//! - 执行提供器接缝与 ONNX Runtime 实现（种类标识、可用性探测、注册项转换）
//! - 推理运行时：按优先级选择可用执行提供器（GPU 优先、CPU 兜底）
//! - 推理任务执行器：在并发上限内执行任务，超限拒绝、超时降级
//! - ONNX Runtime 错误统一归入模型使用错误

use std::future::Future;
use std::sync::Arc;
use std::time::Duration;

use ort::ep::{self, ExecutionProvider as _, ExecutionProviderDispatch};

use super::error::ModelUsageError;

/// 执行提供器种类。
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ExecutionProviderKind {
    Rocm,
    Migraphx,
    Cuda,
    DirectMl,
    OpenVino,
    CoreMl,
    Cpu,
}

impl ExecutionProviderKind {
    /// 种类的稳定标识（日志用）。
    pub(super) fn as_str(self) -> &'static str {
        match self {
            Self::Rocm => "rocm",
            Self::Migraphx => "migraphx",
            Self::Cuda => "cuda",
            Self::DirectMl => "directml",
            Self::OpenVino => "openvino",
            Self::CoreMl => "coreml",
            Self::Cpu => "cpu",
        }
    }

    /// 选择优先级：GPU 类高于 CPU；CPU 为兜底、优先级最低。
    fn priority(self) -> u8 {
        match self {
            Self::Rocm => 70,
            Self::Migraphx => 60,
            Self::Cuda => 50,
            Self::DirectMl => 40,
            Self::OpenVino => 30,
            Self::CoreMl => 20,
            Self::Cpu => 0,
        }
    }
}

/// 执行提供器统一接口：把 ONNX Runtime 的各执行提供器统一到同一接口，
/// 供运行时按优先级选择、并转为 ONNX Runtime 的注册项。
#[cfg_attr(test, mockall::automock)]
pub trait ExecutionProvider: Send + Sync {
    /// 本提供器的种类。
    fn kind(&self) -> ExecutionProviderKind;

    /// 本提供器在当前环境是否可用（注册 / 初始化成功）。不可用即选择时回落下一个。
    fn is_available(&self) -> bool;

    /// 转为 ONNX Runtime 的执行提供器注册项；本环境未接入真实实现时返回 `None`。
    fn dispatch(&self) -> Option<ExecutionProviderDispatch>;
}

/// 基于 ONNX Runtime 的执行提供器：CPU 恒可用；ROCm（AMD GPU）依当前运行时是否编译了该提供器而定。
pub struct OrtExecutionProvider {
    kind: ExecutionProviderKind,
}

impl OrtExecutionProvider {
    pub fn new(kind: ExecutionProviderKind) -> Self {
        Self { kind }
    }
}

impl ExecutionProvider for OrtExecutionProvider {
    fn kind(&self) -> ExecutionProviderKind {
        self.kind
    }

    fn is_available(&self) -> bool {
        match self.kind {
            ExecutionProviderKind::Cpu => true,
            ExecutionProviderKind::Rocm => ep::ROCm::default().is_available().unwrap_or(false),
            // 其余种类尚未接入真实执行提供器，一律视为不可用（选择时回落）。
            _ => false,
        }
    }

    fn dispatch(&self) -> Option<ExecutionProviderDispatch> {
        match self.kind {
            ExecutionProviderKind::Cpu => Some(ep::CPU::default().build()),
            ExecutionProviderKind::Rocm => Some(ep::ROCm::default().build()),
            _ => None,
        }
    }
}

/// 推理运行时：持有执行提供器注册项，按 GPU 优先、CPU 兜底选择。
#[derive(Default)]
pub struct InferenceRuntime {
    providers: Vec<Arc<dyn ExecutionProvider>>,
}

impl InferenceRuntime {
    pub fn new() -> Self {
        Self::default()
    }

    /// 注册一个执行提供器。注册项即候选，选择时按优先级排序、跳过不可用者。
    pub fn register(&mut self, provider: Arc<dyn ExecutionProvider>) {
        self.providers.push(provider);
    }

    /// 选择可用执行提供器：GPU 优先、CPU 兜底、不可用（注册失败）回落下一个；
    /// 全部不可用返回提供器不可用错误。同优先级按注册顺序。
    pub fn select(&self) -> Result<Arc<dyn ExecutionProvider>, ModelUsageError> {
        let mut sorted: Vec<&Arc<dyn ExecutionProvider>> = self.providers.iter().collect();
        sorted.sort_by_key(|p| std::cmp::Reverse(p.kind().priority()));
        sorted
            .into_iter()
            .find(|p| p.is_available())
            .cloned()
            .ok_or_else(|| ModelUsageError::ProviderUnavailable("无可用推理执行提供器".to_string()))
    }
}

/// 推理任务的错误构造：执行器在并发超限 / 超时时据此构造错误。
pub trait InferenceTaskError: Sized {
    /// 并发超限，拒绝本次请求。
    fn busy() -> Self;

    /// 单次任务超时。
    fn timeout() -> Self;
}

/// 推理任务执行器：以并发上限约束推理任务，超限拒绝而非排队。
pub struct InferenceExecutor {
    semaphore: Arc<tokio::sync::Semaphore>,
    timeout: Duration,
}

impl InferenceExecutor {
    pub fn new(max_concurrency: usize, timeout: Duration) -> Self {
        Self {
            semaphore: Arc::new(tokio::sync::Semaphore::new(max_concurrency.max(1))),
            timeout,
        }
    }

    /// 在并发上限内运行一个推理任务：超限拒绝（`Busy`）、超时降级（`Timeout`）。
    ///
    /// 并发许可在任务结束或 future 被丢弃（请求中止）时释放；中止不落结果。
    pub async fn run<F, T, E>(&self, task: F) -> Result<T, E>
    where
        F: Future<Output = Result<T, E>>,
        E: InferenceTaskError,
    {
        let permit = Arc::clone(&self.semaphore)
            .try_acquire_owned()
            .map_err(|_| E::busy())?;
        let result = tokio::time::timeout(self.timeout, task).await;
        drop(permit);
        match result {
            Ok(outcome) => outcome,
            Err(_) => Err(E::timeout()),
        }
    }
}

/// ONNX Runtime 错误统一归入模型使用错误。
pub fn ort_unavailable<T>(err: ort::Error<T>) -> ModelUsageError {
    ModelUsageError::LoadFailed(format!("推理运行时错误：{err}"))
}

#[cfg(test)]
mod select {
    use super::*;

    /// 正常：GPU 与 CPU 都可用时优先选 GPU。
    #[test]
    fn select_prefers_gpu_over_cpu() {
        let mut cpu = MockExecutionProvider::new();
        cpu.expect_kind().return_const(ExecutionProviderKind::Cpu);
        cpu.expect_is_available().return_const(true);
        let mut gpu = MockExecutionProvider::new();
        gpu.expect_kind().return_const(ExecutionProviderKind::Cuda);
        gpu.expect_is_available().return_const(true);

        let mut rt = InferenceRuntime::new();
        rt.register(Arc::new(cpu));
        rt.register(Arc::new(gpu));

        let selected = rt.select().expect("应选到可用提供器");
        assert_eq!(selected.kind(), ExecutionProviderKind::Cuda);
    }

    /// 异常：GPU 注册失败（不可用）时回落到 CPU 兜底。
    #[test]
    fn select_falls_back_to_cpu_when_gpu_unavailable() {
        let mut gpu = MockExecutionProvider::new();
        gpu.expect_kind().return_const(ExecutionProviderKind::Cuda);
        gpu.expect_is_available().return_const(false);
        let mut cpu = MockExecutionProvider::new();
        cpu.expect_kind().return_const(ExecutionProviderKind::Cpu);
        cpu.expect_is_available().return_const(true);

        let mut rt = InferenceRuntime::new();
        rt.register(Arc::new(gpu));
        rt.register(Arc::new(cpu));

        let selected = rt.select().expect("应回落到 CPU");
        assert_eq!(selected.kind(), ExecutionProviderKind::Cpu);
    }

    /// 异常：全部提供器不可用时返回不可用错误。
    #[test]
    fn select_errors_when_all_unavailable() {
        let mut gpu = MockExecutionProvider::new();
        gpu.expect_kind().return_const(ExecutionProviderKind::Cuda);
        gpu.expect_is_available().return_const(false);
        let mut cpu = MockExecutionProvider::new();
        cpu.expect_kind().return_const(ExecutionProviderKind::Cpu);
        cpu.expect_is_available().return_const(false);

        let mut rt = InferenceRuntime::new();
        rt.register(Arc::new(gpu));
        rt.register(Arc::new(cpu));

        assert!(matches!(
            rt.select(),
            Err(ModelUsageError::ProviderUnavailable(_))
        ));
    }
}

// 执行提供器可用性探测（`is_available`）与注册项构造（`dispatch`）。

#[cfg(test)]
mod is_available {
    use super::*;

    /// 正常：CPU 执行提供器恒可用。
    #[test]
    fn ort_cpu_provider_is_available() {
        let cpu = OrtExecutionProvider::new(ExecutionProviderKind::Cpu);
        assert!(cpu.is_available());
    }
}

#[cfg(test)]
mod dispatch {
    use super::*;

    /// 正常：CPU 执行提供器可转为注册项。
    #[test]
    fn ort_cpu_provider_dispatches() {
        let cpu = OrtExecutionProvider::new(ExecutionProviderKind::Cpu);
        assert!(cpu.dispatch().is_some());
    }

    /// 正常：ROCm（AMD GPU）执行提供器已接入，注册项可构造（可用性依运行时探测）。
    #[test]
    fn ort_rocm_provider_dispatches() {
        let rocm = OrtExecutionProvider::new(ExecutionProviderKind::Rocm);
        assert!(rocm.dispatch().is_some(), "ROCm 提供器应已接入");
    }
}

#[cfg(test)]
mod run {
    use super::*;
    use crate::error::RecognitionError;

    /// 异常：并发超限时拒绝（Busy）而非排队。
    #[tokio::test]
    async fn executor_rejects_when_concurrency_exhausted() {
        let executor = Arc::new(InferenceExecutor::new(1, Duration::from_secs(30)));
        let (tx, rx) = tokio::sync::oneshot::channel::<()>();
        let first = {
            let executor = Arc::clone(&executor);
            tokio::spawn(async move {
                executor
                    .run(async move {
                        let _ = rx.await;
                        Ok::<_, RecognitionError>(())
                    })
                    .await
            })
        };
        // 等待首个任务取得并发许可后，第二次调用应被拒绝
        tokio::time::sleep(Duration::from_millis(20)).await;

        let second = executor.run(async { Ok::<_, RecognitionError>(()) }).await;
        assert!(
            matches!(second, Err(RecognitionError::Busy)),
            "超限应拒绝而非排队, got: {:?}",
            second.err()
        );

        let _ = tx.send(());
        assert!(first.await.unwrap().is_ok(), "首个任务正常完成");
    }

    /// 异常：任务超时降级为 Timeout。
    #[tokio::test]
    async fn executor_times_out() {
        let executor = InferenceExecutor::new(2, Duration::from_millis(10));
        let result = executor
            .run(async {
                tokio::time::sleep(Duration::from_millis(200)).await;
                Ok::<_, RecognitionError>(())
            })
            .await;
        assert!(matches!(result, Err(RecognitionError::Timeout)));
    }
}
