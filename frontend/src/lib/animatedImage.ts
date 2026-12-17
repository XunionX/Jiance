/**
 * Copyright 2026 Arayuz
 * SPDX-License-Identifier: AGPL-3.0-only
 */

/**
 * 字节级图片格式与动画检测（轻量解析，先于 ImageDecoder 初始化）。
 *
 * - GIF：解析 GIF87a/GIF89a 结构，遍历图像描述符计数，>1 即动画；
 *   解析失败一律按静态处理（保守策略：宁可当静态图走 <img> 路径）。
 * - WebP：RIFF/WEBP 头 → 定位 VP8X chunk，读 flags 的 ANIM 位（bit 1）。
 *
 * 该检测不依赖浏览器 ImageDecoder，保证极轻量（几十字节的开销）。
 */

type ImageFormat = 'gif' | 'webp' | 'png' | 'jpeg' | 'unknown';

const GIF_HEADER = [0x47, 0x49, 0x46]; // 'GIF'

/** 检测图片格式（按魔数，不做完整解析） */
export function detectImageFormat(bytes: Uint8Array): ImageFormat {
  if (bytes.length >= 6 && bytes[0] === GIF_HEADER[0] && bytes[1] === GIF_HEADER[1] && bytes[2] === GIF_HEADER[2]) {
    return 'gif';
  }
  if (
    bytes.length >= 12 &&
    bytes[0] === 0x52 && bytes[1] === 0x49 && bytes[2] === 0x46 && bytes[3] === 0x46 && // 'RIFF'
    bytes[8] === 0x57 && bytes[9] === 0x45 && bytes[10] === 0x42 && bytes[11] === 0x50 // 'WEBP'
  ) {
    return 'webp';
  }
  if (bytes.length >= 8 && bytes[0] === 0x89 && bytes[1] === 0x50 && bytes[2] === 0x4e && bytes[3] === 0x47) {
    return 'png';
  }
  if (
    bytes.length >= 3 &&
    bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff
  ) {
    return 'jpeg';
  }
  return 'unknown';
}

/** 字节级动画检测：GIF 多图像描述符 / WebP VP8X ANIM 位 */
export function isAnimatedImage(bytes: Uint8Array): boolean {
  const format = detectImageFormat(bytes);
  if (format === 'gif') return isAnimatedGif(bytes);
  if (format === 'webp') return isAnimatedWebp(bytes);
  return false;
}

/**
 * GIF 动画检测：遍历块结构统计图像描述符（0x2C）数量。
 * 结构参考 GIF89a 规范：
 * - 头部 6 字节（GIF87a/GIF89a）
 * - 逻辑屏幕描述符 7 字节（offset 6..13）
 * - 可选全局色表：2^(packed & 0x07 + 1) × 3 字节
 * - 数据流：图像描述符 / 扩展块 / 尾块（0x3B）
 */
function isAnimatedGif(bytes: Uint8Array): boolean {
  if (bytes.length < 13) return false;
  const v0 = bytes[3];
  const v1 = bytes[4];
  const v2 = bytes[5];
  if (!((v0 === 0x38 && v1 === 0x37 && v2 === 0x61) || (v0 === 0x38 && v1 === 0x39 && v2 === 0x61))) {
    return false; // 非 GIF87a/GIF89a
  }

  const packed = bytes[10]!;
  const gctFlag = (packed & 0x80) !== 0;
  const gctSize = gctFlag ? 2 << (packed & 0x07) : 0;
  let offset = 13 + gctSize * 3;
  if (offset > bytes.length) return false;

  let imageDescriptors = 0;

  while (offset < bytes.length) {
    const block = bytes[offset]!;
    if (block === 0x2c) {
      // 图像描述符：10 字节（left/top/width/height/packed）
      imageDescriptors++;
      if (imageDescriptors > 1) return true;
      if (offset + 10 > bytes.length) return false;
      const lctPacked = bytes[offset + 9]!;
      const lctSize = (lctPacked & 0x80) !== 0 ? 2 << (lctPacked & 0x07) : 0;
      offset += 10 + lctSize * 3;
      if (offset >= bytes.length) return false;
      // LZW 最小码长 1 字节 + 图像数据子块序列
      offset += 1;
      while (offset < bytes.length) {
        const sz = bytes[offset]!;
        offset += 1;
        if (sz === 0) break; // 子块终结
        offset += sz;
      }
    } else if (block === 0x21) {
      // 扩展块：标签 + 数据
      if (offset + 2 > bytes.length) return false;
      const label = bytes[offset + 1]!;
      offset += 2;
      if (label === 0xf9) {
        // 图形控制扩展：块大小(1) + 数据(块大小) + 终结(1)，offset 已指向块大小字节
        if (offset >= bytes.length) return false;
        offset += 1 + bytes[offset]! + 1;
      } else if (label === 0x01 || label === 0xfe || label === 0xff) {
        // 纯文本/注释/应用扩展：子块序列
        while (offset < bytes.length) {
          const sz = bytes[offset]!;
          offset += 1;
          if (sz === 0) break;
          offset += sz;
        }
      } else {
        return false; // 未知扩展，解析失败按静态处理
      }
    } else if (block === 0x3b) {
      break; // 尾块
    } else {
      return false; // 无法识别的块，解析失败按静态处理
    }
  }

  return imageDescriptors > 1;
}

/**
 * WebP 动画检测：遍历 chunk 找到 VP8X，读 flags 的 ANIM 位（bit 1，值 0x02）。
 * - RIFF 头：'RIFF'(4) + size(4) + 'WEBP'(4)
 * - chunk：fourcc(4) + size(4, LE) + data[size]（奇数 size 补 1 字节 padding）
 */
function isAnimatedWebp(bytes: Uint8Array): boolean {
  if (bytes.length < 20) return false;
  if (bytes[0] !== 0x52 || bytes[1] !== 0x49 || bytes[2] !== 0x46 || bytes[3] !== 0x46) return false;
  if (bytes[8] !== 0x57 || bytes[9] !== 0x45 || bytes[10] !== 0x42 || bytes[11] !== 0x50) return false;

  let offset = 12;
  while (offset + 8 <= bytes.length) {
    const c0 = bytes[offset]!;
    const c1 = bytes[offset + 1]!;
    const c2 = bytes[offset + 2]!;
    const c3 = bytes[offset + 3]!;
    const size =
      bytes[offset + 4]! |
      (bytes[offset + 5]! << 8) |
      (bytes[offset + 6]! << 16) |
      (bytes[offset + 7]! << 24);
    const isVp8x = c0 === 0x56 && c1 === 0x50 && c2 === 0x38 && c3 === 0x58; // 'VP8X'
    const isAnmf = c0 === 0x41 && c1 === 0x4e && c2 === 0x4d && c3 === 0x46; // 'ANMF'
    if (isVp8x) {
      if (offset + 8 >= bytes.length) return false;
      // VP8X data 首字节为 flags，ANIM 位 = bit 1（0x02）
      return (bytes[offset + 8]! & 0x02) !== 0;
    }
    if (isAnmf) return true; // 防御：未见 VP8X 但存在 ANMF 帧，视为动画
    offset += 8 + size + (size % 2);
  }
  return false;
}
