/**
 * Copyright 2026 Arayuz
 * SPDX-License-Identifier: AGPL-3.0-only
 */

/**
 * 识别提交前的页图压缩。
 *
 * 能力：
 * - 同尺寸重编码：按原图宽高把页图重绘到画布并以 JPEG 重编码，只降编码体积
 *
 * 契约：
 * - 宽高严格等于原图（位图固有宽高原样，保持分辨率以对齐识别返回的区域坐标）
 * - 仅在重编码结果不大于原字节时采用，否则返回原字节
 * - 解码 / 重编码失败返回原字节，不阻断识别
 */

/** JPEG 重编码质量：有损重编码换体积下降，分辨率不变。 */
const JPEG_QUALITY = 0.8;

/**
 * 压缩页图字节供识别提交。
 *
 * 只做「同尺寸、降编码质量」的重编码：解码为位图后按位图固有宽高绘制到画布并以 JPEG
 * 重编码；不缩放、不裁剪，宽高与原图一致（保持分辨率以对齐区域坐标）。压缩无收益
 * （重编码结果不小于原字节）或任一步失败时原样返回入参字节，不阻断识别。
 */
export async function compressImageForRecognition(bytes: Uint8Array): Promise<Uint8Array> {
  try {
    const bitmap = await createImageBitmap(new Blob([bytes.slice()]));
    try {
      const canvas = document.createElement('canvas');
      canvas.width = bitmap.width;
      canvas.height = bitmap.height;
      const ctx = canvas.getContext('2d');
      if (!ctx) return bytes;
      ctx.drawImage(bitmap, 0, 0);
      const blob = await new Promise<Blob | null>((resolve) =>
        canvas.toBlob(resolve, 'image/jpeg', JPEG_QUALITY),
      );
      if (!blob) return bytes;
      const compressed = new Uint8Array(await blob.arrayBuffer());
      return compressed.byteLength < bytes.byteLength ? compressed : bytes;
    } finally {
      bitmap.close();
    }
  } catch {
    return bytes;
  }
}
