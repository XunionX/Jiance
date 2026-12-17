/**
 * Copyright 2026 Arayuz
 * SPDX-License-Identifier: AGPL-3.0-only
 */

/**
 * 标签管理面板（Overlay 内容组件，`overlay === 'labelManager'` 时渲染）。
 *
 * 能力：
 * - 标签列表展示与过滤（名称 / 类型 / 状态）
 * - 手动标签的创建、重命名、删除
 * - 已注册自动来源标签的禁用 / 启用
 * - 全库标签重算入口（勾选已登记自动来源并触发重算，见 docs/标签.md「标签重算」）
 *
 * 契约：
 * - 操作按钮由标签类型与列表行自带的 `can_disable` 决定：`manual` 显示改名/删除，
 *   `can_disable` 为 true 的自动来源显示禁用/启用，其余类型不显示按钮
 */
import { useState, useEffect } from 'react';
import { api } from '@/api/client';
import { useToastStore } from '@/stores/toast';
import type { LabelItem, LabelListEntry, RecomputeSource, RecomputeResult } from '@/api/types';
import { LABEL_MANUAL, labelTypeClassName } from '@/constants';
import { useLabelTypes, useLabelTypeResolver } from '@/stores/labelTypes';
import { ConfirmDialog } from '../ConfirmDialog/ConfirmDialog';
import { Overlay } from '../Overlay/Overlay';
import { LoadingIndicator } from '../LoadingIndicator/LoadingIndicator';
import { CONTEXT_MODAL, onNativeEvent, pushContext } from '@/lib/native';
import styles from './LabelManager.module.css';

type TypeFilter = string;
type StatusFilter = '' | '0' | '1';

interface RecomputeDialogProps {
  onClose: () => void;
  onRecomputed: () => void;
}

/** 全库标签重算弹窗：加载来源清单、勾选来源、执行重算并展示逐来源结果摘要。 */
function RecomputeDialog({ onClose, onRecomputed }: RecomputeDialogProps) {
  const showToast = useToastStore((s) => s.showToast);
  const labelTypeLabel = useLabelTypeResolver();

  const [sources, setSources] = useState<RecomputeSource[]>([]);
  const [selected, setSelected] = useState<string[]>([]);
  const [loadingSources, setLoadingSources] = useState(true);
  const [busy, setBusy] = useState(false);
  const [results, setResults] = useState<RecomputeResult[] | null>(null);

  // 挂载时加载来源清单；卸载时中止请求。
  useEffect(() => {
    const ac = new AbortController();
    api.labels
      .sources(ac.signal)
      .then((list) => {
        if (!ac.signal.aborted) setSources(list);
      })
      .catch(() => {
        if (ac.signal.aborted) return;
        setSources([]);
        showToast('加载规则失败');
      })
      .finally(() => {
        if (!ac.signal.aborted) setLoadingSources(false);
      });
    return () => ac.abort();
  }, [showToast]);

  const toggleSource = (type: string) => {
    setSelected((prev) =>
      prev.includes(type) ? prev.filter((t) => t !== type) : [...prev, type],
    );
  };

  const handleConfirm = async () => {
    setBusy(true);
    try {
      const res = await api.labels.recompute(selected);
      setResults(res);
      onRecomputed();
    } catch (e) {
      if (e instanceof DOMException && e.name === 'AbortError') return;
      showToast(e instanceof Error ? e.message : '重算失败');
    } finally {
      setBusy(false);
    }
  };

  return (
    <Overlay open onClose={onClose} title="重新计算" narrow
      footer={
        <div className={styles.formActions}>
          <button className={styles.formCancelBtn} onClick={onClose} disabled={busy}>取消</button>
          <button
            className={styles.formConfirmBtn}
            onClick={handleConfirm}
            disabled={busy || selected.length === 0}
          >
            {busy ? '处理中...' : '开始重算'}
          </button>
        </div>
      }
    >
      {loadingSources ? (
        <LoadingIndicator />
      ) : sources.length === 0 ? (
        <div className={styles.empty}>无可选规则</div>
      ) : (
        <div className={styles.recomputeList}>
          {sources.map((source) => (
            <label key={source.type} className={styles.recomputeItem}>
              <input
                type="checkbox"
                checked={selected.includes(source.type)}
                onChange={() => toggleSource(source.type)}
                disabled={busy}
              />
              <span>{source.display_name}</span>
            </label>
          ))}
        </div>
      )}
      {results && results.length > 0 && (
        <div className={styles.recomputeResults}>
          {results.map((r) => (
            <div key={r.type} className={styles.recomputeResultLine}>
              {labelTypeLabel(r.type)}：重算 {r.volume_count} 卷，新增关联 {r.added_count}，移除关联 {r.removed_count}，顺序更新 {r.order_updated_count}
            </div>
          ))}
        </div>
      )}
    </Overlay>
  );
}

