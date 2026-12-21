// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (c) 2026 GEDO PTE. LTD.
/**
 * 图片 → 纯文本（视觉 OCR）。T5 / AI_PLATFORM_MEMORY_INTEROP §11 第 11 项。
 *
 * 走 **cheap 槽位** 的视觉能力（Luna 自带视觉，这本就是当初选它作 cheap 的理由之
 * 一）。消息用 OpenAI 兼容的多模态 content 数组——`OpenAIEnhancedProvider.chat()`
 * 原样透传 messages，所以 provider 层一行都不用改。
 *
 * ── 计费口径 ────────────────────────────────────────────────────────────────
 * OCR 在**摄取侧**，按 §8.1 一律不向用户计费。但它是真的 LLM 调用，所以必须进 T1
 * 的摄取预算：提取的预算检查在**分块之后**，而 OCR 发生在分块之前——不显式记账的话
 * 「解析阶段」就成了绕过速率与兜底两道闸的后门。一张图 = 一次调用 = 1 个块。
 *
 * ── 只做图片，不做扫描件 PDF ────────────────────────────────────────────────
 * pdf-parse 只抽文字层、不能把页面栅格化，本仓也没有任何栅格化依赖。扫描件 PDF 因此
 * 仍报 `NO_TEXT_LAYER`（前端接三语文案给引导），要接的话得先引 pdfjs + canvas 这类
 * 原生件，那是单独一个决定。
 */

import { getLLMRouter } from '../llm/router.mjs';
import { checkExtractBudget, createExtractMeter, recordExtractUsage } from '../lib/ingest-budget.mjs';

/** 单张图字节上限。base64 膨胀 4/3，再给 prompt 与 provider 头部留余量。 */
export const OCR_MAX_BYTES = 6 * 1024 * 1024;
/** 一次 OCR 记 1 个「块」的摄取预算（与提取同口径：块数 = LLM 调用数）。 */
const OCR_BUDGET_CHUNKS = 1;
/** 识别结果上限——一张图撑不出更多，超了就是模型在跑飞。 */
const OCR_MAX_CHARS = 20_000;

export const OCR_MIME_BY_EXT = {
  png: 'image/png', jpg: 'image/jpeg', jpeg: 'image/jpeg',
  webp: 'image/webp', gif: 'image/gif',
};
const SUPPORTED_MIMES = new Set(Object.values(OCR_MIME_BY_EXT));

/** 模型在整图无字时约定回的哨兵值（比让它回空串可靠——空响应也可能是调用出错）。 */
const NO_TEXT_SENTINEL = 'NO_TEXT';

function err(message, code) {
  const e = new Error(message);
  e.code = code;
  return e;
}

const SYSTEM_PROMPT = [
  '你是一个 OCR 引擎。把图片里的文字**逐字**转成纯文本。',
  '规则：',
  '1. 照抄原文，保持原语言，**不要翻译、不要改写、不要总结**。',
  '2. 尽量保留段落与换行；表格用制表符或竖线对齐即可，不要转成 Markdown 表格。',
  '3. 只输出识别到的文字本身。**不要**描述图片内容、不要加说明、不要加代码围栏。',
  `4. 整张图确实没有任何文字时，只输出 ${NO_TEXT_SENTINEL}（不要解释原因）。`,
].join('\n');

/**
 * 一句话描述这张图。
 *
 * 为什么 OCR 之外还要这个：OCR 只抄字，**一张没有字的照片抄不出任何东西**——
 * 于是「我那张在冰岛拍的极光照」在档案检索里永远是零命中。描述给的是图片的
 * 语义索引：场景、主体、可辨认的地点/物件。两者合起来才是「找照片」的索引。
 *
 * 与 `ocrImage` 同一条 cheap 视觉车道、同一份摄取预算口径（§8.1：摄取侧不向
 * 用户计费，但必须记账——不然「解析阶段」就成了绕过速率与兜底两道闸的后门）。
 */
const CAPTION_PROMPT = [
  '用一句话描述这张图，供以后检索用。',
  '规则：',
  '1. 只说画面里**看得见**的：场景、主体、可辨认的地点或物件、画面上的关键文字。',
  '2. 不要猜情绪、不要编故事、不要评价好坏。',
  '3. 一句话，60 字以内，不要加引号或前缀。',
].join('\n');

/** 一次视觉调用的用量（导入成本，12-06）：行上带 token，计费那边按价目表估成本。 */
function meterOf(res) {
  const meter = createExtractMeter();
  meter.add(res);
  return meter;
}

