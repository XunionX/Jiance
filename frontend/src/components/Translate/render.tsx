/**
 * Copyright 2026 Arayuz
 * SPDX-License-Identifier: AGPL-3.0-only
 */

/**
 * 译文图层呈现：把译文按识别单元的覆盖形状覆盖回原文字位置。
 *
 * 能力：
 * - 覆盖呈现：逐单元铺背景形状层（贴轮廓裁剪）并按形状顺序填充文字，文字在各自形状内居中
 * - 两种排版：竖排每个形状承载一列，横排每个形状承载一块
 * - 识别区域叠加：叠加覆盖轮廓与单元编号
 *
 * 契约：
 * - 坐标 = 原图像素，不做显示尺寸换算（图片已提供像素宿主）
 * - `source_units` 与 `translations` 同序配对；无译文的单元不绘制文字
 * - 层 status 为空（null）时整层不绘制
 * - 每个单元只在自身覆盖形状内绘制；字号由该单元全部形状的可替换范围反推，同一单元内统一
 * - 识别区域叠加只叠加轮廓与编号，不改变文字位置与字号
 */
import type { ReactNode } from 'react';
import type { Polygon, Unit } from './recognition';
import type { TranslationStatus } from './layer';
import { fitFontSizeByShapes, splitTextByShapes, LINE_HEIGHT_FACTOR } from './textFlow';
import styles from './TranslationLayer.module.css';

/** 覆盖范围核对层逐单元配色（按单元序号循环取色）。 */
const COVERAGE_COLORS = ['#e11d48', '#2563eb', '#16a34a', '#d97706', '#7c3aed', '#0891b2'];

/** 单元编号的字号（原图像素）。 */
const COVERAGE_NUMBER_SIZE = 24;

interface Bounds {
  minX: number;
  minY: number;
  maxX: number;
  maxY: number;
}

/** 单个覆盖多边形的顶点包围盒；空多边形返回 null。 */
function polygonBounds(polygon: Polygon): Bounds | null {
  if (polygon.points.length === 0) return null;
  let minX = Infinity;
  let minY = Infinity;
  let maxX = -Infinity;
  let maxY = -Infinity;
  for (const point of polygon.points) {
    if (point.x < minX) minX = point.x;
    if (point.y < minY) minY = point.y;
    if (point.x > maxX) maxX = point.x;
    if (point.y > maxY) maxY = point.y;
  }
  return { minX, minY, maxX, maxY };
}

/** 形状组的合并包围盒；全部为空时返回 null。 */
function polygonsBounds(polygons: readonly Polygon[]): Bounds | null {
  let bounds: Bounds | null = null;
  for (const polygon of polygons) {
    const current = polygonBounds(polygon);
    if (!current) continue;
    if (!bounds) {
      bounds = { ...current };
      continue;
    }
    bounds.minX = Math.min(bounds.minX, current.minX);
    bounds.minY = Math.min(bounds.minY, current.minY);
    bounds.maxX = Math.max(bounds.maxX, current.maxX);
    bounds.maxY = Math.max(bounds.maxY, current.maxY);
  }
  return bounds;
}

/** 把多边形换算为相对某包围盒的百分比顶点串（相对该盒裁剪用）。 */
function polygonClip(polygon: Polygon, bounds: Bounds): string {
  const spanX = bounds.maxX - bounds.minX || 1;
  const spanY = bounds.maxY - bounds.minY || 1;
  const clamp = (value: number) => Math.min(100, Math.max(0, value));
  return polygon.points
    .map((point) => {
      const percentX = clamp(((point.x - bounds.minX) / spanX) * 100);
      const percentY = clamp(((point.y - bounds.minY) / spanY) * 100);
      return `${percentX.toFixed(2)}% ${percentY.toFixed(2)}%`;
    })
    .join(', ');
}

/** 多边形的 SVG 顶点串（原图像素坐标）。 */
function polygonPoints(polygon: Polygon): string {
  return polygon.points.map((point) => `${point.x},${point.y}`).join(' ');
}

/** 单元内一个覆盖形状：相对单元包围盒的区域与自身的裁剪。 */
interface UnitShape {
  /** 相对单元包围盒的位置与尺寸（原图像素） */
  left: number;
  top: number;
  width: number;
  height: number;
  /** 相对该形状自身包围盒的裁剪（文字越界的兜底） */
  clip: string;
}

