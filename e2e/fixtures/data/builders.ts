/**
 * Copyright 2026 Arayuz
 * SPDX-License-Identifier: AGPL-3.0-only
 */

/**
 * e2e 测试素材字节构造器。
 *
 * 能力：
 * - stored（无压缩）zip 构造（多文件 / 空归档）
 * - GIF 构造：静态单帧与动画多帧，含 LZW 子块编码（单子块与多子块切分两种）
 * - 动画 WebP 构造：VP8X / ANIM / ANMF 容器 + VP8L 无损位流
 * - 纯色 PNG 构造：Node 内置 zlib 编码 IDAT
 * - 高熵（伪随机）PNG 构造：像素随机、体积接近原始像素量，供「重编码确有收益」场景使用
 * - area-fit 与动图（test / multi / restart / big）等成套素材卷构造
 * - 动图 / 损坏卷条目构造可带条目名前缀（私有根用，避免与共享同内容卷被指纹去重折叠）
 *
 * 契约：
 * - 全部函数为纯字节构造，不触碰文件系统；落盘与 mtime 固定由调用方负责
 * - GIF LZW 编码精确对齐后端 image crate 所用解码器（weezl）的宽度增长时序（LSB-first）；
 *   WebP 位流按 VP8L 规范（LSB-first）构造，各 Huffman 简单树的符号落在对应字母表范围内
 *   ——字节级行为不得改变
 * - `gifLzwSubBlock` 仅适用于小图（子块 length 字段仅 1 字节）；大图用
 *   `gifLzwSubBlockMulti`（数据按 ≤255 字节切分）
 */
import { deflateSync } from 'zlib';

export function crc32(buf: Buffer): number {
  let crc = 0xffffffff;
  for (let i = 0; i < buf.length; i++) {
    crc ^= buf[i];
    for (let j = 0; j < 8; j++) {
      crc = (crc >>> 1) ^ (0xedb88320 & -(crc & 1));
    }
  }
  return (crc ^ 0xffffffff) >>> 0;
}

/** 通用 stored（无压缩）zip 构造：多文件 */
export function buildStoredZip(files: Array<{ name: string; data: Buffer }>): Buffer {
  const nameBufs = files.map((f) => Buffer.from(f.name, 'utf8'));
  let cdSize = 0;
  let dataOffset = 0;
  for (let i = 0; i < files.length; i++) {
    cdSize += 46 + nameBufs[i]!.length;
    dataOffset += 30 + nameBufs[i]!.length + files[i]!.data.length;
  }
  const eocdSize = 22;
  const total = dataOffset + cdSize + eocdSize;
  const buf = Buffer.alloc(total);
  const dosDate = ((2000 - 1980) << 9) | (1 << 5) | 1; // 2000-01-01 的 DOS 日期
  const cdEntries: Array<{ name: Buffer; crc: number; offset: number; size: number }> = [];
  let off = 0;

  for (let i = 0; i < files.length; i++) {
    const name = nameBufs[i]!;
    const data = files[i]!.data;
    const crc = crc32(data);
    cdEntries.push({ name, crc, offset: off, size: data.length });
    // --- Local File Header (PK\x03\x04) ---
    buf.writeUInt32LE(0x04034b50, off); off += 4;
    buf.writeUInt16LE(20, off); off += 2; // version needed
    buf.writeUInt16LE(0, off); off += 2; // flags
    buf.writeUInt16LE(0, off); off += 2; // method: stored
    buf.writeUInt16LE(0, off); off += 2; // dos time
    buf.writeUInt16LE(dosDate, off); off += 2;
    buf.writeUInt32LE(crc, off); off += 4;
    buf.writeUInt32LE(data.length, off); off += 4;
    buf.writeUInt32LE(data.length, off); off += 4;
    buf.writeUInt16LE(name.length, off); off += 2;
    buf.writeUInt16LE(0, off); off += 2; // extra len
    name.copy(buf, off); off += name.length;
    data.copy(buf, off); off += data.length;
  }

  const cdStart = off;
  for (let i = 0; i < cdEntries.length; i++) {
    const { name, crc, offset, size } = cdEntries[i]!;
    buf.writeUInt32LE(0x02014b50, off); off += 4;
    buf.writeUInt16LE(20, off); off += 2; // version made by
    buf.writeUInt16LE(20, off); off += 2; // version needed
    buf.writeUInt16LE(0, off); off += 2; // flags
    buf.writeUInt16LE(0, off); off += 2; // method
    buf.writeUInt16LE(0, off); off += 2; // dos time
    buf.writeUInt16LE(dosDate, off); off += 2;
    buf.writeUInt32LE(crc, off); off += 4;
    buf.writeUInt32LE(size, off); off += 4;
    buf.writeUInt32LE(size, off); off += 4;
    buf.writeUInt16LE(name.length, off); off += 2;
    buf.writeUInt16LE(0, off); off += 2; // extra len
    buf.writeUInt16LE(0, off); off += 2; // comment len
    buf.writeUInt16LE(0, off); off += 2; // disk number
    buf.writeUInt16LE(0, off); off += 2; // internal attrs
    buf.writeUInt32LE(0, off); off += 4; // external attrs
    buf.writeUInt32LE(offset, off); off += 4; // local header offset
    name.copy(buf, off); off += name.length;
  }

  // --- EOCD (PK\x05\x06) ---
  buf.writeUInt32LE(0x06054b50, off); off += 4;
  buf.writeUInt16LE(0, off); off += 2; // disk
  buf.writeUInt16LE(0, off); off += 2; // cd disk
  buf.writeUInt16LE(files.length, off); off += 2; // entries on this disk
  buf.writeUInt16LE(files.length, off); off += 2; // total entries
  buf.writeUInt32LE(cdSize, off); off += 4;
  buf.writeUInt32LE(cdStart, off); off += 4;
  buf.writeUInt16LE(0, off); off += 2; // comment len

  return buf;
}

