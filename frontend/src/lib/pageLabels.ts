/**
 * Copyright 2026 Arayuz
 * SPDX-License-Identifier: AGPL-3.0-only
 */

/**
 * 页标签生成：由卷标识与页号产出一页的标签组。
 *
 * 能力：页标签的唯一生成入口。
 *
 * 契约：
 * - 只产出标签内容，不定义也不引用标签类型：返回值结构上满足使用方的标签组类型
 * - 键名与页身份字段一致，顺序固定为先卷后页；不校验范围、不缓存，每次返回新数组
 */

/**
 * 由卷标识与页号生成一页的标签组：恰好两个键值对，`volumeId` 在前、`pageIndex` 在后，
 * 值为入参数字。
 */
export function pageLabels(volumeId: number, pageIndex: number) {
  return [
    { key: 'volumeId', value: volumeId },
    { key: 'pageIndex', value: pageIndex },
  ];
}