/** 一个单元的覆盖形状组：相对单元包围盒的每个形状区域与自身轮廓裁剪。 */
function unitShapes(unit: Unit, bounds: Bounds): UnitShape[] {
  const shapes: UnitShape[] = [];
  for (const polygon of unit.polygons) {
    const shapeBounds = polygonBounds(polygon);
    if (!shapeBounds || polygon.points.length < 3) continue;
    shapes.push({
      left: shapeBounds.minX - bounds.minX,
      top: shapeBounds.minY - bounds.minY,
      width: Math.max(1, shapeBounds.maxX - shapeBounds.minX),
      height: Math.max(1, shapeBounds.maxY - shapeBounds.minY),
      clip: polygonClip(polygon, shapeBounds),
    });
  }
  return shapes;
}

/** 单个单元的覆盖呈现：背景形状层贴轮廓，文字按形状顺序依次填充。 */
function UnitBox({ unit, text }: { unit: Unit; text: string }) {
  const bounds = polygonsBounds(unit.polygons);
  if (!bounds) return null;
  const shapes = unitShapes(unit, bounds);
  if (shapes.length === 0) return null;
  const vertical = unit.direction === 'vertical';
  // 字号由全部形状的可替换范围反推（同一单元内统一），文字按形状顺序依次填充
  const fontSize = fitFontSizeByShapes(text, shapes, vertical);
  const chunks = splitTextByShapes(text, shapes, fontSize, vertical, LINE_HEIGHT_FACTOR);
  return (
    <div
      className={styles.box}
      data-testid="translation-box"
      data-orientation={vertical ? 'vertical' : 'horizontal'}
      style={{
        left: bounds.minX,
        top: bounds.minY,
        width: Math.max(1, bounds.maxX - bounds.minX),
        height: Math.max(1, bounds.maxY - bounds.minY),
        fontSize,
      }}
    >
      {shapes.map((shape, index) => (
        <span
          key={`shape-${index}`}
          className={styles.shape}
          style={{ clipPath: `polygon(${shape.clip})` }}
        />
      ))}
      {chunks.map((chunk, index) => {
        const shape = shapes[index];
        if (shape === undefined || chunk === '') return null;
        return (
          <span
            key={`text-${index}`}
            data-testid="translation-text"
            className={vertical ? `${styles.segment} ${styles.vertical}` : styles.segment}
            style={{
              left: shape.left,
              top: shape.top,
              width: shape.width,
              height: shape.height,
              clipPath: `polygon(${shape.clip})`,
            }}
          >
            <span className={styles.text}>{chunk}</span>
          </span>
        );
      })}
    </div>
  );
}

/** 覆盖范围核对层：各单元覆盖多边形的轮廓与单元编号；纯叠加，不参与排版。 */
function CoverageLayer({ units }: { units: readonly Unit[] }) {
  return (
    <svg
      className={styles.coverage}
      data-testid="translation-coverage"
      preserveAspectRatio="none"
    >
      {units.map((unit, unitIndex) => {
        const color = COVERAGE_COLORS[unitIndex % COVERAGE_COLORS.length] ?? '#e11d48';
        const bounds = polygonsBounds(unit.polygons);
        return (
          <g key={unitIndex}>
            {unit.polygons.map((polygon, polygonIndex) =>
              polygon.points.length >= 3 ? (
                <polygon
                  key={polygonIndex}
                  points={polygonPoints(polygon)}
                  fill={color}
                  fillOpacity={0.08}
                  stroke={color}
                  strokeWidth={1.5}
                  strokeOpacity={0.9}
                  vectorEffect="non-scaling-stroke"
                />
              ) : null,
            )}
            {bounds && (
              <text
                x={bounds.minX}
                y={bounds.minY}
                fontSize={COVERAGE_NUMBER_SIZE}
                fill={color}
                stroke="#fff"
                strokeWidth={3}
                paintOrder="stroke"
              >
                {unitIndex + 1}
              </text>
            )}
          </g>
        );
      })}
    </svg>
  );
}

/** 译文图层：按层 status 的识别结果与译文配对呈现。 */
export function TranslationLayer({ status }: { status: TranslationStatus }) {
  const units = status.source_units;
  const translations = status.translations;
  return (
    <div className={styles.layer} data-testid="translation-layer" data-phase={status.phase}>
      {units.map((unit, index) => {
        const text = translations[index] ?? '';
        return text === '' ? null : <UnitBox key={index} unit={unit} text={text} />;
      })}
      {status.show_coverage && <CoverageLayer units={units} />}
    </div>
  );
}

/** 图层生成器：入参即层 status；无状态（null）时不绘制。 */
export function renderTranslationLayer(status: TranslationStatus | null): ReactNode {
  if (status === null) return null;
  return <TranslationLayer status={status} />;
}
