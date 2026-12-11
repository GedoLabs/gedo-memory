// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (c) 2026 GEDO PTE. LTD.
/**
 * 图片 → 纯文本（视觉 OCR，T5）。
 *
 * 本文件**自己不调 LLM**：`ocr` 由调用方注入。`source-parsers/` 的既有性质是纯 JS、
 * 零 LLM、可脱离模型单测（PDF/DOCX/HTML 全是这样），OCR 不该成为破例的那一个——
 * 真正的模型调用在 services/ocr.service.mjs，注入点在 parseSourceInput。
 */

const MAGIC = [
  { mime: 'image/png', test: (b) => b.length > 8 && b[0] === 0x89 && b[1] === 0x50 && b[2] === 0x4e && b[3] === 0x47 },
  { mime: 'image/jpeg', test: (b) => b.length > 3 && b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff },
  { mime: 'image/gif', test: (b) => b.length > 6 && b.subarray(0, 4).toString('latin1') === 'GIF8' },
  // WEBP 的标识在第 8 字节起（RIFF 容器），所以不能只看前 4 字节
  { mime: 'image/webp', test: (b) => b.length > 12 && b.subarray(0, 4).toString('latin1') === 'RIFF' && b.subarray(8, 12).toString('latin1') === 'WEBP' },
];

const EXT_MIME = {
  png: 'image/png', jpg: 'image/jpeg', jpeg: 'image/jpeg',
  webp: 'image/webp', gif: 'image/gif',
};

/**
 * 是图片吗？按魔数优先（扩展名与 mime 都可能被随便填），扩展名/mime 兜底。
 * @returns {string|null} 判定出的 mime，不是图片则 null
 */
export function detectImageMime(buffer, { ext = '', mime = '' } = {}) {
  if (!buffer?.length) return null;
  for (const m of MAGIC) if (m.test(buffer)) return m.mime;
  const byExt = EXT_MIME[String(ext || '').toLowerCase()];
  if (byExt) return byExt;
  const ct = String(mime || '').split(';')[0].trim().toLowerCase();
  return Object.values(EXT_MIME).includes(ct) ? ct : null;
}

/**
 * @param {Buffer} buffer
 * @param {{ mime: string, ocr?: (buffer: Buffer, opts: { mime: string }) => Promise<string> }} opts
 * @returns {Promise<string>} 识别出的正文
 */
export async function parseImage(buffer, { mime, ocr } = {}) {
  if (typeof ocr !== 'function') {
    // 没注入 OCR 就老实说不支持，别把二进制当 UTF-8 塞进文档漏斗——那会喂给提取
    // 一堆乱码（这正是本批之前图片上传的实际下场）。
    const e = new Error('未启用图片文字识别');
    e.code = 'OCR_UNAVAILABLE';
    throw e;
  }
  const text = String(await ocr(buffer, { mime }) || '').trim();
  if (!text) {
    const e = new Error('图片里没有可识别的文字');
    e.code = 'OCR_EMPTY';
    throw e;
  }
  return text;
}

export default { parseImage, detectImageMime };
