/**
 * Copyright 2026 Arayuz
 * SPDX-License-Identifier: AGPL-3.0-only
 */

import styles from './CapabilityGate.module.css';

/**
 * 能力门槛说明页：浏览器不具备 WebCodecs `ImageDecoder` 能力时整页硬拦截，
 * 说明动图功能不可用并给出支持范围与更换建议；能力具备时不渲染本页。
 *
 * e2e 锚点：根容器 `data-testid="capability-gate"`。
 */
export function CapabilityGate() {
  return (
    <div className={styles.gate} data-testid="capability-gate">
      <div className={styles.card}>
        <h1 className={styles.title}>当前浏览器不支持动图显示功能</h1>
        <p className={styles.desc}>
          简册的动图（动画 GIF / 动画 WebP）显示依赖浏览器的 WebCodecs{' '}
          <code>ImageDecoder</code> 能力，当前浏览器未提供该接口。
        </p>
        <ul className={styles.support}>
          <li>
            支持的浏览器：<strong>Chrome / Edge 94+</strong>
          </li>
          <li>
            支持的浏览器：<strong>Firefox 130+</strong>
          </li>
          <li>
            支持的浏览器：<strong>Safari 17+</strong>
          </li>
        </ul>
        <p className={styles.advice}>
          建议升级浏览器到最新版本，或更换为上述受支持的浏览器后再使用本应用。
        </p>
      </div>
    </div>
  );
}
