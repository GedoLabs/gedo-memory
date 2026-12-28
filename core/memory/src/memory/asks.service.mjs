// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (c) 2026 GEDO PTE. LTD.
/**
 * 引导补齐 P0 的读写（MEMORY_UNDERSTANDING_LOOP_2026-11 §5、§9 P0）：挑一题、记一笔问答账、把你的回答写进画像。
 * 算法都在 ./ask-bank.mjs（纯函数）；这里只管从哪读、往哪写。
 *
 *   nextAsk        某个入口此刻该问哪一题（暂停记忆不出；对话里另看「对话里顺带问我」开关与额度）
 *   answerAsk      你在卡上点了「是 · 不是 · 跳过」或填了值：写进基础事实 / 时期 / 画像，记一笔账（POST /v1/memory/asks/:id）
 *   chatAskFor     对话里顺带一问（开关 MEMORY_ASK_V2 开着时由记忆的上下文块调）：额度 + 挑题
 *   settleChatAsk  回合后看模型真问了没有，问了才记账（§5.5 第 3 条）
 *   openChatAsk    回复下面那张小卡：这段对话里问过、还在等你答的那一题（GET /v1/memory/asks/pending）
 *   talkSummary    「聊聊」那一段：第几题、收没收尾、问过的每一题现在记成什么（回执；同一条路由带出去）
 *
 * 写到哪（§5.8）：称呼、出生、出生地 / 长大的地方、家里有谁 → 基础事实（来源：认一下的记「本人确认」，自己填的记「本人写的」）；
 * 现在住的城、现在的阶段 → 带了从哪年起就存成一段确认过的时期，没带就写进画像的常驻城市 / 当前角色（基础事实卡、熟悉度、开场那一行都认它们）。
 * 开关 MEMORY_ASK_V2（off | on，缺省 off）只管两处自动出现的地方：对话里顺带一问、对话空界面那张卡。你自己点的卡与这条路由不受它管。
 *
 * 推测（§4，P1 规则一步，./guess-rules.mjs）：从你的碎片、图鉴卡、时期草稿现算，只拿来给题目预填（认一下 / 选一个）。
 * 不落盘、不进画像、不进对话上下文（顺带一问那一段里那一道题的预填除外，§4.4）。隐私设置「让 Gedo 推测」
 * （privacy_settings.allow_guess）关了就不算。按人缓存：碎片文件、画像、图鉴卡一有变动（记了新的、改了、忘了）就重算——
 * 只看文件的大小和修改时间，不读内容；答了题也清。一轮对话里的上下文块和首页简报不重复扫碎片。
 */
import fs from 'node:fs';
import path from 'node:path';
import { Store } from '../lib/store.mjs';
import { dataPath } from '../lib/data-dir.mjs';
import * as Metrics from '../lib/metrics.mjs';
import { accountTimezone } from '../lib/timezone.mjs';
import { normalizeLang } from '../lib/language.mjs';
import { getProfile, getWorkingMemory, updateProfile, savePeriod, saveChapters, listEpisodes, listPeriods } from './memory-file.service.mjs';
import { captureMemory } from './capture.mjs';
import { deriveGuesses } from './guess-rules.mjs';
import { GRADES, basisLine } from './background.mjs';
import { inferRelativeTimes, basisLines } from './relative-time.mjs';
import { readStoredGuesses, liveStoredGuesses, combineGuesses, storedGuessStamp, settleStoredGuess } from './guess-store.mjs';
import { getSlotFillStatus } from './core-slots.mjs';
import { birthFromLegacy, ASK_BANK, ASK_LEDGER_KEY, ASK_LIMITS, ASK_WHERE, CHAT_WHERES, GUESS_MIN_P, STOP_ASKING_RE, TALK_START_RE, TALK_END_RE, LOW_MOOD_RE, activeTalk, startTalk, bumpTalk, endTalk, talkAskedIds, answeredValue, parseTypedAnswer, notedSectionText, talkSectionText, talkEndSectionText, talkHoldSectionText, talkEmptySectionText, askSectionText, askStopSectionText, askV2On, askById, pickAsk, appendLedger, chatQuotaLeft, chatSkipReason, askedInReply, askedAboutName, askedWithin, ignoredStreakActive, markSeen, pendingChatAsk, repliedTo, prefillFor, prefillDenied, isAnswered, joinDisplay, renderAsk, langOfKey, readLedger, splitAskId, gapsFor, gapSpan, peopleFor, instanceFor, splitChapters, gapRefIn, lifeGapNext, KNOWN_PERCENT } from './ask-bank.mjs';
import { getEntityFillGaps } from './entity-registry.mjs';
import { hiddenPeople, withoutHiddenPeople } from './hidden-people.mjs';

export const askV2Enabled = (env = process.env) => askV2On(env);

const err = (code) => Object.assign(new Error(code), { code });
const text = (v, n) => String(v ?? '').replace(/\s+/g, ' ').trim().slice(0, n);
const settingsOf = (userId) => { try { return Store().getSettings(userId) || {}; } catch { return {}; } };
const pausedOf = (settings) => settings?.privacy_settings?.pause_memory === true;

function percentOf(userId, profile) {
  try { return getSlotFillStatus(profile, getWorkingMemory(userId)).percent || 0; } catch { return 0; }
}

/** 记一笔问答账（不抛：账写不进去不该挡住回答本身）。 */
export function recordAsk(userId, { q, where, result, conv = null, by = null }, now = new Date()) {
  try {
    const store = Store();
    const next = appendLedger(store.getSettings(userId)?.[ASK_LEDGER_KEY], { q, where, result, conv, by }, now);
    store.updateSettings(userId, { [ASK_LEDGER_KEY]: next });
    Metrics.incr(`memory_ask{where="${where}",result="${result}"}`);
    return next;
  } catch {
    return null;
  }
}

// ── 推测（现算，按人缓存；数据一动就重算）──────────────────────────────────────────
const GUESS_CACHE_MAX = 500;
const guessCache = new Map();
/** 这个人的记忆数据此刻的「指纹」：碎片文件与画像的大小 + 修改时间、图鉴卡的张数与最近一次更新。只 stat、不读内容。 */
function memoryStamp(userId) {
  const dir = path.join(dataPath('memories'), String(userId));
  const parts = [];
  const stat = (f, name) => { try { const st = fs.statSync(f); parts.push(`${name}:${st.size}:${st.mtimeMs}`); } catch { /* 没有就不算 */ } };
  try { for (const f of fs.readdirSync(path.join(dir, 'episodes')).sort()) stat(path.join(dir, 'episodes', f), f); } catch { /* 还没有碎片 */ }
  stat(path.join(dir, 'profile.json'), 'profile');
  parts.push(`stored:${storedGuessStamp(userId)}`);
  try {
    const cards = Store().listEntities(userId) || [];
    parts.push(`cards:${cards.length}:${cards.reduce((m, e) => (String(e?.updated_at || '') > m ? String(e.updated_at) : m), '')}`);
  } catch { /* 读不到卡就不算 */ }
  return parts.join('|');
}
export const guessAllowed = (settings) => settings?.privacy_settings?.allow_guess !== false;
/** 还没认的时期草稿（一串认那两题拿它出题、认的时候也按它）。读不了回空。 */
const draftsOf = (userId) => { try { return (listPeriods(userId).periods || []).filter((p) => p && p.status === 'draft'); } catch { return []; } };
const entitiesOf = (userId) => { try { return Store().listEntities(userId) || []; } catch { return []; } };
/** 同上，加上没了卡、名字还留着的「对 AI 隐藏」的人。 */
const cardsAndKept = (userId) => { try { return Store().listCardsAndKept(userId) || []; } catch { return []; } };
/**
 * 按实例问的两题拿什么问（Q-P-03 / Q-P-04）：一生里空着的几段（时期连起来看，确认的和草稿都算）、还不知道从哪年认识的人。
 * 只在聊聊和熟悉度卡上算（别处不出这两题）。读不了回空。
 */
