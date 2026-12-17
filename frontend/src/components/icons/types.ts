/**
 * Copyright 2026 Arayuz
 * SPDX-License-Identifier: AGPL-3.0-only
 */

import type { SVGProps } from 'react';

/** 图标组件公共属性：规格属性（viewBox / aria-hidden / focusable）由组件固定写入，其余 SVG 属性透传。
 *  `color` 是颜色入口——缺省时取组件自带默认色（随上下文变色的图标默认为 `currentColor`），
 *  显式传入时覆盖，组件以该值充当 stroke / fill。 */
export type IconProps = Omit<SVGProps<SVGSVGElement>, 'viewBox' | 'aria-hidden' | 'focusable'> & {
  color?: string;
};