interface FormDialogProps {
  title: string;
  value: string;
  confirmLabel: string;
  placeholder?: string;
  open: boolean;
  onConfirm: (value: string) => Promise<void>;
  onCancel: () => void;
}

function FormDialog({ title, value, confirmLabel, placeholder, open, onConfirm, onCancel }: FormDialogProps) {
  const [input, setInput] = useState(value);
  const [busy, setBusy] = useState(false);

  const handleConfirm = async () => {
    setBusy(true);
    try {
      await onConfirm(input);
    } finally {
      setBusy(false);
    }
  };

  // 弹窗打开期间 Enter=确认提交（busy 时忽略）。
  useEffect(() => {
    if (!open) return;
    const restore = pushContext({ mode: CONTEXT_MODAL, enterConfirm: true });
    const off = onNativeEvent('confirm', () => {
      if (!busy) void handleConfirm();
    });
    return () => {
      off();
      restore();
    };
  });

  return (
    <Overlay open={open} onClose={onCancel} title={title}
      footer={
        <div className={styles.formActions}>
          <button className={styles.formCancelBtn} onClick={onCancel} disabled={busy}>取消</button>
          <button className={styles.formConfirmBtn} onClick={handleConfirm} disabled={busy || !input.trim()}>
            {busy ? '处理中...' : confirmLabel}
          </button>
        </div>
      }
    >
      <input
        className={styles.formInput}
        type="text"
        value={input}
        placeholder={placeholder}
        onChange={(e) => setInput(e.target.value)}
        autoFocus
      />
    </Overlay>
  );
}