function deepOf(userId, now = new Date()) {
  const nowYear = now.getUTCFullYear();
  let periods = [];
  try { periods = listPeriods(userId).periods || []; } catch { periods = []; }
  // 先只看时期：连起来没有空着 3 年以上的，就不用读碎片（熟悉度卡每次打开都会走这里）
  let gaps = gapsFor({ periods, episodes: [], nowYear });
  if (gaps.length) {
    let episodes = [];
    try { episodes = (listEpisodes(userId, { limit: 100000 }) || []).filter((e) => e?.event_time?.value); } catch { episodes = []; }
    gaps = gapsFor({ periods, episodes, nowYear });
  }
  return { gaps, people: peopleFor(entitiesOf(userId)) };
}
/**
 * 账号上已经有的、不必再问的几项（11-27 定）：年龄确认时填的出生日期（users[].birth_date）在，就不问出生年、
 * 也不出出生年的推测。只是不问——那个日期是为年龄确认收的，不拿来写画像；你自己在画像里补录照常能写。
 */
function knownFromAccount(userId) {
  try {
    const u = Store().getUserById(userId);
    return typeof u?.birth_date === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(u.birth_date) ? ['basics.birth'] : [];
  } catch { return []; }
}
const knownAskIds = (userId) => {
  const known = knownFromAccount(userId);
  return known.length ? ASK_BANK.filter((q) => known.includes(q.target)).map((q) => q.id) : [];
};
/** 某人此刻的推测：{ [target]: { options, evidence } }。「让 Gedo 推测」关了回 {}。 */
export function guessesFor(userId, { now = new Date(), settings = null } = {}) {
  if (!guessAllowed(settings ?? settingsOf(userId))) return {};
  const stamp = memoryStamp(userId);
  const hit = guessCache.get(userId);
  if (hit && hit.stamp === stamp) return hit.guesses;
  let episodes = []; let entities = []; let drafts = [];
  try { episodes = listEpisodes(userId, { limit: 2000 }); } catch { episodes = []; }
  try { entities = Store().listEntities(userId) || []; } catch { entities = []; }
  try { drafts = (listPeriods(userId).periods || []).filter((p) => p.status === 'draft'); } catch { drafts = []; }
  // 夜里读懂存下的推测（P1b，guess-store.mjs）：依据对一遍还在不在（看得见的碎片、图鉴卡），和规则推测并成一份
  let stored = {};
  try {
    const list = readStoredGuesses(userId);
    if (list.length) {
      let visible = new Set();
      try { visible = new Set((listEpisodes(userId, { limit: 100000 }) || []).map((e) => e.id)); } catch { visible = new Set(); }
      stored = liveStoredGuesses(list, { alive: { episode: visible, entity: new Set(entities.map((e) => e.id)) } });
    }
  } catch { stored = {}; }
  const guesses = combineGuesses(deriveGuesses({ episodes, entities, drafts, now }), stored);
  guessCache.delete(userId);
  guessCache.set(userId, { stamp, guesses });
  while (guessCache.size > GUESS_CACHE_MAX) guessCache.delete(guessCache.keys().next().value);
  return guesses;
}
export const forgetGuesses = (userId) => { guessCache.delete(userId); relCache.delete(userId); };

// ── 没写年份的「大二那年」落到哪一年（§9「P3 续」，./relative-time.mjs）：现算、不写回碎片，按人缓存，数据一动就重算 ──
const relCache = new Map();
/**
 * 这个人哪些碎片算得出落在哪一年：{ [episodeId]: { value, end?, precision, approximate: true, basis: [一行] } }（GET /v1/me/episodes 的 event_time_inferred）。
 * 锚点只用你自己给的：画像基础事实里的出生年（没有就认旧问卷的生日）、你说过的入学年（「不让 AI 提起」的碎片不当锚点）；账号上年龄确认填的生日不用——
 * 那是为年龄确认收的，不拿来推别的（knownFromAccount 同一条规矩）。地区按句子里的地点、住处时期、长大的地方、出生地。
 * 「让 Gedo 推测」关了、暂停记忆时回 {}：时间轴照旧把这些放在「没有年份」那一桶。
 * withAnchor（§9「P3 续二」，给世界的读口过闸用、不出进程）：每条多带 anchor＝{ kind: 'birth', from: 'basics' | 'legacy' } 或 { kind: 'said', id }——
 * 出生年取自基础事实还是旧问卷、你说入学年的是哪一句。
 */
export function relativeTimesFor(userId, { lang = null, now = new Date(), settings = null, withAnchor = false } = {}) {
  const s = settings ?? settingsOf(userId);
  if (!guessAllowed(s) || pausedOf(s)) return {};
  const stamp = memoryStamp(userId);
  const hit = relCache.get(userId);
  let raw = hit && hit.stamp === stamp ? hit.raw : null;
  if (!raw) {
    let episodes = []; let periods = [];
    try { episodes = listEpisodes(userId, { limit: 100000, includeExcluded: true }) || []; } catch { episodes = []; }
    try { periods = listPeriods(userId).periods || []; } catch { periods = []; }
    let ci = {};
    try { ci = getProfile(userId)?.core_identity || {}; } catch { ci = {}; }
    const basics = ci.basics || {};
    // 出生年：基础事实；没有就认旧问卷的生日（你自己填的，ask-bank 也拿它当「答过了」）
    const birthFrom = basics.birth?.value ? 'basics' : 'legacy';
    const birth = birthFrom === 'basics' ? basics.birth : birthFromLegacy(ci.birthday, now.getUTCFullYear());
    raw = inferRelativeTimes({ episodes, birth, periods, home: [basics.hometown?.name, basics.birthplace?.name].filter(Boolean), now });
    for (const x of Object.values(raw)) x.birth_from = birthFrom;
    relCache.delete(userId);
    relCache.set(userId, { stamp, raw });
    while (relCache.size > GUESS_CACHE_MAX) relCache.delete(relCache.keys().next().value);
  }
  const L = langOfKey(normalizeLang(lang || s.language));
  const out = {};
  for (const [id, x] of Object.entries(raw)) {
    out[id] = { value: x.value, ...(x.end ? { end: x.end } : {}), precision: x.precision, approximate: true, basis: basisLines(x.basis, L) };
    if (withAnchor) out[id].anchor = x.basis?.anchor === 'said' ? { kind: 'said', id: x.basis.said_id ?? null } : { kind: 'birth', from: x.birth_from };
  }
  return out;
}

