// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (c) 2026 GEDO PTE. LTD.
/**
 * 存下来的推测（MEMORY_UNDERSTANDING_LOOP_2026-11 §4.4，P1b）。
 *
 * 规则推测照旧读的时候现算、不存（./guess-rules.mjs）；夜里读懂那一步（模型）出的推测存在
 * data/memories/{userId}/guesses.json，读的时候在 asks.service guessesFor 里和规则推测合并成同一个形状。
 *
 * 一条：{ id, target, options: [{ value, display, p }], evidence: [{ kind, id, excerpt? }], method, status,
 *         created_at, updated_at, evidence_at, decayed_at? }
 * 规矩（§4.4）：
 *   · target 只限白名单（guess-rules GUESS_TARGETS）；每条至少一条依据，指向你自己给过的东西；把握不超过 GUESS_P_MAX。
 *   · 不改画像、不变成碎片、不进待确认。你认了 / 说不对，题目照旧走答题路由，这里只把那一条的 status 记成 confirmed / rejected。
 *   · 依据被删（碎片删了、被遗忘了）：读的时候对一遍还在不在，一条都不剩的这条不出。
 *   · 过期：90 天没有新依据的，夜里降一档（把握 × 0.8）；最高的低于 0.3 记成 expired。
 *   · 「让 Gedo 推测」关了：读的地方不出（asks.service 先判开关），夜里把这份文件删掉（11-27 定）。删号整个目录一起删。
 * 文件轨封存登记：memories/<userId>/guesses.json（semantic、整份；core/memory/store.slice.mjs 与两份 sealed-fields）。
 */
// 文件轨读写经密封垫片（lib/vault-fs.mjs，与 node:fs 同签名；不在登记表里的路径原样透传）
import fs from '../lib/vault-fs.mjs';
import path from 'node:path';
import crypto from 'node:crypto';
import { dataPath } from '../lib/data-dir.mjs';
import { writeJsonAtomic } from '../lib/vault-fs.mjs';
import { GUESS_TARGETS, GUESS_P_MAX } from './guess-rules.mjs';

const VERSION = 1;
const DAY = 86_400_000;
export const GUESS_FILE = 'guesses.json';
export const GUESS_STATUSES = Object.freeze(['open', 'confirmed', 'corrected', 'rejected', 'expired']);
export const GUESS_METHODS = Object.freeze(['combined', 'background_range', 'model']);
export const GUESS_EVIDENCE_KINDS = Object.freeze(['episode', 'source', 'record', 'entity', 'period_draft', 'turn']);
/** 过期：多少天没有新依据降一档、降多少、低于多少作废（§4.4「过期」）。 */
export const GUESS_STALE_DAYS = 90;
export const GUESS_DECAY = 0.8;
export const GUESS_DROP_P = 0.3;
/** 说过「不对」的那一项多少天里不再推测（§4.4「你说不对」）。 */
export const GUESS_DENY_DAYS = 180;

const fileOf = (userId) => path.join(dataPath('memories'), String(userId), GUESS_FILE);
const round2 = (x) => Math.round(x * 100) / 100;
const valueKey = (v) => (v && typeof v === 'object' ? JSON.stringify(v) : String(v ?? '')).toLowerCase();
const clipText = (v, n) => String(v ?? '').replace(/\s+/g, ' ').trim().slice(0, n);

