// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (c) 2026 GEDO PTE. LTD.
/**
 * 「该进保险箱的那类东西」在一段文字里的位置（DATA_SOVEREIGNTY_ENCRYPTION_2026-10 §15.6，Q16）。
 *
 * 两处用：
 *   · 记忆的两个入口（memory/capture.mjs、memory/raw-layer.mjs）把命中的段落换成占位——**不进情节、画像、原文层**。
 *     对话原文不动（那是用户自己发的话，留在会话里）。
 *   · 客户端发送前问一句：`POST /v1/safe/detect` 回命中的位置与类别，客户端问「存进保险箱再发？」——值从此不进对话、
 *     不发给模型。
 *
 * 和 `memory/secret-scrub.mjs` 的分工：那边只清凭据形状的串（sk- / JWT / PEM），且明说「不清个人信息」——它有一份
 * web 端逐条对拍的副本，不往里加。这里是保险箱那几类**个人**敏感值，判据与 `memory/source-privacy.mjs` 同一条纪律：
 * **宁可判低不判高**——误判会让一段正常的记忆被吃掉、用户无从察觉。所以每一类都要「形状 + 校验位」或「形状 + 语境」：
 *
 *   cn_id         18 位身份证，GB 11643 校验位
 *   sg_nric       新加坡 NRIC / FIN，校验字母
 *   passport      护照号形状 + 同一句里有护照语境
 *   bank_card     13–19 位 + Luhn + 同一句里有卡号语境
 *   iban          IBAN，mod-97
 *   bank_account  同一句里有「银行账号 / account number」语境的 8–20 位数字
 *   password      「密码是 / password:」后面的那个值：ASCII、至少 6 位、带数字或符号（「密码是什么忘了」「password is weak」不算）
 */

