/**
 * Copyright 2026 Arayuz
 * SPDX-License-Identifier: AGPL-3.0-only
 */

/**
 * 重置数据表单组件。
 *
 * 能力：
 * - 清理项目勾选（卷索引、自动来源标签与缩略图）
 * - 执行清理请求并刷新画廊与提示
 * - 执行中或无勾选时禁用
 */

import { useState } from 'react';
import { api } from '@/api/client';
import { useGallery } from '@/components/Gallery/service';
import { useUIStore } from '@/stores/ui';
import { useToastStore } from '@/stores/toast';
import styles from './ResetData.module.css';

export function ResetData() {
  const [clearIndex, setClearIndex] = useState(true);
  const [clearLabels, setClearLabels] = useState(true);
  const [clearThumbnails, setClearThumbnails] = useState(true);
  const [executing, setExecuting] = useState(false);

  const refreshGallery = useGallery((s) => s.refreshGallery);
  const closeOverlay = useUIStore((s) => s.closeOverlay);
  const showToast = useToastStore((s) => s.showToast);

  const noneChecked = !clearIndex && !clearLabels && !clearThumbnails;

  const handleExecute = async () => {
    if (noneChecked) return;
    setExecuting(true);
    try {
      await api.reset({
        clear_index: clearIndex,
        clear_labels: clearLabels,
        clear_thumbnails: clearThumbnails,
      });
      refreshGallery();
      showToast('清理完成');
      closeOverlay();
    } catch {
      showToast('清理失败');
    } finally {
      setExecuting(false);
    }
  };

  return (
    <div className={styles.container}>
      <p className={styles.hint}>选择要清理的项目：</p>
      {([
        ['清空卷索引状态', '将所有卷标记为未索引，需要重新加载', clearIndex, setClearIndex],
        ['清空自动来源标签', '删除路径与括号识别生成的标签及其关联（手动标签保留）', clearLabels, setClearLabels],
        ['清空缩略图', '删除所有已生成的缩略图缓存', clearThumbnails, setClearThumbnails],
      ] as const).map(([label, desc, checked, setChecked]) => (
        <label key={label} className={`${styles.option} ${checked ? styles.checked : ''}`}>
          <input type="checkbox" checked={checked} onChange={() => setChecked(!checked)} />
          <div className={styles.body}>
            <span className={styles.label}>{label}</span>
            <span className={styles.desc}>{desc}</span>
          </div>
        </label>
      ))}
      <div className={styles.actions}>
        <button
          className={styles.clearBtn}
          onClick={handleExecute}
          disabled={executing || noneChecked}
        >
          {executing ? '清理中…' : '执行清理'}
        </button>
      </div>
    </div>
  );
}