/** 一条推测按规矩收拾好；不合规矩回 null（不在白名单、没有候选、没有依据）。 */
export function normalizeStoredGuess(g, { now = new Date() } = {}) {
  if (!g || typeof g !== 'object' || !GUESS_TARGETS.includes(g.target)) return null;
  const seen = new Set();
  const options = (Array.isArray(g.options) ? g.options : [])
    .filter((o) => o && o.value != null && o.display != null && Number.isFinite(Number(o.p)))
    .map((o) => ({ value: o.value, display: o.display, p: round2(Math.max(0, Math.min(GUESS_P_MAX, Number(o.p)))) }))
    .filter((o) => { const k = valueKey(o.value); if (seen.has(k)) return false; seen.add(k); return true; })
    .sort((a, b) => b.p - a.p)
    .slice(0, 3);
  const evSeen = new Set();
  const evidence = (Array.isArray(g.evidence) ? g.evidence : [])
    .filter((e) => e && GUESS_EVIDENCE_KINDS.includes(e.kind) && typeof e.id === 'string' && e.id)
    .map((e) => ({ kind: e.kind, id: e.id, ...(e.excerpt ? { excerpt: clipText(e.excerpt, 80) } : {}) }))
    .filter((e) => { const k = `${e.kind}:${e.id}`; if (evSeen.has(k)) return false; evSeen.add(k); return true; })
    .slice(0, 50);
  if (!options.length || !evidence.length) return null;
  const at = now.toISOString();
  return {
    id: typeof g.id === 'string' && g.id ? g.id : `g_${crypto.randomUUID().slice(0, 12)}`,
    target: g.target,
    options,
    evidence,
    method: GUESS_METHODS.includes(g.method) ? g.method : 'model',
    status: GUESS_STATUSES.includes(g.status) ? g.status : 'open',
    created_at: typeof g.created_at === 'string' ? g.created_at : at,
    updated_at: typeof g.updated_at === 'string' ? g.updated_at : at,
    evidence_at: typeof g.evidence_at === 'string' ? g.evidence_at : at,
    ...(typeof g.decayed_at === 'string' ? { decayed_at: g.decayed_at } : {}),
  };
}

/** 读这个人存下的推测（没有文件、读不了都回空）。 */
export function readStoredGuesses(userId) {
  try {
    const raw = JSON.parse(fs.readFileSync(fileOf(userId), 'utf8'));
    return (Array.isArray(raw?.guesses) ? raw.guesses : []).map((g) => normalizeStoredGuess(g)).filter(Boolean);
  } catch {
    return [];
  }
}

/** 文件头上的记号：上一次夜里读懂是什么时候、哪一种（weekly / import）。没有回 {}。 */
export function readGuessMeta(userId) {
  try {
    const raw = JSON.parse(fs.readFileSync(fileOf(userId), 'utf8'));
    return { ...(typeof raw?.ran_at === 'string' ? { ran_at: raw.ran_at } : {}), ...(typeof raw?.trigger === 'string' ? { trigger: raw.trigger } : {}) };
  } catch {
    return {};
  }
}

/** 写整份。meta（{ ran_at, trigger }）不给就留着文件里原来的。 */
export function writeStoredGuesses(userId, guesses, meta = null) {
  const file = fileOf(userId);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const keep = meta || readGuessMeta(userId);
  writeJsonAtomic(file, { v: VERSION, ...keep, guesses: (guesses || []).map((g) => normalizeStoredGuess(g)).filter(Boolean) });
}

/** 「让 Gedo 推测」关了以后夜里删（11-27 定）；没有文件也算删掉了。 */
export function deleteStoredGuesses(userId) {
  try { fs.rmSync(fileOf(userId), { force: true }); return true; } catch { return false; }
}

/** 文件的「指纹」（大小 + 修改时间）：asks.service 的推测缓存按它判要不要重算。 */
export function storedGuessStamp(userId) {
  try { const st = fs.statSync(fileOf(userId)); return `${st.size}:${st.mtimeMs}`; } catch { return ''; }
}

/**
 * 夜里那一步交来的新推测并进去：同一项还开着的那条，候选按值合并（把握取高的）、依据并起来、evidence_at 更新；
 * 没有就新建一条。已经认过 / 说过不对 / 作废的不动（不复活）。回合并后的整份（不写盘）。
 */
export function mergeIncomingGuesses(current = [], incoming = [], { now = new Date() } = {}) {
  const at = now.toISOString();
  const out = current.map((g) => ({ ...g }));
  for (const raw of incoming) {
    const g = normalizeStoredGuess({ ...raw, id: undefined, status: 'open', created_at: at, updated_at: at, evidence_at: at }, { now });
    if (!g) continue;
    // 认过的不再推测；说过不对的 180 天里不再推测（同问答账 prefillDenied 的口径）
    const settled = out.find((x) => x.target === g.target && (x.status === 'confirmed' || x.status === 'corrected'
      || (x.status === 'rejected' && now.getTime() - Date.parse(x.updated_at || 0) < GUESS_DENY_DAYS * DAY)));
    if (settled) continue;
    const open = out.find((x) => x.target === g.target && x.status === 'open');
    if (!open) { out.push(g); continue; }
    const merged = normalizeStoredGuess({
      ...open,
      options: [...g.options, ...open.options].sort((a, b) => b.p - a.p),
      evidence: [...g.evidence, ...open.evidence],
      updated_at: at, evidence_at: at,
    }, { now });
    if (merged) Object.assign(open, merged, { decayed_at: undefined });
  }
  return out.map((g) => normalizeStoredGuess(g, { now })).filter(Boolean);
}

