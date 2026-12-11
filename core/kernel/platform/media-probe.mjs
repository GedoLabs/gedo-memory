// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (c) 2026 GEDO PTE. LTD.
/**
 * 读文件头拿尺寸、页数、有没有内容凭证 —— 不解码、不改原件。
 *
 * 交付物办好时要保证带「尺寸或时长或页数」（§6.6），占位要宽高比（§6.4）。这些都写在文件头里，
 * 读几十个字节就够，用不着图片库。缩略图与 thumbhash 要真解码，留给出图的能力任务带着图片库一起加。
 *
 * 纪律：**原件一个字节都不动**（Q24）——这里只读。
 */

/** @returns {{ width: number, height: number, format: string } | null} */
export function probeImageSize(buf) {
  if (!Buffer.isBuffer(buf) || buf.length < 24) return null;
  // PNG：签名 8 字节，IHDR 紧随其后，宽高是大端 32 位
  if (buf[0] === 0x89 && buf.toString('latin1', 1, 4) === 'PNG') {
    return { width: buf.readUInt32BE(16), height: buf.readUInt32BE(20), format: 'png' };
  }
  // GIF：逻辑屏宽高，小端 16 位
  if (buf.toString('latin1', 0, 3) === 'GIF') {
    return { width: buf.readUInt16LE(6), height: buf.readUInt16LE(8), format: 'gif' };
  }
  // WebP：RIFF....WEBP + VP8 / VP8L / VP8X 三种
  if (buf.toString('latin1', 0, 4) === 'RIFF' && buf.toString('latin1', 8, 12) === 'WEBP') {
    const chunk = buf.toString('latin1', 12, 16);
    if (chunk === 'VP8X' && buf.length >= 30) {
      return { width: 1 + buf.readUIntLE(24, 3), height: 1 + buf.readUIntLE(27, 3), format: 'webp' };
    }
    if (chunk === 'VP8 ' && buf.length >= 30) {
      return { width: buf.readUInt16LE(26) & 0x3fff, height: buf.readUInt16LE(28) & 0x3fff, format: 'webp' };
    }
    if (chunk === 'VP8L' && buf.length >= 25) {
      const b = buf.readUInt32LE(21);
      return { width: (b & 0x3fff) + 1, height: ((b >> 14) & 0x3fff) + 1, format: 'webp' };
    }
    return null;
  }
  // JPEG：顺着段往下找 SOF（C0–CF，除去 C4 / C8 / CC）
  if (buf[0] === 0xff && buf[1] === 0xd8) {
    let i = 2;
    while (i + 9 < buf.length) {
      if (buf[i] !== 0xff) { i += 1; continue; }
      const marker = buf[i + 1];
      if (marker === 0xd8 || marker === 0x01 || (marker >= 0xd0 && marker <= 0xd7)) { i += 2; continue; }
      const len = buf.readUInt16BE(i + 2);
      if (marker >= 0xc0 && marker <= 0xcf && marker !== 0xc4 && marker !== 0xc8 && marker !== 0xcc) {
        return { width: buf.readUInt16BE(i + 7), height: buf.readUInt16BE(i + 5), format: 'jpeg' };
      }
      i += 2 + len;
    }
    return null;
  }
  return null;
}

/** PDF 页数（数 `/Type /Page`，不数 `/Pages`）。认不出返回 null。 */
export function probePdfPages(buf) {
  if (!Buffer.isBuffer(buf) || buf.toString('latin1', 0, 5) !== '%PDF-') return null;
  const text = buf.toString('latin1');
  const n = (text.match(/\/Type\s*\/Page(?!s)/g) || []).length;
  return n > 0 ? n : null;
}

/**
 * 原件里有没有内容凭证（C2PA 清单在 JUMBF 盒子里，标签是 `c2pa`）。只是「有没有」，不验真 ——
 * 交付物元数据记下这一条，展示怎么标交给界面与法务（Q24）。
 */
export function hasContentCredentials(buf) {
  if (!Buffer.isBuffer(buf) || buf.length < 16) return false;
  return buf.includes('c2pa', 0, 'latin1') && buf.includes('jumb', 0, 'latin1');
}

export default { probeImageSize, probePdfPages, hasContentCredentials };