const CONTEXT_WINDOW = 48;
const CARD_CONTEXT = /(卡号|银行卡|信用卡|借记卡|储蓄卡|银联|card\s*(?:no|number|#)|credit\s*card|debit\s*card|\bvisa\b|master\s?card|\bamex\b|american express|unionpay|カード番号|クレジット)/i;
const PASSPORT_CONTEXT = /(护照|passport|旅券|パスポート)/i;
const ACCOUNT_CONTEXT = /(银行账号|银行帐号|账户号码|帐户号码|收款账号|account\s*(?:no|number|#)|acct\s*(?:no|#)|口座番号)/i;

function near(text, index, length, re) {
  const from = Math.max(0, index - CONTEXT_WINDOW);
  return re.test(text.slice(from, index + length + CONTEXT_WINDOW));
}

function luhnOk(digits) {
  let sum = 0;
  let dbl = false;
  for (let i = digits.length - 1; i >= 0; i -= 1) {
    let d = digits.charCodeAt(i) - 48;
    if (dbl) { d *= 2; if (d > 9) d -= 9; }
    sum += d;
    dbl = !dbl;
  }
  return sum % 10 === 0;
}

function cnIdOk(id) {
  const W = [7, 9, 10, 5, 8, 4, 2, 1, 6, 3, 7, 9, 10, 5, 8, 4, 2];
  const C = '10X98765432';
  let s = 0;
  for (let i = 0; i < 17; i += 1) s += Number(id[i]) * W[i];
  return C[s % 11] === id[17].toUpperCase();
}

function nricOk(id) {
  const s = id.toUpperCase();
  const W = [2, 7, 6, 5, 4, 3, 2];
  let sum = 0;
  for (let i = 0; i < 7; i += 1) sum += Number(s[i + 1]) * W[i];
  const p = s[0];
  if (p === 'T' || p === 'G') sum += 4;
  if (p === 'M') sum += 3;
  const ST = 'JZIHGFEDCBA';
  const FG = 'XWUTRQPNMLK';
  const M = 'XWUTRQPNJLK';
  const table = p === 'S' || p === 'T' ? ST : p === 'F' || p === 'G' ? FG : M;
  return table[sum % 11] === s[8];
}

function ibanOk(raw) {
  const s = raw.replace(/\s+/g, '').toUpperCase();
  if (s.length < 15 || s.length > 34) return false;
  const moved = s.slice(4) + s.slice(0, 4);
  let rem = 0;
  for (const ch of moved) {
    const v = ch >= 'A' && ch <= 'Z' ? String(ch.charCodeAt(0) - 55) : ch;
    for (const d of v) rem = (rem * 10 + Number(d)) % 97;
  }
  return rem === 1;
}

/**
 * @typedef {{ kind: string, start: number, end: number, safe_kind: string, field: string }} SensitiveSpan
 * safe_kind / field：存进保险箱时落到哪一类、哪个字段（src/safe/kinds.mjs）
 */

/** @returns {SensitiveSpan[]} 按 start 排好、互不重叠 */
export function findSensitiveSpans(input) {
  const text = String(input || '');
  if (!text) return [];
  const out = [];
  const push = (kind, start, end, safeKind, field) => out.push({ kind, start, end, safe_kind: safeKind, field });

  for (const m of text.matchAll(/(?<![\dA-Za-z])[1-9]\d{5}(?:18|19|20)\d{2}(?:0[1-9]|1[0-2])(?:0[1-9]|[12]\d|3[01])\d{3}[\dXx](?![\dA-Za-z])/g)) {
    if (cnIdOk(m[0])) push('cn_id', m.index, m.index + m[0].length, 'id_document', 'number');
  }
  for (const m of text.matchAll(/(?<![A-Za-z0-9])[STFGM]\d{7}[A-Z](?![A-Za-z0-9])/gi)) {
    if (nricOk(m[0])) push('sg_nric', m.index, m.index + m[0].length, 'id_document', 'number');
  }
  for (const m of text.matchAll(/(?<![A-Za-z0-9])[A-Z]{1,2}\d{6,8}[A-Z]?(?![A-Za-z0-9])/g)) {
    if (near(text, m.index, m[0].length, PASSPORT_CONTEXT)) push('passport', m.index, m.index + m[0].length, 'id_document', 'number');
  }
  for (const m of text.matchAll(/(?<![\d-])(?:\d[ -]?){12,18}\d(?![\d-])/g)) {
    const digits = m[0].replace(/\D/g, '');
    if (digits.length < 13 || digits.length > 19 || !luhnOk(digits)) continue;
    if (near(text, m.index, m[0].length, CARD_CONTEXT)) push('bank_card', m.index, m.index + m[0].length, 'payment_card', 'number');
  }
  for (const m of text.matchAll(/(?<![A-Za-z0-9])[A-Z]{2}\d{2}(?:[ ]?[A-Z0-9]){11,30}(?![A-Za-z0-9])/g)) {
    if (ibanOk(m[0])) push('iban', m.index, m.index + m[0].length, 'bank_account', 'iban');
  }
  for (const m of text.matchAll(/(?<![\d-])\d(?:[ -]?\d){7,19}(?![\d-])/g)) {
    if (near(text, m.index, m[0].length, ACCOUNT_CONTEXT)) push('bank_account', m.index, m.index + m[0].length, 'bank_account', 'account_number');
  }
  for (const m of text.matchAll(/(密码|口令|password|passcode|passwd|pwd|パスワード)\s*(?:是|为|為|:|：|=|is|は)\s*([!-~]{6,64})/gi)) {
    // 句末的标点不算值（「password: hunter22.」）；! ? 常是口令的一部分，留着
    const value = m[2].replace(/[.,;:)\]}'"]+$/, '');
    if (value.length < 6 || !/[\d!-/:-@[-`{-~]/.test(value)) continue;
    const start = m.index + m[0].lastIndexOf(m[2]);
    push('password', start, start + value.length, 'account', 'password');
  }

  // 去重叠：同一段被两类认出来时留更具体的（排在前面的类别优先：证件 > 卡 > IBAN > 账号 > 口令）
  out.sort((a, b) => a.start - b.start || (b.end - b.start) - (a.end - a.start));
  const kept = [];
  for (const s of out) {
    if (kept.length && s.start < kept[kept.length - 1].end) continue;
    kept.push(s);
  }
  return kept;
}

export const SENSITIVE_MARK = (kind) => `[REDACTED:${kind}]`;

/**
 * 把命中的段落换成占位（记忆入口用）。
 * @returns {{ text: string, changed: boolean, hits: string[] }}
 */
export function scrubSensitive(input) {
  const text = String(input || '');
  const spans = findSensitiveSpans(text);
  if (!spans.length) return { text, changed: false, hits: [] };
  let out = '';
  let at = 0;
  for (const s of spans) {
    out += text.slice(at, s.start) + SENSITIVE_MARK(s.kind);
    at = s.end;
  }
  out += text.slice(at);
  return { text: out, changed: true, hits: spans.map((s) => s.kind) };
}

export default { findSensitiveSpans, scrubSensitive, SENSITIVE_MARK };