/** 空 zip：仅含 EOCD（22 字节），无任何条目——zip crate 可正常打开，页数为 0 */
export function buildEmptyZip(): Buffer {
  const buf = Buffer.alloc(22);
  buf.writeUInt32LE(0x06054b50, 0); // EOCD signature
  return buf;
}

/**
 * GIF LZW 编码（对齐 Rust image crate 依赖的 weezl 解码器，LSB-first），输出子块。
 *
 * weezl 的宽度增长时序（与常见编码器不同，必须精确对齐）：
 * - clear code 后的第一个像素码不派生字典；
 * - 其余每个像素码读入后派生一次，派生时用【旧 next_code】做 bump 检查
 *   （next_code >= (1 << width) - 1 → width+1），再 next_code+1。
 * 因此编码端：emit 当前像素码后立即执行同样的派生/bump/next++ 序列。
 */
export function gifLzwSubBlock(pixelIndices: number[], minCode = 2): Buffer {
  const clear = 1 << minCode;
  const eoi = clear + 1;
  let nextCode = eoi + 1;
  let width = minCode + 1;
  const bits: number[] = [];
  const emit = (code: number) => {
    for (let i = 0; i < width; i++) bits.push((code >> i) & 1);
  };
  emit(clear);
  for (let i = 0; i < pixelIndices.length; i++) {
    emit(pixelIndices[i] as number);
    if (i > 0) {
      // 派生：bump 检查用旧 next_code（derive 发生在 code 处理中）
      if (nextCode >= (1 << width) - 1 && width < 12) width += 1;
      nextCode += 1;
    }
  }
  emit(eoi);
  const bytes: number[] = [];
  for (let i = 0; i < bits.length; i += 8) {
    let byte = 0;
    for (let j = 0; j < 8; j++) {
      if (i + j < bits.length) byte |= (bits[i + j] as number) << j;
    }
    bytes.push(byte);
  }
  return Buffer.from([bytes.length, ...bytes, 0]);
}

/**
 * 构造 GIF：GIF89a + 逻辑屏幕描述符 + 全局色表（红/蓝 2 色）+ 每帧
 * （图形控制扩展 GCE + 图像描述符 + LZW 数据）+ 尾块。
 * frames 为每帧像素索引数组（宽*高），delayCs 为帧时长（1/100 秒）。
 */
