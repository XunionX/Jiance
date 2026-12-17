/**
 * Copyright 2026 Arayuz
 * SPDX-License-Identifier: AGPL-3.0-only
 */

import { useState, useEffect } from 'react';
import { Overlay } from '@/components/Overlay/Overlay';
import { api } from '@/api/client';
import { LoadingIndicator } from '../LoadingIndicator/LoadingIndicator';
import { normalizeDisplayPath, type DirEntry } from '@/api/types';
import styles from './DirectoryBrowser.module.css';

interface DirectoryBrowserProps {
  open: boolean;
  initialPath?: string;
  onSelect: (path: string) => void;
  onClose: () => void;
}

export function DirectoryBrowser({
  open,
  initialPath,
  onSelect,
  onClose,
}: DirectoryBrowserProps) {
  const [currentPath, setCurrentPath] = useState(initialPath || '/');
  const [entries, setEntries] = useState<DirEntry[]>([]);
  const [parentPath, setParentPath] = useState<string | null>(null);
  const [roots, setRoots] = useState<DirEntry[]>([]);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    if (!open) return;
    const ac = new AbortController();
    const signal = ac.signal;

    const load = async () => {
      setLoading(true);
      setError(null);
      try {
        const res = await api.browseDirectory(currentPath, signal);
        if (signal.aborted) return;
        setCurrentPath(res.current_path);
        setParentPath(res.parent_path);
        setEntries(res.entries);
        setRoots(res.roots);
      } catch (e) {
        if ((e as DOMException).name === 'AbortError') return;
        setError((e as Error).message);
      } finally {
        if (!signal.aborted) setLoading(false);
      }
    };
    load();

    return () => ac.abort();
  }, [open, currentPath]);

  const navigateTo = (path: string) => {
    setCurrentPath(path);
  };

  const goUp = () => {
    if (parentPath) navigateTo(parentPath);
  };

  const footer = (
    <div className={styles.footer}>
      <button className={styles.cancelBtn} onClick={onClose}>取消</button>
      <button className={styles.confirmBtn} onClick={() => onSelect(currentPath)}>选择此文件夹</button>
    </div>
  );

  return (
    <Overlay open={open} onClose={onClose} title="选择目录" footer={footer} wide>
      <div className={styles.pathBar}>{normalizeDisplayPath(currentPath)}</div>

      {loading && <LoadingIndicator />}
      {error && <div className={styles.statusText}>{error}</div>}
      {!loading && !error && entries.length === 0 && (
        <div className={styles.statusText}>空目录</div>
      )}

      {!loading && !error && (entries.length > 0 || roots.length > 0) && (
        <div className={styles.list}>
          {parentPath && (
            <div className={styles.item} onClick={goUp}>
              <span className={styles.icon}>📁</span>
              <span>..</span>
            </div>
          )}
          {roots.length > 0 && (
            <>
              <div className={styles.sectionLabel}>其他位置</div>
              <div className={styles.rootsRow}>
                {roots.map((root) => (
                  <div
                    key={root.path}
                    className={styles.rootChip}
                    onClick={() => navigateTo(root.path)}
                    title={root.path}
                  >
                    <span>💾</span>
                    <span>{root.name}</span>
                  </div>
                ))}
              </div>
              <div className={styles.divider} />
            </>
          )}
          {entries.map((entry) => (
            <div
              key={entry.path}
              className={styles.item}
              onClick={() => navigateTo(entry.path)}
            >
              <span className={styles.icon}>📁</span>
              <span>{entry.name}</span>
            </div>
          ))}
        </div>
      )}
    </Overlay>
  );
}