/**
 * 依据里有这份资料的推测（导入结果页「读了「X」，有 N 处想跟你确认」，§5.4 末尾、§5.9）：
 * 碎片看 source_id；人物卡算这份资料里的碎片挂过它；时期草稿的依据里带着它的来源碎片（guess-rules 不截）。
 * 资料不是你的，你名下就没有它的碎片，什么都不留。
 */
function fromSource(userId, sourceId) {
  let eps = [];
  try { eps = listEpisodes(userId, { sourceId: String(sourceId), limit: 5000, includeExcluded: true }) || []; } catch { eps = []; }
  const ids = new Set();
  for (const ep of eps) {
    ids.add(`episode:${ep.id}`);
    for (const e of Array.isArray(ep.entity_ids) ? ep.entity_ids : []) ids.add(`entity:${e}`);
  }
  return (g) => (g.evidence || []).some((ev) => ev && ids.has(`${ev.kind}:${ev.id}`));
}

/**
 * 画像里「推测」那一栏、熟悉度卡上「N 项推测」（§4.4、§6 第 3 条）：此刻还开着的推测，按题库的顺序。
 * 只出还没答过、没有旧问卷字段可认、180 天里没被你说过「不对」的；候选只带显示字和把握（认哪个经答题路由回第几个）。
 * 「让 Gedo 推测」关了回 { enabled: false, items: [] }；暂停记忆时不出。
 * sourceId：只留依据里有这份资料的（导入结果页）。
 */
export function openGuesses(userId, { lang = null, now = new Date(), sourceId = null } = {}) {
  const settings = settingsOf(userId);
  if (!guessAllowed(settings)) return { enabled: false, items: [] };
  if (pausedOf(settings)) return { enabled: true, items: [] };
  const profile = getProfile(userId);
  const guesses = guessesFor(userId, { now, settings });
  const keep = sourceId ? fromSource(userId, sourceId) : null;
  const known = knownFromAccount(userId);
  const L = langOfKey(normalizeLang(lang || settings.language));
  const nowYear = now.getUTCFullYear();
  const items = [];
  for (const item of ASK_BANK) {
    const g = guesses[item.target];
    if (!g || isAnswered(item, profile) || prefillFor(item, profile, { nowYear }) || prefillDenied(item, settings[ASK_LEDGER_KEY], now)) continue;
    if (known.includes(item.target)) continue;
    if (keep && !keep(g)) continue;
    const options = (g.options || []).filter((o) => o && o.value != null && o.p >= GUESS_MIN_P).slice(0, 3);
    if (!options.length) continue;
    items.push({
      question_id: item.id, target: item.target,
      options: options.map((o) => ({ display: joinDisplay(o.display, L), p: o.p })),
      evidence: (g.evidence || []).slice(0, 5),
      // 用到的背景常识（学制）：哪一地、哪一格（读第几年的带 n）、等级、出处、as_of（§4.7.3「推测里写清出处」）；你说过的原话和给模型的那句不出
      ...(g.background?.length ? {
        background: g.background.map(({ kind, region, key, n, grade, source, as_of, stale, year }) => ({ kind, region, key, ...(Number.isInteger(n) ? { n } : {}), grade, source, as_of, ...(stale ? { stale: true } : {}), year })),
        // 界面上候选下面那一行（§4.7「用到要说出来」；11-28 用户选「你说的年份 + 那里一般几岁」）：按你的语言、按年份从早到晚，至多 2 行
        basis: [...g.background].sort((a, b) => (a.year ?? 0) - (b.year ?? 0)).map((b) => basisLine(b, L)).filter(Boolean).slice(0, 2),
      } : {}),
    });
  }
  return { enabled: true, items };
}

/**
 * 这一题的推测用到了背景常识（学制）时，给模型的那一句依据：「用户说过「2002 年在新加坡上小学」，新加坡一般 7 岁那年的 1 月上小学（摘要）」。
 * 只在预填是推测的时候给；几条的用「；」接起来（至多 2 条）。没有回 ''。
 */
export function guessBasis(userId, ask, now = new Date()) {
  if (ask?.prefill?.from !== 'guess' || !ask.target) return '';
  try {
    const bg = guessesFor(userId, { now })[ask.target]?.background || [];
    return bg.slice(0, 2).map((b) => `用户说过「${b.said}」，${b.basis}（${GRADES[b.grade]?.zh ?? b.grade}）`).join('；');
  } catch { return ''; }
}

/**
 * 简报每周一张「这周有 N 项推测」（§5.4 E、§10 第 6 条）：只给数，不给内容——简报正文不列推测。
 * 开关 MEMORY_ASK_V2 不是 on、「让 Gedo 推测」关了、暂停记忆都回 0。点开以后的核对小卡另读 openGuesses（记忆自己的路由）。
 */
export function openGuessCount(userId, { now = new Date(), env = process.env } = {}) {
  if (!askV2On(env)) return 0;
  return openGuesses(userId, { now }).items.length;
}

/** 某个入口此刻该问哪一题；没有回 null。lang 缺省用账号语言。 */
export function nextAsk(userId, { where = 'empty', topic = '', lang = null, now = new Date(), exclude = [], focus = null } = {}) {
  const settings = settingsOf(userId);
  if (pausedOf(settings)) return null;
  if (where === 'chat' && settings?.memory_settings?.ask_in_chat === false) return null;
  const profile = getProfile(userId);
  return pickAsk({
    profile, ledger: settings[ASK_LEDGER_KEY], percent: percentOf(userId, profile),
    where: ASK_WHERE.includes(where) ? where : 'card', topic, lang: normalizeLang(lang || settings.language), now, exclude: [...exclude, ...knownAskIds(userId)],
    guesses: guessesFor(userId, { now, settings }),
    drafts: where === 'talk' || where === 'card' ? draftsOf(userId) : [],
    deep: where === 'talk' || where === 'card' ? deepOf(userId, now) : null,
    focus,
  });
}

/**
 * 熟悉度卡到「懂你」以后的下一步（§6 第 4 条）：一生里最该补的那一段空白 { from, to }，没有回 null。
 * 和「聊聊」里 Q-P-03 挑实例同一个判法（ask-bank.mjs lifeGapNext）；点了进的是聊聊，所以开关 MEMORY_ASK_V2 不是 on 时不出，
 * 暂停记忆时不出。percent 给了就用它（概览上那张卡画的是 core_slots 的百分比，两边对得上）。
 */
export function cardLifeGap(userId, { percent = null, now = new Date(), env = process.env } = {}) {
  if (!askV2On(env)) return null;
  const settings = settingsOf(userId);
  if (pausedOf(settings)) return null;
  const pct = Number.isFinite(percent) ? percent : percentOf(userId, getProfile(userId));
  if (!(pct >= KNOWN_PERCENT)) return null;   // 先挡掉，不用为「懂你」以下的人读时期和碎片
  try { return lifeGapNext({ deep: deepOf(userId, now), ledger: settings[ASK_LEDGER_KEY], percent: pct, now }); } catch { return null; }
}