export function buildGif(frames: number[][], width = 2, height = 2, delayCs = 10): Buffer {
  const parts: Buffer[] = [];
  parts.push(Buffer.from('GIF89a', 'ascii'));
  const lsd = Buffer.alloc(7);
  lsd.writeUInt16LE(width, 0);
  lsd.writeUInt16LE(height, 2);
  lsd[4] = 0xf0; // GCT 存在 + 颜色分辨率 7 + 色表 2 色（2^(0+1)）
  lsd[5] = 0;
  lsd[6] = 0;
  parts.push(lsd);
  parts.push(Buffer.from([255, 0, 0, 0, 0, 255])); // 色表：红、蓝

  for (let i = 0; i < frames.length; i++) {
    // 图形控制扩展：0x21 0xF9 0x04 packed delay_lo delay_hi transparent 0x00
    const gce = Buffer.from([0x21, 0xf9, 0x04, 0x00, delayCs & 0xff, (delayCs >> 8) & 0xff, 0x00, 0x00]);
    parts.push(gce);
    // 图像描述符：0x2C + left/top/width/height(LE16) + packed(0)
    const desc = Buffer.alloc(10);
    desc[0] = 0x2c;
    desc.writeUInt16LE(0, 1);
    desc.writeUInt16LE(0, 3);
    desc.writeUInt16LE(width, 5);
    desc.writeUInt16LE(height, 7);
    desc[9] = 0;
    parts.push(desc);
    parts.push(Buffer.from([2])); // LZW 最小码长
    parts.push(gifLzwSubBlock(frames[i]!));
  }
  parts.push(Buffer.from([0x3b])); // 尾块
  return Buffer.concat(parts);
}

/**
 * VP8L 无损位流（1x1 像素，LSB-first）。
 *
 * 前 4 棵双符号简单树取 {0, 255}（green / red / blue / alpha 字母表均含 255），
 * 距离树取 {0, 1}——距离字母表只有 40 个符号，越界符号会被严格解码器判为位流损坏；
 * 1×1 图像无回溯引用，像素数据不读取距离树。
 */
export function vp8lFrame1x1(px: [number, number, number, number]): Buffer {
  const [r, g, b, a] = px;
  const redD = (r - g) & 0xff;
  const blueD = (b - g) & 0xff;
  const bits: number[] = [];
  const pushBits = (v: number, n: number) => {
    for (let i = 0; i < n; i++) bits.push((v >> i) & 1);
  };
  pushBits(0x2f, 8); // signature
  pushBits(0, 14); // width - 1
  pushBits(0, 14); // height - 1
  bits.push(1); // alpha_is_used
  pushBits(0, 3); // version
  bits.push(0); // transform present
  bits.push(0); // color cache
  bits.push(0); // meta prefix（在树之前读取，libwebp 实现顺序）
  for (let i = 0; i < 5; i++) {
    bits.push(1, 1, 1); // simple code, num_symbols=2, is_first_8bits=1
    pushBits(0, 8); // sym0 = 0
    pushBits(i === 4 ? 1 : 255, 8); // sym1：距离树取字母表内 1，其余取 255
  }
  // 图像数据：green / red' / blue' / alpha 各 1 bit（0=符号0，1=符号255）
  const toBit = (v: number) => (v === 0 ? 0 : 1);
  bits.push(toBit(g), toBit(redD), toBit(blueD), toBit(a));
  const bytes: number[] = [];
  for (let i = 0; i < bits.length; i += 8) {
    let byte = 0;
    for (let j = 0; j < 8; j++) {
      if (i + j < bits.length) byte |= (bits[i + j] as number) << j;
    }
    bytes.push(byte);
  }
  // 尾部 padding（解码器位预读窗口需要足够余量）
  return Buffer.from([...bytes, ...new Array(16).fill(0)]);
}

/**
 * 构造动画 WebP：RIFF/WEBP + VP8X(ANIM 标志) + ANIM + 每帧
 * ANMF（16 字节帧头 + VP8L chunk，chunk 内嵌 VP8L 位流）。
 */