export function LabelManager() {
  const showToast = useToastStore((s) => s.showToast);
  // 标签类型取值与显示名取自标签类型清单来源；接口不可用时过滤器只剩「全部类型」
  const labelTypes = useLabelTypes();
  const labelTypeLabel = useLabelTypeResolver();

  const [labels, setLabels] = useState<LabelListEntry[]>([]);
  const [loading, setLoading] = useState(false);
  const [search, setSearch] = useState('');
  const [typeFilter, setTypeFilter] = useState<TypeFilter>('');
  const [statusFilter, setStatusFilter] = useState<StatusFilter>('');

  const [createOpen, setCreateOpen] = useState(false);
  const [recomputeOpen, setRecomputeOpen] = useState(false);
  const [renameTarget, setRenameTarget] = useState<LabelItem | null>(null);
  const [deleteTarget, setDeleteTarget] = useState<LabelItem | null>(null);

  const [refreshKey, setRefreshKey] = useState(0);

  useEffect(() => {
    const ac = new AbortController();
    (async () => {
      setLoading(true);
      try {
        const params: { q?: string; type?: string; disabled?: number } = {};
        if (search) params.q = search;
        if (typeFilter) params.type = typeFilter;
        if (statusFilter !== '') params.disabled = Number(statusFilter);
        const result = await api.labels.list(params, ac.signal);
        if (!ac.signal.aborted) setLabels(result);
      } catch {
        if (!ac.signal.aborted) showToast('加载标签失败');
      } finally {
        if (!ac.signal.aborted) setLoading(false);
      }
    })();
    return () => ac.abort();
  }, [search, typeFilter, statusFilter, refreshKey, showToast]);

  const refresh = () => setRefreshKey((k) => k + 1);

  const handleCreate = async (name: string) => {
    try {
      await api.labels.create(name);
      showToast('标签已创建');
      setCreateOpen(false);
      refresh();
    } catch (e) {
      showToast(e instanceof Error ? e.message : '创建失败');
    }
  };

  const handleRename = async (name: string) => {
    if (!renameTarget) return;
    try {
      await api.labels.rename(renameTarget.id, name);
      showToast('名称已更新');
      setRenameTarget(null);
      refresh();
    } catch (e) {
      showToast(e instanceof Error ? e.message : '改名失败');
    }
  };

  const handleToggleDisabled = async (label: LabelItem) => {
    try {
      await api.labels.setDisabled(label.id, !label.disabled);
      showToast(label.disabled ? '标签已启用' : '标签已禁用');
      refresh();
    } catch (e) {
      showToast(e instanceof Error ? e.message : '操作失败');
    }
  };

  const handleDelete = async () => {
    if (!deleteTarget) return;
    try {
      await api.labels.delete(deleteTarget.id);
      showToast('标签已删除');
      setDeleteTarget(null);
      refresh();
    } catch (e) {
      showToast(e instanceof Error ? e.message : '删除失败');
    }
  };

  const nonEmptyFilterCount = (search ? 1 : 0) + (typeFilter ? 1 : 0) + (statusFilter !== '' ? 1 : 0);

  const typeOptions: { value: TypeFilter; label: string }[] = [
    { value: '', label: '全部类型' },
    ...labelTypes.map((t) => ({ value: t.value, label: t.label })),
  ];

  const statusOptions: { value: StatusFilter; label: string }[] = [
    { value: '', label: '全部状态' },
    { value: '0', label: '正常' },
    { value: '1', label: '已禁用' },
  ];

  return (
    <div className={styles.container}>
      <div className={styles.toolbar}>
        <input
          className={styles.searchInput}
          type="text"
          placeholder="搜索标签..."
          value={search}
          onChange={(e) => setSearch(e.target.value)}
        />
        <select
          className={styles.select}
          data-testid="label-type-filter"
          value={typeFilter}
          onChange={(e) => setTypeFilter(e.target.value as TypeFilter)}
        >
          {typeOptions.map((o) => (
            <option key={o.value} value={o.value}>{o.label}</option>
          ))}
        </select>
        <select
          className={styles.select}
          value={statusFilter}
          onChange={(e) => setStatusFilter(e.target.value as StatusFilter)}
        >
          {statusOptions.map((o) => (
            <option key={o.value} value={o.value}>{o.label}</option>
          ))}
        </select>
        <button className={styles.addBtn} onClick={() => setRecomputeOpen(true)}>重新计算</button>
        <button className={styles.addBtn} onClick={() => setCreateOpen(true)}>新增标签</button>
      </div>

      <div className={styles.tableWrap}>
        <table className={styles.table}>
          <thead>
            <tr>
              <th className={styles.colType}>类型</th>
              <th className={styles.colName}>名称</th>
              <th className={styles.colActions}>操作</th>
            </tr>
          </thead>
          <tbody>
            {loading && labels.length === 0 && (
              <tr><td colSpan={3}><LoadingIndicator /></td></tr>
            )}
            {!loading && labels.length === 0 && (
              <tr><td colSpan={3} className={styles.empty}>
                {nonEmptyFilterCount > 0 ? '没有匹配的标签' : '暂无标签'}
              </td></tr>
            )}
            {labels.map((label) => {
              return (
                <tr key={label.id}>
                  <td>
                    <span
                      className={`${styles.typeBadge} ${styles[labelTypeClassName(label.type)] || ''}`}
                      data-testid="label-type-badge"
                    >
                      {labelTypeLabel(label.type)}
                    </span>
                  </td>
                  <td className={styles.nameCell}>
                    <span className={label.disabled ? styles.nameDisabled : ''}>{label.name}</span>
                  </td>
                  <td className={styles.actionsCell}>
                    {label.type === LABEL_MANUAL ? (
                      <>
                        <button className={styles.actionBtn} onClick={() => setRenameTarget(label)}>改名</button>
                        <button className={`${styles.actionBtn} ${styles.dangerBtn}`} onClick={() => setDeleteTarget(label)}>删除</button>
                      </>
                    ) : label.can_disable ? (
                      <button className={styles.actionBtn} onClick={() => handleToggleDisabled(label)}>
                        {label.disabled ? '启用' : '禁用'}
                      </button>
                    ) : null}
                  </td>
                </tr>
              );
            })}
          </tbody>
        </table>
      </div>

      {createOpen && (
        <FormDialog
          open
          title="新增标签"
          value=""
          confirmLabel="创建"
          placeholder="输入标签名称"
          onConfirm={handleCreate}
          onCancel={() => setCreateOpen(false)}
        />
      )}

      {renameTarget && (
        <FormDialog
          open
          title="修改标签名称"
          value={renameTarget.name}
          confirmLabel="保存"
          onConfirm={handleRename}
          onCancel={() => setRenameTarget(null)}
        />
      )}

      {recomputeOpen && (
        <RecomputeDialog
          onClose={() => setRecomputeOpen(false)}
          onRecomputed={refresh}
        />
      )}

      <ConfirmDialog
        open={deleteTarget !== null}
        title="确认删除"
        message={`确定要删除标签「${deleteTarget?.name}」吗？`}
        confirmLabel="删除"
        danger
        onConfirm={handleDelete}
        onCancel={() => setDeleteTarget(null)}
      />
    </div>
  );
}