/** 对话里这一轮还能不能顺带问：暂停记忆、「对话里顺带问我」关了、额度用完（§5.5）都不能。 */
export function chatAskAllowed(userId, opts = {}) {
  return chatAskBlocker(userId, opts) === null;
}

/**
 * 这一轮对话里为什么不顺带问（§5.5）；能问回 null。按先后：暂停记忆 / 关了「对话里顺带问我」→ 额度（每段 ≤ 1、每天 ≤ 1、每周 ≤ 3）
 * → 连续三次没接话停 14 天 → 这一轮的情形（深究档、心情不好、刚纠正过、头三段对话）。text / mode 是这一轮的话和档位。
 */
export function chatAskBlocker(userId, { conv = null, now = new Date(), text = '', mode = null } = {}) {
  const settings = settingsOf(userId);
  if (pausedOf(settings)) return 'paused';
  if (settings?.memory_settings?.ask_in_chat === false) return 'off';
  const raw = settings[ASK_LEDGER_KEY];
  if (!chatQuotaLeft(raw, { conv, tz: accountTimezone(settings), now })) return 'quota';
  if (ignoredStreakActive(raw, now)) return 'ignored_streak';
  let percent = 100;
  try { percent = percentOf(userId, getProfile(userId)); } catch { percent = 100; }
  return chatSkipReason({ text, mode, percent, seen: readLedger(raw).seen, conv });
}

/** 你这一句是在说「别问了」吗：要最近 7 天里对话里真问过（不然「别问了，我不想说」多半说的是别的事）。 */
export function wantsStopAsking(userId, text, now = new Date()) {
  if (!STOP_ASKING_RE.test(String(text ?? ''))) return false;
  const settings = settingsOf(userId);
  if (settings?.memory_settings?.ask_in_chat === false) return false;
  return readLedger(settings[ASK_LEDGER_KEY]).entries.some((e) => e.where === 'chat' && e.result === 'asked' && now.getTime() - Date.parse(e.at) < 7 * 86_400_000);
}

/** 关掉对话里顺带一问（设置里「对话里顺带问我」那个开关，能再开）。记一笔 stopped。 */
export function stopChatAsks(userId, { conv = null, now = new Date() } = {}) {
  try {
    const store = Store();
    const ms = store.getSettings(userId)?.memory_settings;
    store.updateSettings(userId, { memory_settings: { ...(ms && typeof ms === 'object' ? ms : {}), ask_in_chat: false } });
  } catch { return false; }
  recordAsk(userId, { q: 'chat', where: 'chat', result: 'stopped', conv }, now);
  return true;
}

/**
 * 回合后每一轮都跑（开关开着时）：上一轮在这段对话里问过的那一题，你这一句接了没有（replied / ignored）；
 * 头三段对话还没记满时记下这一段。都不用记就什么也不写。
 */
export function settleChatTurn(userId, { conv = null, text = '', now = new Date() } = {}) {
  if (!conv || pausedOf(settingsOf(userId))) return null;
  try {
    const store = Store();
    let raw = store.getSettings(userId)?.[ASK_LEDGER_KEY];
    let changed = false;
    const pending = pendingChatAsk(raw, conv);
    if (pending) {
      const result = repliedTo(pending.q, text) ? 'replied' : 'ignored';
      raw = appendLedger(raw, { q: pending.q, where: pending.where, result, conv }, now);
      Metrics.incr(`memory_ask{where="${pending.where}",result="${result}"}`);
      changed = true;
    }
    const seen = markSeen(raw, conv);
    if (seen) { raw = seen; changed = true; }
    if (changed) store.updateSettings(userId, { [ASK_LEDGER_KEY]: raw });
    return pending ? pending.q : null;
  } catch {
    return null;
  }
}

/** 对话里顺带一问：不能问或没有合适的题时回 null。 */
export function chatAskFor(userId, { conv = null, topic = '', lang = null, now = new Date(), mode = null } = {}) {
  if (!chatAskAllowed(userId, { conv, now, text: topic, mode })) return null;
  return nextAsk(userId, { where: 'chat', topic, lang, now });
}

/** 对话里问过的图鉴补缺（题号 entity:…）：14 天里不再问同一格，换下一格。 */
export function gapAskedRecently(userId, q, now = new Date()) {
  return askedWithin(settingsOf(userId)[ASK_LEDGER_KEY], q, 14, now);
}

/**
 * 回合后：模型真问了才记一笔 asked，回 true。题库里的题看它的关键词；图鉴补缺（题号 entity:…）看问句里有没有那张卡的名字。
 */
export function settleChatAsk(userId, { q, name = null, conv = null, text: reply = '', now = new Date() } = {}) {
  const item = askById(q);
  const asked = item ? askedInReply(item, reply) : Boolean(name) && askedAboutName(name, reply);
  if (!asked) return false;
  recordAsk(userId, { q: String(q), where: 'chat', result: 'asked', conv }, now);
  return true;
}

const PLACE_KINDS = ['stage', 'work', 'school'];
function cityAndSince(value) {
  if (value && typeof value === 'object') return { label: text(value.city ?? value.label ?? value.name, 60), since: value.since ?? value.from ?? null, kind: value.kind };
  return { label: text(value, 60), since: null, kind: null };
}
function familyList(value) {
  // 只按明确的分隔符拆：不拆裸的「和」——「和子」「佐藤和子」这样的名字里就有它
  const list = Array.isArray(value) ? value : String(value ?? '').split(/[、,，;；/&]|\s+and\s+/i);
  return list.map((x) => (typeof x === 'string' ? { name: text(x, 40) } : { ...x, name: text(x?.name, 40) })).filter((x) => x.name).slice(0, 20);
}

