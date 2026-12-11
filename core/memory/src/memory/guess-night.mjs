// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (c) 2026 GEDO PTE. LTD.
/**
 * 夜里读懂（MEMORY_UNDERSTANDING_LOOP_2026-11 §4.5，P1b 第 2、3 步）：读你自己说过、自己导入的记录，
 * 让便宜的模型出规则读不出的推测（简历上的学制、服役、「大二那年」），并进存下来的推测层（./guess-store.mjs）。
 *
 * 什么时候跑：每周那一晚（runWeeklyForUser，八维评估之后）；导入一包资料后的第一晚（runNightlyForAll）。
 * 开关 MEMORY_GUESS（off | on，缺省 off）只管调模型这一步；「让 Gedo 推测」关了、暂停记忆都不跑。
 * 「让 Gedo 推测」关了的人：夜里把存下的推测删掉（11-27 定：读的地方马上不出，夜里删文件）。
 *
 * 规矩（§4.2–§4.4）：
 *   · 只推测白名单里的四项：出生年、长大的地方、现在住的城、现在在做什么（家里有谁照旧从图鉴卡来，规则那一步就有）。
 *   · 每条至少一条依据，依据只能是交给模型的那几条记录；原话直接说了的不算推测（走现有的抽取和确认制）。
 *   · 禁区：健康与诊断、宗教、性取向、民族、政治、犯罪、怀孕、分手离婚、失业、亲人去世、收入资产——模型出了也丢掉。
 *   · 预算（按人）：每周那一晚至多 3 次、导入后第一晚至多 10 次；每次的输入字数有上限。系统付费，不扣你的额度。
 */
import { getLLMRouter } from '../llm/router.mjs';
import { Store } from '../lib/store.mjs';
import { listEpisodes } from './memory-file.service.mjs';
import * as SourceStore from './source-store.mjs';
import { isSealedPlaceholder } from '../lib/vault-codec.mjs';
import { GUESS_P_MAX } from './guess-rules.mjs';
import { readStoredGuesses, writeStoredGuesses, deleteStoredGuesses, mergeIncomingGuesses, ageStoredGuesses, readGuessMeta } from './guess-store.mjs';

export const GUESS_NIGHT_TASK = 'memory.understand';
/** 模型能推测的四项（§4.2 白名单的一部分；家里有谁走图鉴卡）。 */
export const MODEL_GUESS_TARGETS = Object.freeze(['basics.birth', 'basics.hometown', 'period.residence', 'period.stage']);
/** 按人预算（§4.5）：调几次、每次至多交多少条记录、多少字。 */
export const GUESS_BUDGET = Object.freeze({ weekly: { calls: 3 }, import: { calls: 10 }, perCall: { episodes: 40, chars: 12000 } });
/** 第一次跑往回看多少天（之后只看上一次以后的新东西）。 */
const FIRST_LOOKBACK_DAYS = 365;
const DAY = 86_400_000;
const STAGE_KINDS = Object.freeze(['school', 'work', 'other']);
/** 禁区（§4.2「不推测的」）：值、显示字、理由里出现就整条丢掉。宁可多丢。 */
const SENSITIVE_RE = /诊断|确诊|生病|患|住院|手术|抑郁|焦虑症|癌|宗教|信仰|基督|佛教|穆斯林|同性|性取向|民族|政党|政治|犯罪|坐牢|服刑|怀孕|孕|分手|离婚|失业|下岗|被裁|去世|过世|去逝|收入|工资|年薪|存款|资产|负债|diagnos|illness|hospital|depress|religio|church|mosque|gay|lesbian|sexual|ethnic|politic|crime|prison|pregnan|divorc|break ?up|unemploy|laid off|passed away|died|salary|income|savings|debt/i;

export function guessNightOn(env = process.env) {
  return /^(1|on|true)$/i.test(String(env?.MEMORY_GUESS ?? '').trim());
}
const settingsOf = (userId) => { try { return Store().getSettings(userId) || {}; } catch { return {}; } };
const guessAllowed = (s) => s?.privacy_settings?.allow_guess !== false;
const paused = (s) => s?.privacy_settings?.pause_memory === true;
const clip = (v, n) => String(v ?? '').replace(/\s+/g, ' ').trim().slice(0, n);