export function buildAnimWebp(
  frames: Array<[number, number, number, number]>,
  durationMs = 100,
): Buffer {
  const canvasW = 1;
  const canvasH = 1;
  const chunks: Buffer[] = [];
  // VP8X：flags=0x02（ANIM 位）+ canvas 宽高（减 1，3 字节 LE）
  const vp8x = Buffer.alloc(10);
  vp8x[0] = 0x02;
  vp8x.writeUIntLE(canvasW - 1, 4, 3);
  vp8x.writeUIntLE(canvasH - 1, 7, 3);
  chunks.push(chunkBuf('VP8X', vp8x));
  // ANIM：背景色（4） + 循环次数（2），loop=0 无限
  const anim = Buffer.alloc(6);
  anim.writeUInt32LE(0, 0);
  anim.writeUInt16LE(0, 4);
  chunks.push(chunkBuf('ANIM', anim));
  // ANMF 帧
  for (const px of frames) {
    const frameData = vp8lFrame1x1(px);
    const frameHeader = Buffer.alloc(16);
    frameHeader.writeUIntLE(0, 0, 3); // x
    frameHeader.writeUIntLE(0, 3, 3); // y
    frameHeader.writeUIntLE(canvasW - 1, 6, 3); // width - 1
    frameHeader.writeUIntLE(canvasH - 1, 9, 3); // height - 1
    frameHeader.writeUIntLE(durationMs, 12, 3); // duration(ms)
    frameHeader[15] = 0; // flags：直接覆盖
    // 帧数据 = VP8L chunk（ChunkHeader + size + 位流）
    const vp8l = chunkBuf('VP8L', frameData);
    chunks.push(chunkBuf('ANMF', Buffer.concat([frameHeader, vp8l])));
  }
  const payload = Buffer.concat(chunks);
  const riff = Buffer.alloc(12);
  riff.write('RIFF', 0, 'ascii');
  riff.writeUInt32LE(4 + payload.length, 4);
  riff.write('WEBP', 8, 'ascii');
  return Buffer.concat([riff, payload]);
}

export function chunkBuf(fourcc: string, data: Buffer): Buffer {
  const head = Buffer.alloc(8);
  head.write(fourcc, 0, 'ascii');
  head.writeUInt32LE(data.length, 4);
  // RIFF chunk 长度必须为偶数，奇数补 1 字节（不计入 size）
  const pad = data.length % 2 ? Buffer.from([0]) : Buffer.alloc(0);
  return Buffer.concat([head, data, pad]);
}

/**
 * 动图测试素材条目：动画 GIF（2 帧红/蓝）、动画 WebP（2 帧红/蓝）、静态 GIF（1 帧红）。
 *
 * `prefix` 非空时条目名带 `<prefix>__` 前缀——私有根构造用，使内容指纹与共享动图卷互异、
 * 不被去重折叠；前缀为公共前缀，natord 页序仍为 anim.gif < anim.webp < static.gif。
 */
export function buildAnimZipEntries(prefix = ''): Array<{ name: string; data: Buffer }> {
  const p = prefix ? `${prefix}__` : '';
  const animGif = buildGif([[0, 0, 0, 0], [1, 1, 1, 1]]); // 帧1 全红，帧2 全蓝
  const staticGif = buildGif([[0, 0, 0, 0]]); // 单帧 = 静态 GIF
  const animWebp = buildAnimWebp([
    [255, 0, 0, 255], // 帧1 红
    [0, 0, 255, 255], // 帧2 蓝
  ]);
  // 文件名 natord 排序：anim.gif < anim.webp < static.gif（前缀不影响三者相对序）
  return [
    { name: `${p}anim.gif`, data: animGif },
    { name: `${p}anim.webp`, data: animWebp },
    { name: `${p}static.gif`, data: staticGif },
  ];
}

/** 动图测试素材：动画 GIF（2 帧红/蓝）、动画 WebP（2 帧红/蓝）、静态 GIF（1 帧红） */
export function buildAnimZip(): Buffer {
  return buildStoredZip(buildAnimZipEntries());
}

/**
 * 可打开但解码失败的卷：合法 zip（stored）内含文本伪 jpg。
 *
 * `prefix` 非空时条目名带 `<prefix>__` 前缀——私有根构造用，使内容指纹与共享损坏卷互异、
 * 不被去重折叠；`prefix` 为空时条目名为 `1.jpg`，字节与共享损坏卷逐字一致。
 */