/** 把一个值写到这一题的去处，回 { field, value, period_id? }。值不合规矩抛 bad_*（与画像里的写法同一套校验）。 */
function writeAnswer(userId, item, value, grade, { ref = null, lang = 'zh', now = new Date() } = {}) {
  const opts = { actor: 'user', basicsGrade: grade };
  const basics = (patch) => updateProfile(userId, { core_identity: { basics: patch } }, opts).core_identity.basics;
  // 一串认（Q-P-01 / Q-P-02）：那几段草稿都成确认过的时期——和画像 › 一生里一段段认同一条路（savePeriod 带 from_draft）
  if (item.list) {
    const rows = Array.isArray(value) ? value.filter((r) => r && item.list.kinds.includes(r.kind) && text(r.label, 60) && r.start?.value) : [];
    if (!rows.length) throw err('bad_value');
    const saved = rows.map((r) => savePeriod(userId, { kind: r.kind, label: r.label, start: r.start, ...(r.end ? { end: r.end } : {}), ...(r.place ? { place: r.place } : {}), ...(r.id ? { from_draft: r.id } : {}) }));
    return { field: 'periods', value: saved.map((p) => p?.label).filter(Boolean), count: saved.length };
  }
  switch (item.target) {
    case 'basics.call_me': {
      const v = text(value, 30);
      if (!v) throw err('bad_value');
      return { field: 'call_me', value: basics({ call_me: v }).call_me };
    }
    case 'basics.birth': {
      const v = text(value && typeof value === 'object' ? value.value : value, 7);
      if (!v) throw err('bad_value');
      return { field: 'birth', value: basics({ birth: v }).birth?.value ?? null };
    }
    case 'basics.hometown': {
      const o = value && typeof value === 'object' ? value : { hometown: value };
      const patch = {};
      if (text(o.birthplace, 60)) patch.birthplace = text(o.birthplace, 60);
      if (text(o.hometown, 60)) patch.hometown = text(o.hometown, 60);
      if (!Object.keys(patch).length) throw err('bad_value');
      const b = basics(patch);
      return { field: patch.hometown ? 'hometown' : 'birthplace', value: (patch.hometown ? b.hometown : b.birthplace)?.name ?? null };
    }
    case 'basics.family': {
      const list = familyList(value);
      if (!list.length) throw err('bad_value');
      return { field: 'family', value: basics({ family: list }).family.map((x) => x.name) };
    }
    case 'period.residence': {
      const { label, since } = cityAndSince(value);
      if (!label) throw err('bad_value');
      if (since) {
        const p = savePeriod(userId, { kind: 'residence', label, start: String(since), place: { name: label } });
        return { field: 'residence', value: label, period_id: p?.id ?? null };
      }
      updateProfile(userId, { core_identity: { location: label } }, opts);
      return { field: 'location', value: label };
    }
    case 'period.stage': {
      const { label, since, kind } = cityAndSince(value);
      if (!label) throw err('bad_value');
      if (since) {
        const p = savePeriod(userId, { kind: PLACE_KINDS.includes(kind) ? kind : 'stage', label, start: String(since) });
        return { field: 'stage', value: label, period_id: p?.id ?? null };
      }
      updateProfile(userId, { core_identity: { profession: label } }, opts);
      return { field: 'profession', value: label };
    }
    // 深度档 3（聊聊里问的，§5.2）：你自己写的一句，接在原来的后面（不覆盖）
    case 'experience.turning_point': {
      const v = text(value, 300);
      if (!v) throw err('bad_value');
      const events = getProfile(userId)?.semantic_memory?.milestone_events;
      const next = [...(Array.isArray(events) ? events : []), { event: v, impact: null, ts: new Date().toISOString(), tags: ['self_answered', 'turning_point'] }];
      updateProfile(userId, { semantic_memory: { milestone_events: next } }, opts);
      return { field: 'turning_point', value: v };
    }
    case 'values.non_negotiables': {
      const v = text(value, 120);
      if (!v) throw err('bad_value');
      const cur = getProfile(userId)?.core_identity?.values?.non_negotiables;
      const list = Array.isArray(cur) ? cur : [];
      if (!list.includes(v)) updateProfile(userId, { core_identity: { values: { non_negotiables: [...list, v].slice(-10) } } }, opts);
      return { field: 'non_negotiables', value: v };
    }
    case 'vision.north_star': {
      const v = text(value, 200);
      if (!v) throw err('bad_value');
      updateProfile(userId, { core_identity: { vision: { north_star: v } } }, opts);
      return { field: 'north_star', value: v };
    }
    // Q-P-03 空着的几年：你说的那句记成一条带起止年的碎片（本人写的）。打字答的也在这里记——
    // 这一轮回合后的抽取把近 30 天的碎片当「已经记录在案」交给模型（capture.mjs buildKnownItems），不会再抽一遍
    case 'periods.gap': {
      const g = instanceFor(item, ref);
      if (!g) throw err('unknown_question');
      const v = text(value, 500);
      if (!v) throw err('bad_value');
      const { episode } = captureMemory({
        store: Store(), userId, type: 'important_info', contentRaw: v, source: 'text', writeOrigin: 'manual',
        tags: ['self_answered', 'gap_years'],
        eventTime: { value: String(g.from), precision: 'year', end: { value: String(g.to), precision: 'year' } },
      });
      return { field: 'gap_years', value: gapSpan(g.from, g.to, lang), episode_id: episode?.id ?? null };
    }
    // Q-P-04 怎么认识的：句子里认出年份（取最早的那个）就写进卡的「从哪天起」和关系的起点（都还空着才写）；
    // 那句话除了年份还有内容，就记成一条挂在这张卡上的碎片（带那一年）
    case 'people.met': {
      const store = Store();
      const card = (store.listEntities(userId) || []).find((e) => e?.id === ref && e.entity_type === 'person');
      if (!card) throw err('unknown_question');
      const v = text(value, 500);
      if (!v) throw err('bad_value');
      const years = [...v.matchAll(/(?<!\d)((?:19|20)\d{2})(?!\d)/g)].map((m) => Number(m[1])).filter((y) => y >= 1900 && y <= now.getUTCFullYear());
      const year = years.length ? String(Math.min(...years)) : null;
      if (year) {
        const patch = {};
        if (!card.span?.from) patch.span = { ...(card.span && typeof card.span === 'object' ? card.span : {}), from: year };
        const rel = text(card.relation || card.role, 30);
        if (rel && !(Array.isArray(card.relations) && card.relations.length)) patch.relations = [{ relation: rel, from: year }];
        if (Object.keys(patch).length) store.upsertEntity(userId, { id: card.id, ...patch });
      }
      const story = v.replace(/(?<!\d)(?:19|20)\d{2}(?!\d)\s*年?/g, '').replace(/[\s\p{P}]+/gu, '');
      let episodeId = null;
      if (story.length >= 4) {
        const { episode } = captureMemory({
          store, userId, type: 'relationship_event', contentRaw: v, source: 'text', writeOrigin: 'manual',
          tags: ['self_answered', 'how_met'], entityIds: [card.id],
          ...(year ? { eventTime: { value: year, precision: 'year' } } : {}),
        });
        episodeId = episode?.id ?? null;
      }
      if (!year && !episodeId) throw err('bad_value');
      return { field: 'how_met', value: year ? `${card.name} · ${year}` : card.name, entity_id: card.id, ...(year ? { year } : {}), episode_id: episodeId };
    }
    // Q-M-01 一生分几章：按规则拆成章名，整份存进画像（一生视图顶上用你的叫法）；拆不出两章回 bad_value
    case 'life.chapters': {
      const chapters = splitChapters(text(value, 600), { nowYear: now.getUTCFullYear() });
      if (!chapters) throw err('bad_value');
      return { field: 'chapters', value: saveChapters(userId, chapters).map((c) => c.name) };
    }
    default:
      throw err('unknown_question');
  }
}

export const ANSWER_ACTIONS = Object.freeze(['confirm', 'answer', 'deny', 'skip']);

