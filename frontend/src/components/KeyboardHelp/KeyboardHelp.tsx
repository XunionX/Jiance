/**
 * Copyright 2026 Arayuz
 * SPDX-License-Identifier: AGPL-3.0-only
 */

import styles from './KeyboardHelp.module.css';

const shortcuts = [
  {
    group: '页面导航',
    className: 'navigation',
    rows: [
      { keys: ['←', '→'], desc: '上一页 / 下一页（画廊 & 阅读器）' },
      { keys: ['↑', '↓'], desc: '上一卷 / 下一卷（阅读器）' },
      { keys: ['Esc'], desc: '返回画廊（阅读器）' },
      { keys: ['J'], desc: '跳转到指定页' },
      { keys: ['A'], desc: '打开自动播放面板（阅读器）' },
      { keys: ['Enter'], desc: '打开选中的漫画卷（画廊封面）' },
    ],
  },
  {
    group: '页码输入',
    className: 'pager',
    rows: [
      { keys: ['点击页码'], desc: '进入编辑模式' },
      { keys: ['Enter'], desc: '确认跳转' },
      { keys: ['Esc'], desc: '取消编辑' },
    ],
  },
  {
    group: '跳页弹窗',
    className: 'jump',
    rows: [
      { keys: ['Enter'], desc: '确认跳转' },
      { keys: ['Esc'], desc: '关闭面板' },
    ],
  },
  {
    group: '标签管理',
    className: 'label',
    rows: [
      { keys: ['Enter'], desc: '确认创建 / 改名' },
      { keys: ['Esc'], desc: '取消' },
    ],
  },
  {
    group: '设置',
    className: 'settings',
    rows: [],
  },
  {
    group: 'Overlay 弹窗',
    className: 'overlay',
    rows: [
      { keys: ['Esc'], desc: '关闭当前弹窗' },
    ],
  },
];

function KeyBlock({ keys }: { keys: string[] }) {
  return (
    <span className={styles.keyBlock}>
      {keys.map((k, i) => (
        <span key={i}>
          <span className={styles.key}>{k}</span>
          {i < keys.length - 1 && <span className={styles.comma}>, </span>}
        </span>
      ))}
    </span>
  );
}

export function KeyboardHelp() {
  const col1 = shortcuts.slice(0, 3);
  const col2 = shortcuts.slice(3);

  return (
    <div className={styles.grid}>
      <div className={styles.column}>
        {col1.map((group) => (
          <div key={group.className}>
            <h2 className={styles.groupTitle}>{group.group}</h2>
            <div data-group={group.className}>
              {group.rows.map((row, i) => (
                <div key={i} className={styles.row}>
                  <div className={styles.keyBindings}>
                    <KeyBlock keys={row.keys} />
                  </div>
                  <div className={styles.helpDesc}>{row.desc}</div>
                </div>
              ))}
            </div>
            <div className={styles.groupSpacer} />
          </div>
        ))}
      </div>
      <div className={styles.column}>
        {col2.map((group) => (
          <div key={group.className}>
            <h2 className={styles.groupTitle}>{group.group}</h2>
            <div data-group={group.className}>
              {group.rows.map((row, i) => (
                <div key={i} className={styles.row}>
                  <div className={styles.keyBindings}>
                    <KeyBlock keys={row.keys} />
                  </div>
                  <div className={styles.helpDesc}>{row.desc}</div>
                </div>
              ))}
            </div>
            <div className={styles.groupSpacer} />
          </div>
        ))}
      </div>
    </div>
  );
}
