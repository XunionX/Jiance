/**
 * Copyright 2026 Arayuz
 * SPDX-License-Identifier: AGPL-3.0-only
 */

/**
 * 模型管理区块（设置页自定义区块）：模型清单渲染、下载触发与进度轮询、删除确认。
 *
 * 能力：
 * - 模型清单渲染（名称 / 用途 / 大小 / 状态）
 * - 下载触发与下载进度轮询
 * - 删除确认
 *
 * 契约：
 * - 挂载时加载模型列表；存在下载中的模型时按固定间隔轮询列表，全部下载结束或卸载即停
 * - 发起的请求经 AbortController，卸载时中止
 */
import { useEffect, useState } from 'react';
import { useModelsStore } from '@/stores/models';
import { ConfirmDialog } from '@/components/ConfirmDialog/ConfirmDialog';
import { CloseIcon, DownloadIcon } from '@/components/icons';
import { formatBytes } from '@/lib/format';
import type { ModelInfo, ModelPurpose } from '@/api/types';
import styles from './ModelManagerSection.module.css';

/** 下载中轮询间隔（毫秒）。 */
const POLL_INTERVAL_MS = 800;

const PURPOSE_LABELS: Record<ModelPurpose, string> = {
  detection: '文字检测',
  recognition: '文字识别',
  translation: '翻译',
};

/** 状态文案：就绪带大小、下载中带百分比（总长已知时）。 */
function statusText(model: ModelInfo): string {
  switch (model.status) {
    case 'ready':
      return model.size_bytes !== null ? `已就绪 · ${formatBytes(model.size_bytes)}` : '已就绪';
    case 'downloading':
      return model.total_bytes && model.total_bytes > 0
        ? `下载中 ${Math.floor((model.downloaded_bytes / model.total_bytes) * 100)}%`
        : '下载中';
    case 'failed':
      return '下载失败';
    default:
      return '未就绪';
  }
}

export function ModelManagerSection() {
  const models = useModelsStore((s) => s.models);
  const loading = useModelsStore((s) => s.loading);
  const error = useModelsStore((s) => s.error);
  const fetchModels = useModelsStore((s) => s.fetchModels);
  const download = useModelsStore((s) => s.download);
  const remove = useModelsStore((s) => s.remove);

  const [pendingDelete, setPendingDelete] = useState<ModelInfo | null>(null);

  // 挂载时加载模型列表
  useEffect(() => {
    const ac = new AbortController();
    fetchModels(ac.signal);
    return () => ac.abort();
  }, [fetchModels]);

  // 下载中轮询：存在下载中的模型时按间隔刷新，全部结束或卸载即停
  const downloading = models.some((m) => m.status === 'downloading');
  useEffect(() => {
    if (!downloading) return;
    const ac = new AbortController();
    const timer = setInterval(() => {
      fetchModels(ac.signal);
    }, POLL_INTERVAL_MS);
    return () => {
      clearInterval(timer);
      ac.abort();
    };
  }, [downloading, fetchModels]);

  const handleConfirmDelete = async () => {
    if (!pendingDelete) return;
    const name = pendingDelete.name;
    setPendingDelete(null);
    await remove(name);
  };

  return (
    <>
      <div className={styles.rows} data-testid="model-list">
        {models.map((model) => (
          <div key={model.name} className={styles.row} data-testid={`model-row-${model.name}`}>
            <span className={styles.modelName}>{model.name}</span>
            <span className={styles.modelMeta}>
              {PURPOSE_LABELS[model.purpose]} ·{' '}
              <span data-testid={`model-status-${model.name}`}>{statusText(model)}</span>
            </span>
            <span className={styles.actions}>
              {model.status === 'ready' ? (
                <button
                  className={`${styles.actionBtn} ${styles.dangerBtn}`}
                  onClick={() => setPendingDelete(model)}
                  aria-label={`删除 ${model.name}`}
                  title="删除"
                  data-testid={`model-delete-${model.name}`}
                >
                  <CloseIcon />
                </button>
              ) : (
                <button
                  className={styles.actionBtn}
                  onClick={() => download(model.name)}
                  disabled={model.status === 'downloading'}
                  aria-label={`下载 ${model.name}`}
                  title="下载"
                  data-testid={`model-download-${model.name}`}
                >
                  <DownloadIcon />
                </button>
              )}
            </span>
          </div>
        ))}
        {!loading && models.length === 0 && <div className={styles.emptyHint}>暂无模型</div>}
        {error && (
          <div className={styles.errorHint} data-testid="model-error">
            {error}
          </div>
        )}
      </div>
      <ConfirmDialog
        open={pendingDelete !== null}
        title="删除模型"
        message={pendingDelete ? `确定删除模型「${pendingDelete.name}」？删除后需重新下载。` : ''}
        confirmLabel="确认删除"
        danger
        onConfirm={handleConfirmDelete}
        onCancel={() => setPendingDelete(null)}
      />
    </>
  );
}
