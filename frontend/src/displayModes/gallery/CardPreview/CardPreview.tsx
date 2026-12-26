/**
 * Copyright 2026 Arayuz
 * SPDX-License-Identifier: AGPL-3.0-only
 */

import { forwardRef, useMemo } from 'react';
import { createPortal } from 'react-dom';
import { TRANSPARENT_IMG } from '@/api/client';
import type { LabelItem } from '@/api/types';
import { labelTypeClassName } from '@/constants';
import styles from './CardPreview.module.css';

interface CardPreviewProps {
  /** 缩略图地址闭包：传入页序号返回该页缩略图完整地址（取自画廊交付的卷视图） */
  thumbnail: (num: number) => string;
  mousePos: { x: number; y: number };
  labels: LabelItem[];
  pageCount: number;
  failed: boolean;
  previewCount: number;
  onLabelClick: (labelId: number) => void;
  /** 根节点的面板指针事件（显隐由调用方的悬停显隐控制） */
  panelProps?: {
    onPointerEnter: (e: React.PointerEvent) => void;
    onPointerLeave: (e: React.PointerEvent) => void;
  };
}

const THUMB_W = 160;
const THUMB_H = 220;
const GAP = 4;
const PAD = 8;
const MARGIN = 8;
const POINTER_GAP = 12;
const SECTION_GAP = 8;
const LABEL_ROW_H = 28;
const LABEL_MAX_ROWS = 3;

function posStyle(mousePos: { x: number; y: number }, labels: LabelItem[], popupW: number) {
  const { x: mX, y: mY } = mousePos;

  const labelH = labels.length > 0
    ? SECTION_GAP + Math.min(Math.ceil(labels.length / 3) * LABEL_ROW_H, LABEL_MAX_ROWS * LABEL_ROW_H)
    : 0;
  const popupH = PAD * 2 + THUMB_H + labelH;

  let top = mY - popupH - POINTER_GAP;
  if (top < MARGIN) {
    top = mY + POINTER_GAP;
  }

  let left = mX - popupW / 2;
  if (left < MARGIN) {
    left = MARGIN;
  } else if (left + popupW > window.innerWidth - MARGIN) {
    left = window.innerWidth - popupW - MARGIN;
  }

  return { left, top };
}

function typeClass(type: string): string {
  return styles[labelTypeClassName(type)] ?? '';
}

export const CardPreview = forwardRef<HTMLDivElement, CardPreviewProps>(function CardPreview({
  thumbnail,
  mousePos,
  labels,
  pageCount,
  failed,
  previewCount,
  onLabelClick,
  panelProps,
}: CardPreviewProps, ref) {
  const actualCount = Math.min(previewCount, pageCount);
  const contentW = actualCount * THUMB_W + (actualCount - 1) * GAP;
  const popupW = contentW + PAD * 2;

  const pos = useMemo(() => posStyle(mousePos, labels, popupW), [mousePos, labels, popupW]);
  const thumbs = useMemo(
    () => Array.from({ length: actualCount }, (_, i) => i),
    [actualCount],
  );

  return createPortal(
    <div
      ref={ref}
      data-testid="card-preview"
      className={styles.popup}
      style={{ left: pos.left, top: pos.top }}
      {...panelProps}
    >
      <div className={styles.thumbnails}>
        {thumbs.map(i => (
          <img
            key={i}
            className={styles.thumbnail}
            src={failed ? TRANSPARENT_IMG : thumbnail(i)}
            alt={`thumb ${i + 1}`}
          />
        ))}
      </div>
      {labels.length > 0 && (
        <div className={styles.labels}>
          {labels.map(label => (
            <button
              key={label.id}
              data-testid="preview-label"
              className={`${styles.label} ${typeClass(label.type)}`}
              onClick={(e) => { e.stopPropagation(); onLabelClick(label.id); }}
            >
              <span className={`${styles.dot} ${typeClass(label.type)}`} />
              {label.name}
            </button>
          ))}
        </div>
      )}
    </div>,
    document.body,
  );
});