/** 交给模型的那几条：关于你本人的（主语不是别人）、看得见的、不是密封占位的；新的在前。 */
export function pickEpisodes(episodes, { since = null, sourceIds = null, max = GUESS_BUDGET.perCall.episodes * GUESS_BUDGET.import.calls } = {}) {
  const sinceMs = since ? Date.parse(since) : 0;
  return (episodes || [])
    .filter((ep) => ep && ep.id && typeof ep.content_raw === 'string' && ep.content_raw.trim() && !isSealedPlaceholder(ep.content_raw))
    .filter((ep) => !ep.subject || ep.subject.role === 'present')
    .filter((ep) => (sourceIds ? sourceIds.has(String(ep.source_id ?? '')) : Date.parse(ep.created_at || 0) > sinceMs))
    .slice(0, max);
}

/** 切成几批，每批不超过条数和字数上限。 */
export function batchEpisodes(episodes, { per = GUESS_BUDGET.perCall.episodes, chars = GUESS_BUDGET.perCall.chars } = {}) {
  const out = []; let cur = []; let n = 0;
  for (const ep of episodes) {
    const line = clip(ep.content_raw, 400);
    if (cur.length && (cur.length >= per || n + line.length > chars)) { out.push(cur); cur = []; n = 0; }
    cur.push(ep); n += line.length;
  }
  if (cur.length) out.push(cur);
  return out;
}

/** 给模型的两段话。记录用短编号（r1、r2…），回来再换回碎片 id。 */
export function understandMessages(batch, { today = new Date().toISOString().slice(0, 10) } = {}) {
  const lines = batch.map((ep, i) => {
    const when = typeof ep.event_time?.value === 'string' ? ep.event_time.value : String(ep.created_at || '').slice(0, 10);
    return `[r${i + 1}] (${when}) ${clip(ep.content_raw, 400)}`;
  });
  const system = [
    '你在帮 Gedo 安静地读懂一个人。下面是这个人自己说过、自己导入的一些记录，每条有编号。',
    '只推测这四项（不在里面的一律不推测）：',
    '- basics.birth：出生年。value 是四位年份字符串。要从「哪一年读几年级 / 大几、服役、毕业、入学」这类几条拼出来；原话直接说了出生年的不算推测，不要出。',
    '- basics.hometown：长大的地方。value 是 {"hometown": 城名}。',
    '- period.residence：现在住的城市。value 是 {"city": 城名}。',
    '- period.stage：现在在做什么。value 是 {"label": 学校或单位或一句话, "kind": "school" | "work" | "other"}。',
    '规矩：',
    '1. 每条推测至少一条依据，依据只能写下面记录的编号（r1、r2…）。',
    '2. 只推测这个人本人的事，不推测家人、朋友、同事的。',
    '3. 不推测、也不在任何字段里写：健康与诊断、宗教、性取向、民族、政治、犯罪、怀孕、分手离婚、失业、亲人去世、收入资产。碰到这些就不出那一条。',
    `4. 把握 p 在 0 到 ${GUESS_P_MAX} 之间；一项至多 3 个候选，候选的 p 加起来不超过 1。拿不准就不出。`,
    '5. display 用记录里的写法（城名照原样）。',
    '只输出 JSON：{"guesses":[{"target":"…","options":[{"value":…,"display":"…","p":0.6}],"evidence":["r1"]}]}；什么都推不出就 {"guesses":[]}。',
  ].join('\n');
  const user = [`今天是 ${today}。`, '记录：', ...lines].join('\n');
  return [{ role: 'system', content: system }, { role: 'user', content: user }];
}

function shapeValue(target, v, display, nowYear) {
  if (target === 'basics.birth') {
    const y = String(typeof v === 'object' && v ? v.value ?? '' : v ?? '').trim();
    return /^\d{4}$/.test(y) && Number(y) >= 1900 && Number(y) <= nowYear ? { value: y, display: y } : null;
  }
  if (target === 'basics.hometown') {
    const name = clip(typeof v === 'string' ? v : v?.hometown ?? v?.name ?? display, 40);
    return name ? { value: { hometown: name }, display: clip(display || name, 40) } : null;
  }
  if (target === 'period.residence') {
    const city = clip(typeof v === 'string' ? v : v?.city ?? v?.name ?? display, 40);
    return city ? { value: { city }, display: clip(display || city, 40) } : null;
  }
  if (target === 'period.stage') {
    const label = clip(typeof v === 'string' ? v : v?.label ?? display, 60);
    const kind = STAGE_KINDS.includes(v?.kind) ? v.kind : 'other';
    return label ? { value: { label, kind }, display: clip(display || label, 60) } : null;
  }
  return null;
}

/**
 * 模型交回来的 → 存下的推测（还没并进去）：只留白名单里的项、值的形状对、依据是这一批的编号、不碰禁区；把握截到上限、
 * 候选加起来超过 1 的按比例缩。依据换回碎片 id，带原话的头几个字。
 */
