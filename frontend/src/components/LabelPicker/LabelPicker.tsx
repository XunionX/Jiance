/**
 * Copyright 2026 Arayuz
 * SPDX-License-Identifier: AGPL-3.0-only
 */

/**
 * 画廊标签过滤选择面板（Overlay 内容组件）。
 *
 * 提供全部可用（未禁用）标签的多选、搜索与清空；经 `save()` 将选定标签写入
 * 画廊卷列表状态的 filterLabels，供卷列表的 label 参数作 AND 筛选。
 * 作为 `overlay === 'labelPicker'` 时渲染。
 */
import { useState, useEffect, forwardRef, useImperativeHandle } from 'react';
import { api } from '@/api/client';
import { useGallery } from '@/components/Gallery/service';
import { LoadingIndicator } from '../LoadingIndicator/LoadingIndicator';
import type { LabelItem } from '@/api/types';
import { labelTypeClassName } from '@/constants';
import { useLabelTypeResolver } from '@/stores/labelTypes';
import styles from './LabelPicker.module.css';

export interface LabelPickerHandle {
  /** 将暂存的 dirtyLabels 写入画廊过滤条件的 filterLabels，落地过滤选择 */
  save: () => Promise<void>;
}

export const LabelPicker = forwardRef<LabelPickerHandle>((_props, ref) => {
  const filterLabels = useGallery((s) => s.filterLabels);
  const setFilterLabels = useGallery((s) => s.setFilterLabels);

  const [allLabels, setAllLabels] = useState<LabelItem[]>([]);
  const [dirtyLabels, setDirtyLabels] = useState<number[]>([]);
  const [search, setSearch] = useState('');
  const [loading, setLoading] = useState(false);
  // 标签类型显示名取自标签类型清单来源；接口不可用时降级回显取值
  const labelTypeLabel = useLabelTypeResolver();

  useEffect(() => {
    setLoading(true);
    api.labels.list({ disabled: 0 })
      .then((labels) => {
        setAllLabels(labels);
        setDirtyLabels([...filterLabels]);
      })
      .catch(() => {})
      .finally(() => setLoading(false));
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  useImperativeHandle(ref, () => ({
    save: async () => {
      setFilterLabels(dirtyLabels);
    },
  }));

  const toggleLabel = (id: number) => {
    setDirtyLabels((prev) =>
      prev.includes(id) ? prev.filter((v) => v !== id) : [...prev, id]
    );
  };

  const clearAll = () => {
    setDirtyLabels([]);
  };

  const labelMap = new Map(allLabels.map((l) => [l.id, l]));
  const selectedLabels = dirtyLabels.map((id) => labelMap.get(id)).filter(Boolean) as LabelItem[];

  const filteredLabels = allLabels.filter(
    (l) => (!search || l.name.toLowerCase().includes(search.toLowerCase())) && !dirtyLabels.includes(l.id)
  );

  return (
    <div className={styles.container}>
      <div className={styles.section}>
        <div className={styles.sectionTitle}>已选标签</div>
        <div className={styles.chips}>
          {selectedLabels.length === 0 && (
            <span className={styles.empty}>尚未选择标签</span>
          )}
          {selectedLabels.map((label) => {
            return (
              <span key={label.id} className={`${styles.chip} ${styles[labelTypeClassName(label.type)] || ''}`}>
                <span className={`${styles.chipDot} ${styles[labelTypeClassName(label.type)] || ''}`} />
                <span className={styles.chipName}>{label.name}</span>
                <button
                  className={styles.chipRemove}
                  onClick={() => toggleLabel(label.id)}
                  title="移除"
                >
                  ×
                </button>
              </span>
            );
          })}
        </div>
      </div>

      <div className={styles.section}>
        <div className={styles.sectionTitle}>可选标签</div>
        <div className={styles.searchRow}>
          <input
            className={styles.searchInput}
            type="text"
            placeholder="搜索标签..."
            value={search}
            onChange={(e) => setSearch(e.target.value)}
          />
          {dirtyLabels.length > 0 && (
            <button className={styles.clearBtn} onClick={clearAll}>
              清空已选
            </button>
          )}
        </div>
        <div className={styles.list}>
          {loading && <LoadingIndicator />}
          {!loading && filteredLabels.length === 0 && (
            <div className={styles.empty}>无可用标签</div>
          )}
          {filteredLabels.map((label) => {
            return (
              <button
                key={label.id}
                className={styles.item}
                onClick={() => toggleLabel(label.id)}
              >
                <span className={`${styles.itemType} ${styles[labelTypeClassName(label.type)] || ''}`}>
                  {labelTypeLabel(label.type)}
                </span>
                <span className={styles.itemName}>{label.name}</span>
              </button>
            );
          })}
        </div>
      </div>
    </div>
  );
});

LabelPicker.displayName = 'LabelPicker';