/**
 * 你在卡上答了一题。action：confirm＝认预填（预填由服务端重算，不信客户端给的值；「选一个」的题带 option＝第几个候选）、
 * answer＝自己填 value、deny＝预填不对 / 都不是（不写，180 天不再拿它问）、skip＝跳过（不写，跳过两次就退让）。
 * 回 { ok, id, result, wrote: { field, value, period_id? } | null, next }，next 是同一入口的下一题（没有为 null）。
 */
export function answerAsk(userId, id, { action, value, option = null, where = 'card', conv = null, lang = null, now = new Date(), by = null } = {}) {
  const item = askById(id);
  if (!item) throw err('unknown_question');
  // 按实例问的题（Q-P-03@2011-2013、Q-P-04@<卡 id>）：题号要带着实例，账按这一个记
  const { ref } = splitAskId(id);
  if (item.instance && !ref) throw err('unknown_question');
  const qid = item.instance ? `${item.id}@${ref}` : item.id;
  const L = langOfKey(normalizeLang(lang || settingsOf(userId).language));
  if (!ANSWER_ACTIONS.includes(action)) throw err('bad_action');
  const at = ASK_WHERE.includes(where) ? where : 'card';
  // 回复下面那张小卡上答的（where 'chat'）：记在那段对话名下，问过的那一题就此收尾（pendingChatAsk）
  const inConv = CHAT_WHERES.includes(at) && typeof conv === 'string' && conv.trim() ? conv.trim().slice(0, 120) : null;
  if (pausedOf(settingsOf(userId))) throw err('memory_paused');
  let wrote = null; let result;
  if (action === 'skip') result = 'skipped';
  else if (action === 'deny') result = 'denied';
  else if (action === 'confirm') {
    const prefill = prefillFor(item, getProfile(userId), { nowYear: now.getUTCFullYear(), guesses: guessesFor(userId, { now }), drafts: item.list ? draftsOf(userId) : null, lang });
    if (!prefill) throw err('nothing_to_confirm');
    // 推测来的按编号认（问的时候是「认一下」也好、「选一个」也好，画像里那一栏也好，编号都是同一份候选的）
    const i = option == null ? 0 : Number(option);
    const chosen = prefill.options ? prefill.options[i] : i === 0 ? prefill : null;
    if (!chosen || !Number.isInteger(i)) throw err('bad_option');
    wrote = writeAnswer(userId, item, chosen.value, 'self_confirmed', { ref, lang: L, now });
    result = 'confirmed';
  } else {
    wrote = writeAnswer(userId, item, value, 'self_written', { ref, lang: L, now });
    result = 'answered';
  }
  forgetGuesses(userId);
  // 存下的推测（P1b）：这一项还开着的那条跟着记下怎么了（认了 / 改了 / 不对）
  if (result === 'confirmed' || result === 'answered' || result === 'denied') {
    try { settleStoredGuess(userId, item.target, result === 'confirmed' ? 'confirmed' : result === 'answered' ? 'corrected' : 'rejected', { now }); } catch { /* 记不上不挡答题 */ }
  }
  recordAsk(userId, { q: qid, where: at, result, conv: inConv, by: by === 'typed' ? 'typed' : null }, now);
  return { ok: true, id: qid, result, wrote, next: nextAsk(userId, { where: at, lang, now }) };
}

/** 回复下面那张小卡挂多久：问过 7 天以后再打开那段对话，不再摆（你接一句话照样会收尾）。 */
const OPEN_CHAT_ASK_DAYS = 7;

/**
 * 回复下面那张小卡（§5.5 第 2 条、§10 第 2 条「是 · 改 · 跳过」）：这段对话里问过、还在等你答的那一题——
 * 模型真问了（记了 asked）、你还没接话、没在卡上答、7 天内。按现在的预填重新渲染（问法、候选和答题路由的编号是同一份），
 * 形状同首页简报里的 ask（只带显示字，不带值），多一个 target（客户端按它给「改」的输入框配提示、拆家里有谁）。图鉴补缺的题（entity:…）没有题库里的问法，不出卡；
 * 暂停记忆、这一项已经答过（比如你去画像里填了）也不出。GET /v1/memory/asks/pending。
 */
export function openChatAsk(userId, { conv = null, lang = null, now = new Date() } = {}) {
  if (typeof conv !== 'string' || !conv.trim()) return null;
  const settings = settingsOf(userId);
  if (pausedOf(settings)) return null;
  const pending = pendingChatAsk(settings[ASK_LEDGER_KEY], conv.trim());
  if (!pending || !(now.getTime() - Date.parse(pending.at) < OPEN_CHAT_ASK_DAYS * 86_400_000)) return null;
  const item = askById(pending.q);
  if (!item) return null;
  const profile = getProfile(userId);
  if (isAnswered(item, profile)) return null;
  // 按实例问的：找回问的那一个（人还在、还没写上从哪年认识；空白按年份认），答过的不再摆
  let inst = null;
  if (item.instance) {
    if (readLedger(settings[ASK_LEDGER_KEY]).answered[pending.q]) return null;
    inst = instanceFor(item, splitAskId(pending.q).ref, { people: peopleFor(entitiesOf(userId)) });
    if (!inst) return null;
  }
  const prefill = item.instance || prefillDenied(item, settings[ASK_LEDGER_KEY], now)
    ? null
    : prefillFor(item, profile, { nowYear: now.getUTCFullYear(), guesses: guessesFor(userId, { now, settings }), drafts: item.list ? draftsOf(userId) : null, lang: normalizeLang(lang || settings.language) });
  const a = renderAsk(item, { prefill, lang: normalizeLang(lang || settings.language), inst });
  const talk = pending.where === 'talk' ? readLedger(settings[ASK_LEDGER_KEY]).talk : null;
  // 第几题只在「聊聊」还是这段对话的那一段时带：在别的对话里新开了一段（startTalk 换掉了这一段），账上的 n 是新那一段的数
  const ownTalk = talk && talk.conv === conv.trim() && !talk.done;
  return {
    id: a.id, target: a.target, form: a.form, text: a.text, purpose: a.purpose,
    // 「聊聊」里问的：卡上答的记回 talk，带上第几题（§5.4 F）
    ...(pending.where === 'talk' ? { where: 'talk', ...(ownTalk ? { step: { k: Number(talk.n) || 1, max: ASK_LIMITS.talk_max } } : {}) } : {}),
    ...(a.prefill?.display ? { prefill: { display: a.prefill.display } } : {}),
    ...(a.form === 'choose' && Array.isArray(a.options) ? { options: a.options.map((o) => ({ display: o.display })) } : {}),
    // 一串认：那几段（只给显示字）和这一题写到哪一项的名字（回执用）
    ...(a.form === 'list' && Array.isArray(a.list) ? { list: a.list.map((x) => ({ display: x.display })), label: a.label } : {}),
    // 写进一生 / 图鉴的那几题（空着的几年、怎么认识的、一生分几章）：回执用这一项的名字
    ...(a.form !== 'list' && a.label ? { label: a.label } : {}),
    asked_at: pending.at,
  };
}

/** 打字答下的那一行回执挂多久（§5.5 第 4 条「在回复下给一行回执」）。 */
const NOTED_MINUTES = 30;