export function normalizeModelGuesses(raw, batch, { now = new Date() } = {}) {
  const byRef = new Map(batch.map((ep, i) => [`r${i + 1}`, ep]));
  const nowYear = now.getUTCFullYear();
  const out = [];
  for (const g of Array.isArray(raw?.guesses) ? raw.guesses : []) {
    if (!g || !MODEL_GUESS_TARGETS.includes(g.target)) continue;
    if (SENSITIVE_RE.test(JSON.stringify(g))) continue;
    const evidence = [...new Set((Array.isArray(g.evidence) ? g.evidence : []).map((x) => String(x).trim()))]
      .map((ref) => byRef.get(ref)).filter(Boolean)
      .map((ep) => ({ kind: 'episode', id: ep.id, excerpt: clip(ep.content_raw, 60) }));
    if (!evidence.length) continue;
    let options = (Array.isArray(g.options) ? g.options : [])
      .map((o) => { const s = shapeValue(g.target, o?.value, o?.display, nowYear); const p = Number(o?.p); return s && Number.isFinite(p) && p > 0 ? { ...s, p: Math.min(GUESS_P_MAX, p) } : null; })
      .filter(Boolean)
      .slice(0, 3);
    const sum = options.reduce((s, o) => s + o.p, 0);
    if (sum > 1) options = options.map((o) => ({ ...o, p: Math.round((o.p / sum) * 100) / 100 }));
    if (!options.length) continue;
    out.push({ target: g.target, options, evidence, method: 'model' });
  }
  return out;
}

async function defaultRun(messages) {
  let router;
  try { router = getLLMRouter(); } catch { return null; }
  if (!router?.isAvailable?.()) return null;
  return (await router.runTask('memory.understand', messages))?.json ?? null;
}

/**
 * 一个人的一次「读懂」：trigger 'weekly'（上一次以后的新记录）或 'import'（新导入的那几包资料里的记录）。
 * 回 { ran, calls, added, reason? }。不抛（夜里一个人出错不该拖垮别人）。
 */
export async function runGuessNight(userId, { trigger = 'weekly', now = new Date(), env = process.env, runTaskFn = null } = {}) {
  try {
    const settings = settingsOf(userId);
    if (!guessAllowed(settings)) { deleteStoredGuesses(userId); return { ran: false, calls: 0, added: 0, reason: 'guess_off' }; }
    if (paused(settings)) return { ran: false, calls: 0, added: 0, reason: 'paused' };
    if (!guessNightOn(env)) return { ran: false, calls: 0, added: 0, reason: 'switch_off' };
    const meta = readGuessMeta(userId);
    const since = meta.ran_at || new Date(now.getTime() - FIRST_LOOKBACK_DAYS * DAY).toISOString();
    let sourceIds = null;
    if (trigger === 'import') {
      const fresh = newlyIngestedSources(userId, meta.ran_at);
      if (!fresh.length) return { ran: false, calls: 0, added: 0, reason: 'no_new_import' };
      sourceIds = new Set(fresh.map((s) => String(s.id)));
    }
    const episodes = pickEpisodes(listEpisodes(userId, { limit: 5000 }) || [], { since, sourceIds });
    const budget = GUESS_BUDGET[trigger === 'import' ? 'import' : 'weekly'].calls;
    const batches = batchEpisodes(episodes).slice(0, budget);
    const run = runTaskFn || defaultRun;
    const incoming = []; let calls = 0;
    for (const batch of batches) {
      calls += 1;
      try {
        const raw = await run(understandMessages(batch, { today: now.toISOString().slice(0, 10) }));
        incoming.push(...normalizeModelGuesses(raw, batch, { now }));
      } catch (e) { console.warn('[guess-night] batch failed:', e?.message || e); }
    }
    const before = readStoredGuesses(userId);
    const after = ageStoredGuesses(mergeIncomingGuesses(before, incoming, { now }), { now });
    writeStoredGuesses(userId, after, { ran_at: now.toISOString(), trigger });
    return { ran: true, calls, added: Math.max(0, after.length - before.length) };
  } catch (e) {
    console.warn(`[guess-night] ${userId}:`, e?.message || e);
    return { ran: false, calls: 0, added: 0, reason: 'error' };
  }
}

/** 上一次读懂以后导入完的资料（导入完那一刻盖的 ingested_at，source-pipeline）。 */
export function newlyIngestedSources(userId, ranAt = null) {
  const after = ranAt ? Date.parse(ranAt) : 0;
  try {
    return (SourceStore.listSources(userId) || []).filter((s) => s && s.ingested_at && Date.parse(s.ingested_at) > after);
  } catch { return []; }
}
