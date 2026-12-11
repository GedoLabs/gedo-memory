// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (c) 2026 GEDO PTE. LTD.
/**
 * 工具入参里的证件号 / 卡号 / 口令：在工具被执行、被流出去、被记进回合之前再擦一次（1.0 收口 E2，12-06）。
 *
 * 为什么落库层擦过了还要这一层：记忆入口（memory/capture.mjs、memory/raw-layer.mjs）只管记忆那两条路；
 * 模型把「护照号 E12345678」原样写进 `create_task` 的标题、`record_upsert` 的字段时，那两条路都不经过。
 * 这里擦的是**模型写出来的入参**，所以执行体、确认卡、SSE 里的 tool_call、放回历史的 tool_use 看到的都是擦过的。
 *
 * 判据与 `./sensitive-spans.mjs` 同一口径（同一个 `findSensitiveSpans`，不另写规则）。入参比一段话多一个难处：
 * 值和它的语境常常不在同一个字符串里（标题写「护照」，号码在 fields.number 里；或者用户那句话里说了「护照号是…」，
 * 模型只把号码抄进备注）。所以先在三处认出「哪些串是敏感值」，再到每个字符串里把这些值换成占位：
 *   ① 这一轮用户说的那句话（context）——语境在那句话里
 *   ② 每个字符串自己
 *   ③ 整份入参的 JSON——键名与相邻字段当语境（`"passport_no":"E12345678"`）
 * 换的时候要求值的两侧不是字母数字（不吃掉更长的串的一段）；卡号 / 账号 / IBAN 认空格与连字符的不同写法。
 *
 * 只对声明了要擦的工具做（运行时工具的 `scrubArgs: true`；旧树 conversation.service 的 SENSITIVE_ARG_TOOLS）——
 * 保险箱代填、浏览器填表这类本来就要拿到值的工具不能擦。
 */
import { findSensitiveSpans } from './sensitive-spans.mjs';

/**
 * 入参里的占位。入参会原样变成待办标题、记录字段、记忆正文，用户自己会看到，
 * 所以不用记忆层那种 `[REDACTED:passport]`（那一层的占位留着：记忆正文不直接给人看、下游还认它）。
 * 语言跟这一轮用户的话走（标题通常照用户的话写）；那句话认不出时看入参自己。
 */
const ARG_MARK_LABELS = Object.freeze({
  zh: { id: '证件号', bank_card: '卡号', account: '账号', password: '密码', tpl: (l) => `（${l}已隐去）` },
  ja: { id: '身分証番号', bank_card: 'カード番号', account: '口座番号', password: 'パスワード', tpl: (l) => `（${l}は非表示）` },
  en: { id: 'ID number', bank_card: 'card number', account: 'account number', password: 'password', tpl: (l) => `(${l} hidden)` },
});
const KIND_GROUP = Object.freeze({ passport: 'id', cn_id: 'id', sg_nric: 'id', bank_card: 'bank_card', bank_account: 'account', iban: 'account', password: 'password' });

/** 'zh' | 'ja' | 'en'：有假名＝日文，有汉字＝中文，其余英文。 */
export function argMarkLang(text) {
  const t = String(text || '');
  if (/[\u3040-\u30ff]/.test(t)) return 'ja';
  if (/[\u4e00-\u9fff]/.test(t)) return 'zh';
  return 'en';
}

/** 一类敏感值在入参里换成的那句话。 */
export function argMark(kind, lang = 'zh') {
  const L = ARG_MARK_LABELS[lang] || ARG_MARK_LABELS.en;
  return L.tpl(L[KIND_GROUP[kind] || 'id']);
}

const MAX_DEPTH = 12;
const MIN_VALUE_LENGTH = 6;
/** 这几类的值会被换一种分隔写法抄出来（4111 1111… / 4111-1111… / 41111111…） */
const SPACED_KINDS = new Set(['bank_card', 'bank_account', 'iban']);

const escapeRe = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

function collectStrings(node, out, depth = 0) {
  if (typeof node === 'string') { if (node) out.push(node); return; }
  if (!node || typeof node !== 'object' || depth >= MAX_DEPTH) return;
  if (Array.isArray(node)) { for (const v of node) collectStrings(v, out, depth + 1); return; }
  for (const v of Object.values(node)) collectStrings(v, out, depth + 1);
}

function noteValues(text, values) {
  for (const s of findSensitiveSpans(text)) {
    const value = text.slice(s.start, s.end);
    // JSON 里带转义的串对不回原文，不收（原字符串自己那一遍会认）
    if (value.length < MIN_VALUE_LENGTH || /["\\]/.test(value)) continue;
    if (!values.has(value)) values.set(value, s.kind);
  }
}

function matcherOf(value, kind) {
  const body = SPACED_KINDS.has(kind)
    ? [...value.replace(/[ -]/g, '')].map(escapeRe).join('[ -]?')
    : escapeRe(value);
  // 口令大小写有别；证件号 / 卡号不分大小写
  return new RegExp(`(?<![A-Za-z0-9])${body}(?![A-Za-z0-9])`, kind === 'password' ? 'g' : 'gi');
}

/**
 * @param {unknown} args 工具入参（不改它，回一份新的）
 * @param {{ context?: string, lang?: 'zh'|'ja'|'en' }} [opts] context＝这一轮用户说的那句话；lang 不给就按 context（再按入参）认
 * @returns {{ args: any, changed: boolean, hits: string[] }} hits＝命中的类别（去重）
 */
export function scrubSensitiveArgs(args, { context = '', lang = null } = {}) {
  if (!args || typeof args !== 'object') return { args, changed: false, hits: [] };
  const strings = [];
  collectStrings(args, strings);
  if (!strings.length) return { args, changed: false, hits: [] };

  /** @type {Map<string, string>} 值 → 类别 */
  const values = new Map();
  if (typeof context === 'string' && context) noteValues(context, values);
  for (const s of strings) noteValues(s, values);
  let json = '';
  try { json = JSON.stringify(args) || ''; } catch { json = ''; }
  if (json) noteValues(json, values);
  if (!values.size) return { args, changed: false, hits: [] };

  // 长的先换：短的值是长的值的一段时不把长的切碎
  const matchers = [...values.entries()]
    .sort((a, b) => b[0].length - a[0].length)
    .map(([value, kind]) => ({ kind, re: matcherOf(value, kind) }));
  const markLang = ARG_MARK_LABELS[lang] ? lang : argMarkLang(context || strings.join(' '));
  const hits = new Set();
  const scrubString = (s) => {
    let out = s;
    for (const { kind, re } of matchers) {
      re.lastIndex = 0;
      out = out.replace(re, (_m, at, whole) => {
        hits.add(kind);
        const mark = argMark(kind, markLang);
        // 值本来就在括号里（「护照（E12345678）」）：只换里面那段，不套两层括号
        return /[（(]$/.test(whole.slice(0, at)) && /^[）)]/.test(whole.slice(at + _m.length)) ? mark.slice(1, -1) : mark;
      });
    }
    return out;
  };
  const walk = (node, depth) => {
    if (typeof node === 'string') return scrubString(node);
    if (!node || typeof node !== 'object' || depth >= MAX_DEPTH) return node;
    if (Array.isArray(node)) return node.map((v) => walk(v, depth + 1));
    const out = {};
    for (const [k, v] of Object.entries(node)) out[k] = walk(v, depth + 1);
    return out;
  };
  const scrubbed = walk(args, 0);
  if (!hits.size) return { args, changed: false, hits: [] };
  return { args: scrubbed, changed: true, hits: [...hits] };
}

export default { scrubSensitiveArgs, argMark, argMarkLang };