/** 描述失败一律返回空串：它是加分项，绝不能让整份资料解析不了。 */
export async function describeImage(buffer, { mime, userId, tier, billing, sourceId = null } = {}) {
  const ct = String(mime || '').split(';')[0].trim().toLowerCase();
  if (!buffer?.length || buffer.length > OCR_MAX_BYTES || !SUPPORTED_MIMES.has(ct)) return '';
  try {
    // 与 OCR 同一份摄取预算：一张图 = 一次调用 = 1 个块（不记账 = 绕过闸门）
    if (userId) {
      const budget = checkExtractBudget(userId, OCR_BUDGET_CHUNKS, { tier });
      if (!budget.ok) return '';
    }
    const res = await getLLMRouter().runTask('chat.vision.describe', [
      { role: 'system', content: CAPTION_PROMPT },
      {
        role: 'user',
        content: [
          { type: 'text', text: '用一句话描述这张图。' },
          { type: 'image_url', image_url: { url: `data:${ct};base64,${buffer.toString('base64')}` } },
        ],
      },
    ], userId && billing ? { ledger: 'caller' } : undefined);   // 下面按资料自己记这一次（路由出口不重记）
    if (userId && billing) {
      recordExtractUsage(userId, OCR_BUDGET_CHUNKS, { billing, model: res?.provenance?.model || null, meter: meterOf(res), sourceId });
    }
    return stripFences(String(res?.content || '')).trim().slice(0, 200);
  } catch {
    return '';
  }
}

/**
 * @param {Buffer} buffer 图片原始字节
 * @param {{ mime?: string, userId?: string, tier?: string, billing?: object, sourceId?: string|null }} opts
 * @returns {Promise<string>} 识别出的纯文本
 * @throws code ∈ IMAGE_TOO_LARGE | UNSUPPORTED_IMAGE | OCR_RATE_LIMITED |
 *              OCR_MONTHLY_CAP | OCR_UNAVAILABLE | OCR_EMPTY
 */
export async function ocrImage(buffer, { mime, userId, tier, billing, sourceId = null } = {}) {
  if (!buffer?.length) throw err('空图片', 'EMPTY_INPUT');
  if (buffer.length > OCR_MAX_BYTES) {
    throw err(`图片过大（>${Math.round(OCR_MAX_BYTES / 1024 / 1024)}MB）`, 'IMAGE_TOO_LARGE');
  }
  const ct = String(mime || '').split(';')[0].trim().toLowerCase();
  if (!SUPPORTED_MIMES.has(ct)) throw err(`不支持的图片类型：${ct || '未知'}`, 'UNSUPPORTED_IMAGE');

  // 摄取预算（T1）。限速与兜底的处置差别很大，所以分成两个错误码交给上层：
  // rate_limited 该排队重试（限速 ≠ 限量），monthly_cap 才是真的停下。
  if (userId) {
    const budget = checkExtractBudget(userId, OCR_BUDGET_CHUNKS, { tier });
    if (!budget.ok) {
      const e = budget.reason === 'rate_limited'
        ? err('OCR 排队中（超出本小时速率窗口）', 'OCR_RATE_LIMITED')
        : err('OCR 已达本周期兜底上限', 'OCR_MONTHLY_CAP');
      if (budget.reason === 'rate_limited') e.retryAfterMs = budget.retryAfterMs;
      throw e;
    }
  }

  let res;
  try {
    res = await getLLMRouter().runTask('memory.import.ocr', [
      { role: 'system', content: SYSTEM_PROMPT },
      {
        role: 'user',
        content: [
          { type: 'text', text: '识别这张图片里的全部文字。' },
          { type: 'image_url', image_url: { url: `data:${ct};base64,${buffer.toString('base64')}` } },
        ],
      },
    ], userId && billing ? { ledger: 'caller' } : undefined);   // 下面按资料自己记这一次（路由出口不重记）
  } catch (e) {
    // 没配视觉车道 / 全路由失败：不是用户的错，也不该把整个来源判成解析失败之外的
    // 别的东西——统一成一个可 i18n 的码。
    throw err(`视觉识别不可用：${String(e?.message || e).slice(0, 160)}`, 'OCR_UNAVAILABLE');
  }

  // 用量照记：预算全靠这条 0 分事件，漏记等于闸门形同虚设（T1 同一教训）。
  if (userId && billing) {
    recordExtractUsage(userId, OCR_BUDGET_CHUNKS, { billing, model: res?.provenance?.model || null, meter: meterOf(res), sourceId });
  }

  const text = stripFences(String(res?.content || '')).trim();
  if (!text || text === NO_TEXT_SENTINEL) throw err('图片里没有可识别的文字', 'OCR_EMPTY');
  return text.slice(0, OCR_MAX_CHARS);
}

/** 模型偶发把结果裹进 ``` 围栏——去掉，但不动正文里的反引号。 */
function stripFences(s) {
  const m = /^```[a-z]*\n([\s\S]*?)\n?```$/i.exec(s.trim());
  return m ? m[1] : s;
}

export default { ocrImage, describeImage, OCR_MAX_BYTES, OCR_MIME_BY_EXT };
