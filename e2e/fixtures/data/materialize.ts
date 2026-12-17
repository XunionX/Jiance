/**
 * Copyright 2026 Arayuz
 * SPDX-License-Identifier: AGPL-3.0-only
 */

/**
 * e2e 共享组物化。
 *
 * 能力：
 * - 按特征表把已物化共享组物化到运行时隔离区：提交卷从仓库只读素材拷入、生成卷按构造器写入
 * - 按 mtime 带固定全部已物化卷的 mtime（folder 卷取目录、容器卷取文件）
 * - 运行时物化区回收（幂等，可重复调用）
 *
 * 契约：
 * - 全部物化产物落在 `RUNTIME_BASE/groups/`（ws/容器隔离数据区），**绝不写入项目代码树**；
 *   `SOURCE_GROUP_ROOTS` 下的仓库素材只读，物化开始时整体重置运行时组区
 * - 提交卷（`source === 'committed'`）从源目录原样拷入（目录卷递归）；源缺失即抛错
 * - 生成卷（`source === 'generated'`）的字节按标题绑定在 `GENERATED_BYTES`；
 *   缺少绑定即抛错（物化开关与构造器绑定必须同步）
 * - 幂等：重复调用重置后重建；已物化卷在每次调用后 mtime 均为特征表取值
 */
import { cpSync, existsSync, mkdirSync, rmSync, utimesSync, writeFileSync } from 'fs';
import { dirname, resolve } from 'path';
import { RUNTIME_BASE } from '../core/paths';
import { buildAnimMultiZip, buildAnimRestartZip, buildAnimZip, buildBigAnimZip, buildBrokenImageZip, buildPng, buildStoredZip } from './builders';
import {
  SOURCE_GROUP_ROOTS,
  materializedGroupRoots,
  materializedVolumes,
  volumeDiskPath,
  type VolumeSpec,
} from './registry';

/** 运行时物化组区（每次物化整体重置）。 */
const RUNTIME_GROUPS_DIR = resolve(RUNTIME_BASE, 'groups');

/** 提交卷在仓库内的源路径（只读素材）。 */
function sourceDiskPath(spec: VolumeSpec): string {
  return resolve(SOURCE_GROUP_ROOTS[spec.group], spec.relPath);
}

/** 生成卷字节：按标题绑定构造器（仅覆盖已物化卷） */
function generatedBytes(spec: VolumeSpec): Buffer {
  switch (spec.title) {
    // 单页卷：120×180 纯色 PNG（条目名与内容均与其它卷互异）
    case 'sample-one-page':
      return buildStoredZip([{ name: 'single_001.png', data: buildPng(120, 180, [255, 160, 40]) }]);
    // 伪 zip：纯文本、无 PK magic，zip crate 打开必失败
    case 'zzz_broken_zip':
      return Buffer.from('this is not a real zip archive' + ' '.repeat(12), 'utf8');
    // 合法 zip（stored）内含文本伪 jpg：可打开但解码失败
    case 'zzz_broken_image':
      return buildBrokenImageZip();
    // 动画 GIF + 动画 WebP + 静态 GIF
    case 'zzz_anim_test':
      return buildAnimZip();
    // 6 页动图卷：1.gif 静态 / 2.gif 慢动图（500ms/帧）/ 3-6.gif 静态
    case 'zzz_anim_multi':
      return buildAnimMultiZip();
    // 12 页动图卷：1.gif 静态 / 2.gif 慢动图 / 3-8.gif 静态 / 9.gif 慢动图 / 10-12.gif 静态
    case 'zzz_anim_restart':
      return buildAnimRestartZip();
    // 大尺寸慢解码单页动图（2000×2000 2 帧红/蓝，100ms/帧）
    case 'zzz_anim_big':
      return buildBigAnimZip();
    default:
      throw new Error(`生成卷 ${spec.title} 缺少字节构造器绑定`);
  }
}

export interface MaterializeResult {
  /** 已物化组根（供注册为库根） */
  readonly roots: readonly string[];
  /** 生成物路径（供回收） */
  readonly generatedFiles: readonly string[];
}

/**
 * 物化全部已物化共享组，返回组根与生成物清单。
 * 提交卷缺失时抛错（构建产物不完整比用例静默失败更早暴露）。
 */
export function materializeSharedGroups(): MaterializeResult {
  // 整体重置运行时组区：上次运行残留一律清掉；仓库只读素材目录不受影响
  rmSync(RUNTIME_GROUPS_DIR, { recursive: true, force: true });
  const generatedFiles: string[] = [];
  for (const spec of materializedVolumes()) {
    const target = volumeDiskPath(spec);
    if (spec.source === 'committed') {
      const source = sourceDiskPath(spec);
      if (!existsSync(source)) {
        throw new Error(`提交卷源缺失：${source}`);
      }
      mkdirSync(dirname(target), { recursive: true });
      cpSync(source, target, { recursive: true });
    } else {
      if (spec.kind === 'folder') {
        throw new Error(`folder 生成卷 ${spec.title} 尚无物化实现`);
      }
      mkdirSync(dirname(target), { recursive: true });
      writeFileSync(target, generatedBytes(spec));
      generatedFiles.push(target);
    }
    // folder 卷取目录 mtime，容器卷取文件 mtime——两者都是扫描期的卷 mtime 来源
    utimesSync(target, spec.mtime, spec.mtime);
  }
  return { roots: materializedGroupRoots(), generatedFiles };
}

/** 回收运行时物化组区（仓库只读素材目录不受影响）。 */
export function cleanupMaterializedGroups(): void {
  rmSync(RUNTIME_GROUPS_DIR, { recursive: true, force: true });
}