export function buildBrokenImageZip(prefix = ''): Buffer {
  const name = Buffer.from(prefix ? `${prefix}__1.jpg` : '1.jpg', 'utf8');
  const data = Buffer.from('not a real image', 'utf8');
  const crc = crc32(data);
  const dosDate = ((2000 - 1980) << 9) | (1 << 5) | 1; // 2000-01-01 的 DOS 日期

  // Local File Header：30B 固定 + name；Data 紧跟其后
  const localHeaderSize = 30 + name.length;
  // Central Directory Header：46B 固定 + name，位于 local header + data 之后
  const cdSize = 46 + name.length;
  const cdOffset = localHeaderSize + data.length;

  const buf = Buffer.alloc(cdOffset + cdSize + 22);

  let off = 0;
  // --- Local File Header (PK\x03\x04) ---
  buf.writeUInt32LE(0x04034b50, off); off += 4;
  buf.writeUInt16LE(20, off); off += 2; // version needed
  buf.writeUInt16LE(0, off); off += 2; // flags
  buf.writeUInt16LE(0, off); off += 2; // method: stored（无压缩）
  buf.writeUInt16LE(0, off); off += 2; // dos time
  buf.writeUInt16LE(dosDate, off); off += 2;
  buf.writeUInt32LE(crc, off); off += 4;
  buf.writeUInt32LE(data.length, off); off += 4; // compressed size
  buf.writeUInt32LE(data.length, off); off += 4; // uncompressed size
  buf.writeUInt16LE(name.length, off); off += 2;
  buf.writeUInt16LE(0, off); off += 2; // extra len
  name.copy(buf, off); off += name.length;
  // --- Data ---
  data.copy(buf, off); off += data.length;
  // --- Central Directory Header (PK\x01\x02) ---
  buf.writeUInt32LE(0x02014b50, off); off += 4;
  buf.writeUInt16LE(20, off); off += 2; // version made by
  buf.writeUInt16LE(20, off); off += 2; // version needed
  buf.writeUInt16LE(0, off); off += 2; // flags
  buf.writeUInt16LE(0, off); off += 2; // method
  buf.writeUInt16LE(0, off); off += 2; // dos time
  buf.writeUInt16LE(dosDate, off); off += 2;
  buf.writeUInt32LE(crc, off); off += 4;
  buf.writeUInt32LE(data.length, off); off += 4; // compressed size
  buf.writeUInt32LE(data.length, off); off += 4; // uncompressed size
  buf.writeUInt16LE(name.length, off); off += 2;
  buf.writeUInt16LE(0, off); off += 2; // extra len
  buf.writeUInt16LE(0, off); off += 2; // comment len
  buf.writeUInt16LE(0, off); off += 2; // disk number
  buf.writeUInt16LE(0, off); off += 2; // internal attrs
  buf.writeUInt32LE(0, off); off += 4; // external attrs
  buf.writeUInt32LE(0, off); off += 4; // local header offset（文件开头）
  name.copy(buf, off); off += name.length;
  // --- EOCD (PK\x05\x06) ---
  buf.writeUInt32LE(0x06054b50, off); off += 4;
  buf.writeUInt16LE(0, off); off += 2; // disk
  buf.writeUInt16LE(0, off); off += 2; // cd disk
  buf.writeUInt16LE(1, off); off += 2; // entries on this disk
  buf.writeUInt16LE(1, off); off += 2; // total entries
  buf.writeUInt32LE(cdSize, off); off += 4;
  buf.writeUInt32LE(cdOffset, off); off += 4;
  buf.writeUInt16LE(0, off); off += 2; // comment len

  return buf;
}

/** 大尺寸 GIF 的 LZW 子块编码：数据按 ≤255 字节切分为多个子块、末尾 0 终结——
 *  gifLzwSubBlock 的单子块只适用于小图（>255 字节会截断溢出） */