/** 过期（§4.4）：还开着、90 天没有新依据、这一档还没降过的，把握 × 0.8；最高的低于 0.3 记成 expired。回新的整份。 */
export function ageStoredGuesses(list = [], { now = new Date() } = {}) {
  const at = now.toISOString();
  return list.map((g) => {
    if (g.status !== 'open') return g;
    const since = Date.parse(g.decayed_at || g.evidence_at || g.updated_at || g.created_at || 0);
    if (!(now.getTime() - since > GUESS_STALE_DAYS * DAY)) return g;
    const options = g.options.map((o) => ({ ...o, p: round2(o.p * GUESS_DECAY) }));
    const top = Math.max(0, ...options.map((o) => o.p));
    return { ...g, options, updated_at: at, decayed_at: at, ...(top < GUESS_DROP_P ? { status: 'expired' } : {}) };
  });
}

/**
 * 读的时候用：还开着的那几条，依据对一遍还在不在（碎片 / 图鉴卡；别的种类原样留着），一条都不剩的不出。
 * alive：{ episode?: Set<string>, entity?: Set<string> }——给了哪一种就对哪一种。
 * 回 { [target]: { target, options, evidence } }，和 guess-rules deriveGuesses 同一个形状。
 */
export function liveStoredGuesses(list = [], { alive = {} } = {}) {
  const out = {};
  for (const g of list) {
    if (g.status !== 'open') continue;
    const evidence = g.evidence.filter((e) => !(alive[e.kind] instanceof Set) || alive[e.kind].has(e.id));
    if (!evidence.length) continue;
    out[g.target] = { target: g.target, options: g.options.map((o) => ({ value: o.value, display: o.display, p: o.p })), evidence };
  }
  return out;
}

/**
 * 规则推测和存下的推测并成一份（读的时候）：同一项两样都有——候选按值合并、把握取高的（至多 3 个）、依据并起来；
 * 只有一样的照它。形状同 deriveGuesses。
 */
export function combineGuesses(ruleGuesses = {}, stored = {}) {
  const out = { ...ruleGuesses };
  for (const [target, s] of Object.entries(stored)) {
    const r = out[target];
    if (!r) { out[target] = s; continue; }
    const byKey = new Map();
    for (const o of [...(r.options || []), ...(s.options || [])]) {
      const k = valueKey(o.value);
      const cur = byKey.get(k);
      if (!cur || o.p > cur.p) byKey.set(k, o);
    }
    const evKeys = new Set();
    const evidence = [...(r.evidence || []), ...(s.evidence || [])].filter((e) => { const k = `${e.kind}:${e.id}`; if (evKeys.has(k)) return false; evKeys.add(k); return true; });
    // 规则推测用到的背景常识（学制，guess-rules.mjs guessBirth）：并进来不丢（存下的推测没有这一栏）
    const background = [...(r.background || []), ...(s.background || [])];
    out[target] = { target, options: [...byKey.values()].sort((a, b) => b.p - a.p).slice(0, 3), evidence, ...(background.length ? { background } : {}) };
  }
  return out;
}

/** 你认了 / 说不对（答题路由）：存下的那一项还开着的那条记成 confirmed / rejected。没有文件、没有那一项都不动。 */
export function settleStoredGuess(userId, target, status, { now = new Date() } = {}) {
  if (!['confirmed', 'corrected', 'rejected'].includes(status)) return false;
  const list = readStoredGuesses(userId);
  const hit = list.find((g) => g.target === target && g.status === 'open');
  if (!hit) return false;
  hit.status = status;
  hit.updated_at = now.toISOString();
  writeStoredGuesses(userId, list);
  return true;
}