/**
 * 上一轮问的那一题，你这一句直接打字答了（§5.5 第 4 条）：认得出就按题号写（本人答的，入口照旧 chat / talk，账上多记 by typed），
 * 回 { id, label, value }；没在等的题、这一句没接这一题、认不准（交给抽取）、暂停记忆都回 null。每一轮开头调一次（chatAskProbe）。
 */
export function takeTypedAnswer(userId, { conv = null, text = '', lang = null, now = new Date() } = {}) {
  if (typeof conv !== 'string' || !conv.trim()) return null;
  try {
    const settings = settingsOf(userId);
    if (pausedOf(settings)) return null;
    const raw = settings[ASK_LEDGER_KEY];
    const pending = pendingChatAsk(raw, conv.trim());
    if (!pending || !(now.getTime() - Date.parse(pending.at) < OPEN_CHAT_ASK_DAYS * 86_400_000)) return null;
    const item = askById(pending.q);
    if (!item) return null;
    const talk = pending.where === 'talk';
    if (!talk && !repliedTo(item.id, text)) return null;
    const profile = getProfile(userId);
    if (isAnswered(item, profile)) return null;
    const nowYear = now.getUTCFullYear();
    const prefill = prefillDenied(item, raw, now) ? null : prefillFor(item, profile, { nowYear, guesses: guessesFor(userId, { now, settings }), drafts: item.list ? draftsOf(userId) : null });
    const parsed = parseTypedAnswer(item, text, { prefill, talk, nowYear });
    if (!parsed) return null;
    const r = answerAsk(userId, pending.q, { ...parsed, where: pending.where, conv: conv.trim(), lang, now, by: 'typed' });
    const L = langOfKey(normalizeLang(lang || settings.language));
    const value = answeredValue(item, getProfile(userId), L, { id: r.id, ledger: settingsOf(userId)[ASK_LEDGER_KEY], entities: entitiesOf(userId) });
    return { id: r.id, label: item.label?.[L] ?? item.id, value };
  } catch {
    return null;
  }
}

/**
 * 回复下面那一行「记下了」（GET /v1/memory/asks/pending 的 noted）：这段对话最近一笔是打字答下的、30 分钟内、那一项现在还记着。
 * 回 { id, target, label, value } 或 null。
 */
export function notedChatAsk(userId, { conv = null, lang = null, now = new Date() } = {}) {
  if (typeof conv !== 'string' || !conv.trim()) return null;
  const settings = settingsOf(userId);
  if (pausedOf(settings)) return null;
  const mine = readLedger(settings[ASK_LEDGER_KEY]).entries.filter((e) => CHAT_WHERES.includes(e.where) && e.conv === conv.trim());
  const last = mine[mine.length - 1];
  if (!last || last.by !== 'typed' || !['answered', 'confirmed'].includes(last.result)) return null;
  if (!(now.getTime() - Date.parse(last.at) < NOTED_MINUTES * 60_000)) return null;
  const item = askById(last.q);
  if (!item) return null;
  const L = langOfKey(normalizeLang(lang || settings.language));
  const value = answeredValue(item, getProfile(userId), L, { id: last.q, ledger: settings[ASK_LEDGER_KEY], entities: item.instance ? entitiesOf(userId) : null });
  return value ? { id: last.q, target: item.target, label: item.label?.[L] ?? item.id, value } : null;
}

// ── 对话里顺带一问的一整轮（新组合根的上下文块 / 回合后钩子，和生产走的旧 conversation.service 共用这两个）────────
/**
 * 这一轮对话要不要带一题、带哪一题（§5.5）：先看「别问了」（问过才当真）→ 能不能问（额度、连续没接话、这一轮的情形）
 * → 题库挑一题 → 题库没有合适的退回图鉴补缺（同一格 14 天不重问）。回 { section, guard } 或 null；guard 交回合后 settleChatProbe。
 * mode：{ model }，深究档是 'deep'。
 */
export function chatAskProbe(userId, { conv = null, text = '', lang = null, mode = null, now = new Date() } = {}) {
  // 上一轮问的那一题你这一句打字答了：先按题号写下，这一轮告诉模型记下了、别再问（§5.5 第 4 条）
  const noted = takeTypedAnswer(userId, { conv, text, lang, now });
  const probe = askProbeFor(userId, { conv, text, lang, mode, now });
  if (!noted) return probe;
  const note = notedSectionText(noted);
  return probe ? { ...probe, section: `${note}\n\n${probe.section}` } : { section: note, guard: null };
}

function askProbeFor(userId, { conv = null, text = '', lang = null, mode = null, now = new Date() } = {}) {
  try {
    // 「聊聊」（§5.4 F）：你自己要聊的一段，先于顺带一问——不占它的额度，不受头三段对话和「对话里顺带问我」管
    const talk = talkProbe(userId, { conv, text, lang, now });
    if (talk !== undefined) return talk;
    if (wantsStopAsking(userId, text, now)) return { section: askStopSectionText(), guard: { v2: true, stop: true } };
    if (!chatAskAllowed(userId, { conv, now, text, mode })) return null;
    const ask = nextAsk(userId, { where: 'chat', topic: text, lang, now });
    if (ask) return { section: askSectionText(ask, { basis: guessBasis(userId, ask, now) }), guard: { v2: true, q: ask.id } };
    const store = Store();
    const gap = getEntityFillGaps(store, userId, { limit: 5 }).find((g) => !gapAskedRecently(userId, g.id, now));
    if (!gap) return null;
    let name = null;
    try { name = store.listEntities(userId).find((e) => e.id === gap.entity_id)?.name || null; } catch { name = null; }
    if (!name) return null;
    return { section: askSectionText({ label: gap.label, hint: gap.hint }), guard: { v2: true, q: gap.id, name } };
  } catch {
    return null;
  }
}

/**
 * 一轮正常走完以后（§5.5 第 3 条）：先记上一轮问的那一题你这一句接了没有（和头三段对话），再看这一轮——
 * 说了「别问了」就关掉对话里顺带一问，带了题就看回复末尾真问了没有。guard 是 chatAskProbe 交出来的那个（没带题时为 null）。
 */
export function settleChatProbe(userId, { guard = null, conv = null, userText = '', replyText = '', now = new Date() } = {}) {
  settleChatTurn(userId, { conv, text: userText, now });
  if (!guard?.v2) return;
  if (guard.talk) settleTalk(userId, { guard, conv, replyText, now });
  else if (guard.stop) stopChatAsks(userId, { conv, now });
  else settleChatAsk(userId, { q: guard.q, name: guard.name || null, conv, text: replyText, now });
}

// ── 「聊聊」一段（§5.4 F、§10 第 8 条）──────────────────────────────────────────
/**
 * 这一轮是不是「聊聊」的一轮：是就回 { section, guard }（或 null＝这一轮先不问），不是回 undefined（交回顺带一问那一路）。
 * 开头：你说「聊聊我自己 / 我想补全画像…」；还在聊：同一段对话、没收尾、12 小时内有过动静。
 * 每轮一题（服务端挑：题库、深度档放宽一档、这一段问过的不再问），问满 5 题、你说「先到这 / 够了 / 别问了」、没题可问就收尾。
 * 回复里真问了才算一题（回合后 settleTalk 看回复末尾的问句）。暂停记忆时什么都不做。
 */
