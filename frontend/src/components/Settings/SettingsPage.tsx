/**
 * Copyright 2026 Arayuz
 * SPDX-License-Identifier: AGPL-3.0-only
 */

/**
 * 设置页内容组件。
 *
 * 能力：
 * - 设置分区渲染与编辑保存（草稿值与分区变更动作）
 * - 书库目录管理（列表与目录浏览器）
 * - 模型管理入口
 * - 对外暴露保存句柄
 */

import { useState, useEffect, useCallback, forwardRef, useImperativeHandle } from 'react';
import { useSettingsSections } from '@/stores/settings';
import { useLibraryStore } from '@/stores/library';
import { useUIStore } from '@/stores/ui';
import { normalizeDisplayPath } from '@/api/types';
import { DirectoryBrowser } from '@/components/DirectoryBrowser';
import { CloseIcon, PlusIcon } from '@/components/icons';
import { SettingsForm } from './SettingsForm';
import { ModelManagerSection } from './ModelManagerSection';
import styles from './SettingsPage.module.css';

export interface SettingsPageHandle {
  save: () => Promise<void>;
}

/* 书库目录「+」添加按钮（PlusIcon：白十字）：
   图标端点 0.75~9.25 + 圆头 0.75 → 墨迹充满 10×10 viewBox，图像右缘 = 墨迹右缘；
   按钮左右对称内边距（4px 8px）水平居中 → 十字墨迹右缘 = 盒右缘 − 8px = 盒缘线 L − 8px（墨迹线）。
   id="settings-add-root" 供 OnboardingTour 高亮定位。 */

/* 路径行 ✕ 删除按钮（CloseIcon：X 形，墨迹充满 viewBox）：
   20×20 透明盒右缘贴盒缘线 L，盒内 flex-end + 右内缩 8px → 墨迹右缘 = L−8px；
   stroke 走 currentColor，hover 过渡变红（见 .removeBtn）。 */

export const SettingsPage = forwardRef<SettingsPageHandle>((_props, ref) => {
  const closeOverlay = useUIStore((s) => s.closeOverlay);
  const sections = useSettingsSections();

  const roots = useLibraryStore((s) => s.roots);
  const fetchRoots = useLibraryStore((s) => s.fetchRoots);
  const addRoot = useLibraryStore((s) => s.addRoot);
  const removeRoot = useLibraryStore((s) => s.removeRoot);

  // 编辑暂存：模块标识 → 字段键 → 值（保存前不落存储）
  const [dirtyValues, setDirtyValues] = useState<Record<string, Record<string, string>>>({});
  const [showBrowser, setShowBrowser] = useState(false);

  useEffect(() => {
    const ac = new AbortController();
    fetchRoots(ac.signal);
    return () => ac.abort();
  }, [fetchRoots]);

  const visibleSections = sections.filter(
    (s) => s.fields.some((f) => f.visible)
  );

  const handleFieldChange = (moduleKey: string, key: string, value: string) => {
    setDirtyValues((prev) => ({ ...prev, [moduleKey]: { ...prev[moduleKey], [key]: value } }));
  };

  const handleSave = useCallback(async () => {
    if (Object.keys(dirtyValues).length === 0) {
      closeOverlay();
      return;
    }
    // 各分区把本分区变更交给对应分区的变更动作（存储路由与清洗在核心完成）
    for (const section of sections) {
      const changes = dirtyValues[section.module];
      if (!changes || Object.keys(changes).length === 0) continue;
      section.onChange(changes);
    }
    setDirtyValues({});
    closeOverlay();
  }, [dirtyValues, sections, closeOverlay]);

  useImperativeHandle(ref, () => ({ save: handleSave }), [handleSave]);

  return (
    <div className={styles.content}>
      <section>
        <div className={styles.secHead}>
          <h3 className={styles.secTitle}>书库目录</h3>
          <button
            className={styles.addRootBtn}
            onClick={() => setShowBrowser(true)}
            id="settings-add-root"
            title="添加书库目录"
            aria-label="添加书库目录"
          >
            <PlusIcon />
          </button>
        </div>
        <div className={styles.rows}>
          {roots.map((root) => (
            <div key={root.id} className={styles.row}>
              <span className={styles.rootPath}>{normalizeDisplayPath(root.path)}</span>
              <button className={styles.removeBtn} onClick={() => removeRoot(root.id)} aria-label="删除" title="删除">
                <CloseIcon />
              </button>
            </div>
          ))}
          {roots.length === 0 && (
            <div className={styles.emptyHint}>暂无书库目录</div>
          )}
        </div>
        {showBrowser && (
          <DirectoryBrowser
            open
            onSelect={(path) => { addRoot(path); setShowBrowser(false); }}
            onClose={() => setShowBrowser(false)}
          />
        )}
      </section>

      <section>
        <div className={styles.secHead}>
          <h3 className={styles.secTitle}>模型管理</h3>
        </div>
        <ModelManagerSection />
      </section>

      {visibleSections.map((section) => (
        <section key={section.module}>
          <div className={styles.secHead}>
            <h3 className={styles.secTitle}>{section.title}</h3>
          </div>
          <SettingsForm
            fields={section.fields}
            getValue={(key) => dirtyValues[section.module]?.[key] ?? section.value(key)}
            onChange={(key, value) => handleFieldChange(section.module, key, value)}
          />
        </section>
      ))}
    </div>
  );
});