export function gifLzwSubBlockMulti(pixelIndices: number[], minCode = 2): Buffer {
  const clear = 1 << minCode;
  const eoi = clear + 1;
  let nextCode = eoi + 1;
  let width = minCode + 1;
  const bits: number[] = [];
  const emit = (code: number) => {
    for (let i = 0; i < width; i++) bits.push((code >> i) & 1);
  };
  emit(clear);
  for (let i = 0; i < pixelIndices.length; i++) {
    emit(pixelIndices[i]!);
    if (i > 0) {
      if (nextCode >= (1 << width) - 1 && width < 12) width += 1;
      nextCode += 1;
    }
  }
  emit(eoi);
  const bytes: number[] = [];
  for (let i = 0; i < bits.length; i += 8) {
    let byte = 0;
    for (let j = 0; j < 8; j++) {
      if (i + j < bits.length) byte |= (bits[i + j]!) << j;
    }
    bytes.push(byte);
  }
  const out: number[] = [];
  for (let i = 0; i < bytes.length; i += 255) {
    const chunk = bytes.slice(i, i + 255);
    out.push(chunk.length, ...chunk);
  }
  out.push(0);
  return Buffer.from(out);
}

/** 大尺寸动画 GIF（LZW 多子块编码）：帧 = 全同色索引（红/蓝纯色帧） */
export function buildBigGif(frames: number[][], width: number, height: number, delayCs = 10): Buffer {
  const parts: Buffer[] = [];
  parts.push(Buffer.from('GIF89a', 'ascii'));
  const lsd = Buffer.alloc(7);
  lsd.writeUInt16LE(width, 0);
  lsd.writeUInt16LE(height, 2);
  lsd[4] = 0xf0; // 全局色表：2 色
  lsd[5] = 0;
  lsd[6] = 0;
  parts.push(lsd);
  parts.push(Buffer.from([255, 0, 0, 0, 0, 255])); // 红 / 蓝
  for (let i = 0; i < frames.length; i++) {
    const gce = Buffer.from([0x21, 0xf9, 0x04, 0x00, delayCs & 0xff, (delayCs >> 8) & 0xff, 0x00, 0x00]);
    parts.push(gce);
    const desc = Buffer.alloc(10);
    desc[0] = 0x2c;
    desc.writeUInt16LE(0, 1);
    desc.writeUInt16LE(0, 3);
    desc.writeUInt16LE(width, 5);
    desc.writeUInt16LE(height, 7);
    desc[9] = 0;
    parts.push(desc);
    parts.push(Buffer.from([2]));
    parts.push(gifLzwSubBlockMulti(frames[i]!));
  }
  parts.push(Buffer.from([0x3b]));
  return Buffer.concat(parts);
}

/** 6 页卷：1.gif 静态 / 2.gif 慢动图（2 帧 delayCs=50 → 500ms/帧 → 一轮 1000ms）/ 3-6.gif 静态 */
export function buildAnimMultiZip(): Buffer {
  const staticFrame = [[0, 0, 0, 0]];
  const animFrames = [[0, 0, 0, 0], [1, 1, 1, 1]];
  const entries: Array<{ name: string; data: Buffer }> = [
    { name: '1.gif', data: buildGif(staticFrame) },
    { name: '2.gif', data: buildGif(animFrames, 2, 2, 50) },
  ];
  for (let i = 3; i <= 6; i++) entries.push({ name: `${i}.gif`, data: buildGif(staticFrame) });
  return buildStoredZip(entries);
}

/** 12 页卷：1.gif 静态 / 2.gif 慢动图（用例①目标中心页）/ 3-8.gif 静态 / 9.gif 慢动图（用例②目标中心页）/ 10-12.gif 静态 */
export function buildAnimRestartZip(): Buffer {
  const staticFrame = [[0, 0, 0, 0]];
  const animFrames = [[0, 0, 0, 0], [1, 1, 1, 1]];
  const entries: Array<{ name: string; data: Buffer }> = [
    { name: '1.gif', data: buildGif(staticFrame) },
    { name: '2.gif', data: buildGif(animFrames, 2, 2, 50) },
  ];
  for (let i = 3; i <= 8; i++) entries.push({ name: `${i}.gif`, data: buildGif(staticFrame) });
  entries.push({ name: '9.gif', data: buildGif(animFrames, 2, 2, 50) });
  for (let i = 10; i <= 12; i++) entries.push({ name: `${i}.gif`, data: buildGif(staticFrame) });
  return buildStoredZip(entries);
}

