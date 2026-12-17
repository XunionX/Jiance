/**
 * Copyright 2026 Arayuz
 * SPDX-License-Identifier: AGPL-3.0-only
 */

/**
 * 阅读器显示模式登记：把各模式组件文件导出的模式声明注册到阅读器服务层。
 *
 * 能力：
 * - 模式声明登记：逐个 import 各模式组件文件导出的声明（标识、标签、组件、缩放约束、静态
 *   能力声明都在声明内给出；模式设置由各模式组件自己的设置模块声明，不在注册声明内），
 *   按顺序注册进阅读器服务层
 * - 扩展点：新增显示模式 = 创建实现组件（模式声明与设置字段都在组件文件内声明）+ 本文件
 *   import 一条声明 + 注册一行，零框架文件修改
 *
 * 契约：声明内容沿用 ReaderDisplayMode 契约（见 ./types.ts）。
 */
import { registerDisplayMode } from '@/components/Reader/service';
import { singleMode } from './SingleMode';
import { doubleMode } from './DoubleMode';
import { scrollMode } from './ScrollMode';
import { rowFillMode } from './RowFillMode';

registerDisplayMode(singleMode);
registerDisplayMode(doubleMode);
registerDisplayMode(scrollMode);
registerDisplayMode(rowFillMode);
