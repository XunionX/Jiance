/**
 * Copyright 2026 Arayuz
 * SPDX-License-Identifier: AGPL-3.0-only
 */

/**
 * 扫描状态浮层组件。
 *
 * 能力：
 * - 扫描中、结果与失败状态呈现
 * - 扫描模式显示名解析与兜底
 * - 结果与失败状态自动与点击清除
 */

import { useEffect } from 'react';
import { useLibraryStore } from '@/stores/library';
import { useScanModes, useScanModeResolver } from '@/stores/scanModes';
import styles from './ScanOverlay.module.css';

/** 清单为空（接口不可用）且本次扫描未带模式取值时的兜底文案，保证模式标签不为空。 */
const FALLBACK_MODE_LABEL = '扫描';

export function ScanOverlay() {
  const scanning = useLibraryStore((s) => s.scanning);
  const scanMode = useLibraryStore((s) => s.scanMode);
  const scanResult = useLibraryStore((s) => s.scanResult);
  const scanError = useLibraryStore((s) => s.scanError);
  const clearScanState = useLibraryStore((s) => s.clearScanState);
  // 扫描模式显示名取自扫描模式清单来源（缺省回退首条语义）；接口不可用时降级回显取值，
  // 取值也拿不到（清单为空且本次未带模式）时回落到非空兜底文案
  const scanModes = useScanModes();
  const scanModeLabel = useScanModeResolver();
  const resolvedModeLabel = scanModeLabel(scanMode ?? scanModes[0]?.value ?? '');
  const modeLabel = resolvedModeLabel || FALLBACK_MODE_LABEL;

  useEffect(() => {
    if (!scanResult && !scanError) return;
    const timer = setTimeout(() => {
      clearScanState();
    }, 3000);
    return () => clearTimeout(timer);
  }, [scanResult, scanError, clearScanState]);

  if (!scanning && !scanResult && !scanError) return null;

  return (
    <div className={styles.overlay} onClick={clearScanState}>
      <div className={styles.card} onClick={(e) => e.stopPropagation()}>
        {scanning && (
          <>
            <div className={styles.spinner} />
            <div className={styles.text} data-testid="scan-mode-label">正在{modeLabel}...</div>
          </>
        )}
        {scanResult && (
          <>
            <div className={styles.checkmark} />
            <div className={styles.text} data-testid="scan-mode-label">{modeLabel}完成</div>
            <div className={styles.stats} data-testid="scan-stats">
              <span data-testid="scan-stat-added">新增 {scanResult.added}</span>
              <span data-testid="scan-stat-updated">修改 {scanResult.updated}</span>
              <span data-testid="scan-stat-removed">删除 {scanResult.removed}</span>
            </div>
          </>
        )}
        {scanError && (
          <>
            <div className={styles.cross} />
            <div className={styles.text}>扫描失败</div>
            <div className={styles.errorMsg}>{scanError}</div>
          </>
        )}
      </div>
    </div>
  );
}
