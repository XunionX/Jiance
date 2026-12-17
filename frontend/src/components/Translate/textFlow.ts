/**
 * Copyright 2026 Arayuz
 * SPDX-License-Identifier: AGPL-3.0-only
 */

/**
 * 覆盖层按形状填充的排版计算：把整段文本按各覆盖形状的容量依次拆分，并据此选字号。
 *
 * 能力：
 * - 按形状容量拆分文本（竖排：每个形状是一列；横排：每个形状是一段矩形，按行 × 每行字数）
 * - 按「全部形状的总容量装得下整段文本」二分求最大可用字号
 *
 * 契约：
 * - 形状以原图像素给出（宽 / 高），文本按 Unicode 字符逐个计量
 * - 容量按 CJK 全宽 1em 保守估算：实际渲染只会更宽松，不会溢出；形状裁剪另作兜底
 * - 容量不足时返回下限字号（宁可小也不让文字溢出形状）
 */

/** 自适应字号下限 / 上限（原图像素）：极小形状保底可读，避免字号失控。 */
export const MIN_FONT_SIZE = 6;
export const MAX_FONT_SIZE = 96;
/** 行距系数：与覆盖层样式 `line-height` 一致，供容量估算。 */
export const LINE_HEIGHT_FACTOR = 1.15;

/** 排版用的形状尺寸（原图像素）。 */
export interface FlowShape {
  width: number;
  height: number;
}

/** 单个形状按字号可容纳的字数：竖排只有一列（列宽受形状宽度约束）、横排按行 × 每行字数；装不下时为 0。 */
export function shapeCapacity(
  shape: FlowShape,
  fontSize: number,
  vertical: boolean,
  lineHeight: number,
): number {
  const unit = fontSize * lineHeight;
  // 竖排：列宽与列内字距都按「字号 × 行距」计（实测竖排逐字推进与行距一致）；
  // 横排：行高按「字号 × 行距」、每行字数按字号计
  const lines = Math.floor((vertical ? shape.width : shape.height) / unit);
  const perLine = Math.floor((vertical ? shape.height : shape.width) / unit);
  return Math.max(0, lines) * Math.max(0, perLine);
}

/** 全部形状在该字号下的总容量。 */
export function shapesCapacity(
  shapes: FlowShape[],
  fontSize: number,
  vertical: boolean,
  lineHeight: number,
): number {
  return shapes.reduce(
    (total, shape) => total + shapeCapacity(shape, fontSize, vertical, lineHeight),
    0,
  );
}

/** 按形状容量把整段文本依次拆分到各形状；装不下的余量并入最后一个形状（正常不出现，字号搜索已保证）。 */
export function splitTextByShapes(
  text: string,
  shapes: FlowShape[],
  fontSize: number,
  vertical: boolean,
  lineHeight: number,
): string[] {
  const characters = [...text];
  const chunks: string[] = [];
  let index = 0;
  for (const shape of shapes) {
    const capacity = shapeCapacity(shape, fontSize, vertical, lineHeight);
    chunks.push(characters.slice(index, index + capacity).join(''));
    index += capacity;
    if (index >= characters.length) {
      break;
    }
  }
  if (chunks.length === 0) {
    return [text];
  }
  while (chunks.length < shapes.length) {
    chunks.push('');
  }
  if (index < characters.length) {
    chunks[chunks.length - 1] += characters.slice(index).join('');
  }
  return chunks;
}

/** 按形状容量二分求最大可用字号：保证全部形状装得下整段文本，装不下时取下限。 */
export function fitFontSizeByShapes(
  text: string,
  shapes: FlowShape[],
  vertical: boolean,
  lineHeight: number = LINE_HEIGHT_FACTOR,
): number {
  const length = [...text].length;
  if (length === 0 || shapes.length === 0) {
    return MIN_FONT_SIZE;
  }
  if (shapesCapacity(shapes, MIN_FONT_SIZE, vertical, lineHeight) < length) {
    return MIN_FONT_SIZE;
  }
  let low = MIN_FONT_SIZE;
  let high = MAX_FONT_SIZE;
  for (let iteration = 0; iteration < 8; iteration += 1) {
    const middle = (low + high) / 2;
    if (shapesCapacity(shapes, middle, vertical, lineHeight) >= length) {
      low = middle;
    } else {
      high = middle;
    }
  }
  return low;
}