/** 大尺寸慢解码单页动图卷（2000×2000 2 帧红/蓝，100ms/帧，LZW 多子块编码） */
export function buildBigAnimZip(): Buffer {
  const size = 2000;
  const pixelCount = size * size;
  const gif = buildBigGif([new Array(pixelCount).fill(0), new Array(pixelCount).fill(1)], size, size, 10);
  return buildStoredZip([{ name: 'anim.gif', data: gif }]);
}

/** PNG chunk：长度（4BE） + 类型（4） + 数据 + CRC32（类型+数据） */
export function pngChunk(type: string, data: Buffer): Buffer {
  const len = Buffer.alloc(4);
  len.writeUInt32BE(data.length, 0);
  const typeBuf = Buffer.from(type, 'ascii');
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(Buffer.concat([typeBuf, data])), 0);
  return Buffer.concat([len, typeBuf, data, crc]);
}

/** 纯色 RGB PNG（8bit，filter none，Node zlib deflate 编码 IDAT） */
export function buildPng(width: number, height: number, rgb: [number, number, number]): Buffer {
  const sig = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 2; // color type: truecolor RGB
  const raw = Buffer.alloc(height * (1 + width * 3));
  for (let y = 0; y < height; y++) {
    const rowStart = y * (1 + width * 3);
    raw[rowStart] = 0; // filter: none
    for (let x = 0; x < width; x++) {
      const off = rowStart + 1 + x * 3;
      raw[off] = rgb[0];
      raw[off + 1] = rgb[1];
      raw[off + 2] = rgb[2];
    }
  }
  const idat = deflateSync(raw);
  return Buffer.concat([sig, pngChunk('IHDR', ihdr), pngChunk('IDAT', idat), pngChunk('IEND', Buffer.alloc(0))]);
}

/**
 * 高熵（伪随机）RGB PNG（8bit，filter none，Node zlib deflate 编码 IDAT）。
 *
 * 像素逐字节伪随机，deflate 无法压缩，体积接近原始像素量；供「重编码（JPEG）确有收益」的
 * 用例使用。`seed` 相同则字节相同，可复现。
 */
export function buildNoisePng(width: number, height: number, seed = 1): Buffer {
  const sig = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 2; // color type: truecolor RGB
  const raw = Buffer.alloc(height * (1 + width * 3));
  // xorshift32：低位同样具备良好分布，逐字节输出不可被 deflate 压缩（LCG 低位周期短会退化）
  let state = (seed >>> 0) || 1;
  const nextByte = () => {
    state ^= state << 13; state >>>= 0;
    state ^= state >>> 17;
    state ^= state << 5; state >>>= 0;
    return state & 0xff;
  };
  for (let y = 0; y < height; y++) {
    const rowStart = y * (1 + width * 3);
    raw[rowStart] = 0; // filter: none
    for (let i = 0; i < width * 3; i++) {
      raw[rowStart + 1 + i] = nextByte();
    }
  }
  const idat = deflateSync(raw);
  return Buffer.concat([sig, pngChunk('IHDR', ihdr), pngChunk('IDAT', idat), pngChunk('IEND', Buffer.alloc(0))]);
}

/**
 * area-fit 测试卷（6 页，页序 natord）：
 * - 1.png / 2.png：600×200（宽高比 3）——rowHeight=240 时首行两张宽 720+720=1440 > 容器宽，
 *   后端面积放大并入首行（超宽行：rowHeight×6=1440 > 容器宽 ≈ 1230）
 * - 3..6.png：50×200（宽高比 0.25）——第二行 sumAspect=1，rowHeight×1=240 ≤ 容器宽（非超宽行）
 */
export function buildAreaFitZip(): Buffer {
  return buildStoredZip([
    { name: '1.png', data: buildPng(600, 200, [220, 60, 60]) },
    { name: '2.png', data: buildPng(600, 200, [60, 60, 220]) },
    { name: '3.png', data: buildPng(50, 200, [60, 180, 60]) },
    { name: '4.png', data: buildPng(50, 200, [220, 200, 60]) },
    { name: '5.png', data: buildPng(50, 200, [60, 200, 200]) },
    { name: '6.png', data: buildPng(50, 200, [200, 60, 200]) },
  ]);
}
