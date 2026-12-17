/**
 * Copyright 2026 Arayuz
 * SPDX-License-Identifier: AGPL-3.0-only
 */

/**
 * 图片像素坐标 ↔ 显示坐标换算。
 *
 * 能力：
 * - 纯 scale 换算：盒 = 图契约下图片像素 → 显示像素的缩放比（盒宽 / 自然宽）
 * - 多边形顶点的包围盒
 *
 * 契约：
 * - 缩放比为盒宽与自然宽之比。宿主保证 SmartImage 盒 aspect 恒等于图片 aspect，故盒高 /
 *   自然高与盒宽 / 自然宽相等，换算无留白偏移
 * - 盒或自然尺寸任一宽高非正时不可换算（返回 null）
 */

/** 计算图片像素 → 显示像素的缩放比（盒 = 图契约：scale = 盒宽 / 自然宽，与盒高 / 自然高相等）。
 *  盒或自然尺寸任一宽高非正时返回 null（不可换算）。 */
export function createScale(
  box: { width: number; height: number },
  natural: { width: number; height: number },
): number | null {
  if (box.width <= 0 || box.height <= 0 || natural.width <= 0 || natural.height <= 0) return null;
  return box.width / natural.width;
}

/** 多边形顶点的包围盒（图片像素坐标）；空多边形返回 null。 */
export function polygonBounds(
  polygon: [number, number][],
): { minX: number; minY: number; maxX: number; maxY: number } | null {
  if (polygon.length === 0) return null;
  let minX = Infinity;
  let minY = Infinity;
  let maxX = -Infinity;
  let maxY = -Infinity;
  for (const [x, y] of polygon) {
    if (x < minX) minX = x;
    if (y < minY) minY = y;
    if (x > maxX) maxX = x;
    if (y > maxY) maxY = y;
  }
  return { minX, minY, maxX, maxY };
}