function talkProbe(userId, { conv = null, text = '', lang = null, now = new Date() } = {}) {
  if (!conv) return undefined;
  const settings = settingsOf(userId);
  if (pausedOf(settings)) return undefined;
  const raw = settings[ASK_LEDGER_KEY];
  const talk = activeTalk(raw, conv, now);
  const said = String(text ?? '');
  if (talk) {
    if (TALK_END_RE.test(said) || STOP_ASKING_RE.test(said)) return { section: talkEndSectionText('stopped'), guard: { v2: true, talk: 'end' } };
    if ((Number(talk.n) || 0) >= ASK_LIMITS.talk_max) return { section: talkEndSectionText('limit', { prev: cardAnswered(userId, raw, conv, lang) }), guard: { v2: true, talk: 'end' } };
    if (LOW_MOOD_RE.test(said)) return { section: talkHoldSectionText(), guard: null };
    const ask = nextAsk(userId, { where: 'talk', topic: said, lang, now, exclude: talkAskedIds(raw, conv) });
    if (!ask) return { section: talkEndSectionText('none', { prev: cardAnswered(userId, raw, conv, lang) }), guard: { v2: true, talk: 'end' } };
    return { section: talkSectionText(ask, { k: (Number(talk.n) || 0) + 1, prev: cardAnswered(userId, raw, conv, lang), basis: guessBasis(userId, ask, now) }), guard: { v2: true, talk: 'ask', q: ask.id } };
  }
  if (!TALK_START_RE.test(said)) return undefined;
  // 从熟悉度卡的「2003–2006 年空着」点进来的（§6 第 4 条）：那句话里带着那一段，先问那一段（还开着才问，不然照常挑）
  const gapRef = gapRefIn(said);
  // 从空界面那道题点进来的，那句话里带着题目原文：先问那一题
  const named = ASK_BANK.find((item) => Object.values(item.open).some((t) => said.includes(t)) || Object.values(item.confirm).some((t) => !t.includes('{') && said.includes(t)));
  const ask = (gapRef && nextAsk(userId, { where: 'talk', topic: said, lang, now, focus: `Q-P-03@${gapRef}` }))
    || (named && nextAsk(userId, { where: 'talk', topic: said, lang, now, exclude: ASK_BANK.filter((x) => x.id !== named.id).map((x) => x.id) }))
    || nextAsk(userId, { where: 'talk', topic: said, lang, now });
  if (!ask) return { section: talkEmptySectionText(), guard: null };
  return { section: talkSectionText(ask, { k: 1, start: true, basis: guessBasis(userId, ask, now) }), guard: { v2: true, talk: 'ask', q: ask.id, start: true } };
}

/**
 * 上一题是不是在卡上答的（认了 / 填了 / 跳过 / 不对）：是就回 { result, label, value }，给这一轮的「聊聊」那一段说一句，
 * 免得模型以为你没答、开口就说「那题先放一边」。打字答的不算（那一轮开头另有「刚记下的一项」）。
 */
function cardAnswered(userId, raw, conv, lang) {
  const mine = readLedger(raw).entries.filter((e) => e.where === 'talk' && e.conv === String(conv));
  const last = mine[mine.length - 1];
  if (!last || last.by === 'typed' || !['answered', 'confirmed', 'skipped', 'denied'].includes(last.result)) return null;
  const item = askById(last.q);
  if (!item) return null;
  const L = langOfKey(normalizeLang(lang || settingsOf(userId).language));
  const value = ['answered', 'confirmed'].includes(last.result) ? answeredValue(item, withoutHiddenPeople(getProfile(userId), hiddenPeople(cardsAndKept(userId))), L, { id: last.q, ledger: raw, entities: item.instance ? entitiesOf(userId) : null }) : null;
  return { result: last.result, label: item.label?.[L] ?? item.id, value };
}

/** 「聊聊」这一轮走完以后：开头那一轮记下这一段；问了（回复末尾的问句里真有这一题）记一笔、第几题 + 1；收尾那一轮记收尾。 */
function settleTalk(userId, { guard, conv = null, replyText = '', now = new Date() } = {}) {
  if (!conv) return;
  try {
    const store = Store();
    let raw = store.getSettings(userId)?.[ASK_LEDGER_KEY];
    if (guard.talk === 'end') {
      if (activeTalk(raw, conv, now)) store.updateSettings(userId, { [ASK_LEDGER_KEY]: endTalk(raw, now) });
      return;
    }
    if (guard.start) raw = startTalk(raw, conv, now);
    const item = askById(guard.q);
    if (item && askedInReply(item, replyText) && activeTalk(raw, conv, now)) {
      // 按实例问的题记带实例的题号（guard.q 就是）
      raw = bumpTalk(appendLedger(raw, { q: item.instance ? String(guard.q) : item.id, where: 'talk', result: 'asked', conv }, now), now);
      Metrics.incr('memory_ask{where="talk",result="asked"}');
    }
    store.updateSettings(userId, { [ASK_LEDGER_KEY]: raw });
  } catch { /* 账写不进去不该挡住这一轮 */ }
}

/**
 * 「聊聊」那一段的样子（回复下面：聊的时候小卡上带「第几题」，收尾以后一张「这次聊到的」）：不是这段对话的、
 * 收尾超过一天的回 null。items＝问过的每一题现在记成什么（value 为 null＝还没记下），label 是画像里那一行的名字。
 */
export function talkSummary(userId, { conv = null, lang = null, now = new Date() } = {}) {
  if (typeof conv !== 'string' || !conv.trim()) return null;
  const settings = settingsOf(userId);
  if (pausedOf(settings)) return null;
  const raw = settings[ASK_LEDGER_KEY];
  const led = readLedger(raw);
  const t = led.talk;
  if (!t || t.conv !== conv.trim()) return null;
  const last = Date.parse(t.done || t.at);
  if (t.done ? now.getTime() - last > ASK_LIMITS.talk_receipt_hours * 3_600_000 : !activeTalk(raw, conv.trim(), now)) return null;
  const L = langOfKey(normalizeLang(lang || settings.language));
  const profile = getProfile(userId);
  let entities = null;
  const items = talkAskedIds(raw, conv.trim()).map((id) => ({ id, item: askById(id) })).filter((x) => x.item)
    .map(({ id, item }) => {
      if (item.instance && !entities) entities = entitiesOf(userId);
      return { id, target: item.target, label: item.label?.[L] ?? item.id, value: answeredValue(item, profile, L, { id, ledger: raw, entities }) };
    });
  return { n: Number(t.n) || 0, max: ASK_LIMITS.talk_max, done: Boolean(t.done), items };
}

/** 问答账（给测试与「量什么」§8 用）。 */
export function askLedgerOf(userId) {
  return readLedger(settingsOf(userId)[ASK_LEDGER_KEY]);
}
