/**
 * Copyright 2026 Arayuz
 * SPDX-License-Identifier: AGPL-3.0-only
 */

/**
 * 画廊显示模式登记：把各模式组件文件导出的模式声明注册到画廊服务层。
 *
 * 能力：
 * - 模式声明登记：逐个 import 各模式组件文件导出的声明（标识、标签、组件都在声明内给出），
 *   按顺序注册进画廊服务层
 * - 扩展点：新增显示模式 = 创建实现组件（模式声明在组件文件末尾导出）+ 本文件 import 一条
 *   声明 + 注册一行，零框架文件修改
 *
 * 契约：声明内容沿用 GalleryDisplayMode 契约（见 ./types.ts）。
 */
import { registerDisplayMode } from '@/components/Gallery/service';
import { coverOnlyMode } from './CoverGrid';

registerDisplayMode(coverOnlyMode);
