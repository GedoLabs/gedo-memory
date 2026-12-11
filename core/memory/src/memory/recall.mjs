// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (c) 2026 GEDO PTE. LTD.
/**
 * 「按一句话找记忆」的唯一实现。
 *
 * 两类调用方，同一条检索链：
 *   · 外部 AI —— `mcp/memory-reads.mjs` `searchMemories`：传 `visible` 谓词按连接的共享范围挡，
 *     再自己做脱敏与 GMP 塑形；
 *   · 你自己的 AI —— 下面的 `recallOwnEpisodes` / `searchOwnEpisodes` / `recentOwnEpisodes`：
 *     对话里的 `search_memory` / `show_memory_list`、规划、出行判断、生命之树、注入兜底。
 *
 * 为什么必须走这里，而不是 `store.searchMemory`：那个函数读的是旧层 `memoryItems`，
 * 它**不认** `ai_excluded`（标记只打在 episode 上）、**不认** superseded（改正文时旧版本的
 * item 不删）、也看不到不经 `captureMemory` 写的 episode（`.gmp` 导入）。对话工具曾经
 * 一直走它——「AI 不可见」的记忆和改正前的旧说法都会被模型查出来，而同一时刻外部 AI
 * 走 MCP 拿到的反而是过滤正确的结果。
 *
 * 过滤的咽喉在 `listEpisodes` / `searchEpisodes` / `searchEpisodesByVector` 的默认参数：
 * `ai_excluded`、superseded、到期（`invalid_at`）一律不出。这里不传 `includeExcluded` /
 * `includeSuperseded`，以后也不该传——要看全量的是浏览面，不是 AI 读取路径。
 *
 * `pause_memory`：本人的三个入口直接返回空集（§6.1「零读取」）。MCP 那边自己判，
 * 因为它要回一句 notice 而不是空集。
 */

import { getMemoryStore } from './store/index.mjs';
import { isMemoryPaused } from './context-builder.mjs';
import { rankByTSS } from './tss.mjs';
import { reciprocalRankFusion } from './retrieval/rrf.mjs';
import { embedQuery } from './embedding.mjs';
import {
  rawLayerEnabled, searchRawByKeyword, searchRawByVector, scoreRawByVector,
  rawWindowMode, rawWindowRadius, searchRawPairsByKeyword, searchRawPairsByVector, scoreRawPairsByVector, expandRawWindows,
} from './raw-layer.mjs';
import { rerankCandidates, rerankEnabled } from './rerank.mjs';
import { searchRecordsByKeyword, searchRecordsByVector, scoreRecordsByVector } from './record-recall.mjs';
import { TSS_WEIGHTS, tierOfEpisode } from './types.mjs';
import { coldReadableFor } from './tiering.mjs';
import { parseTimeIntent, timeFit, timeProximityEnabled } from './time-intent.mjs';
import { keywordBoostConfig, extractQueryAnchors, liftByAnchors } from './keyword-boost.mjs';
import { relevanceConfig, relevanceCutoff, relevanceOn } from './relevance-cutoff.mjs';
import { Store } from '../lib/store.mjs';
import { accountTimezone } from '../lib/timezone.mjs';

// 不解构：HybridMemoryStore（MEMORY_STORE=pgvector）的 searchEpisodesByVector 要用 this（this.mode / this._searchPg），
// 解构出来调会抛，向量路就被 catch 静默吞掉、只剩关键词——此前 mcp/memory-reads.mjs 就是这么写的。
const memStore = getMemoryStore();

const ALWAYS = () => true;

/** 一次最多要几条（ASSESSMENT P3：AML 的 top_k=100 要撑得住，再大就是在翻库了）。 */
export const RECALL_MAX_LIMIT = 200;

/**
 * 候选池随 limit 联动（ASSESSMENT P3）。此前写死：关键词扫最近 500 条、取 60；向量取 80；
 * RRF 留 60——要 top 100 时，排序之前候选就只剩 60 条，更早的事关键词路根本看不见。
 * 缺省 limit（8）下四个数与此前逐一相同。
 */
export function recallPoolSizes(limit) {
  return {
    pool: Math.max(500, limit * 10),
    keyword: Math.max(60, limit * 2),
    vector: Math.max(80, limit * 2),
    fused: Math.max(60, limit * 2),
  };
}

const store = Store();

/** 用户的账号时区（问句里「上周二」按他那里的日历算）。拿不到就 UTC。 */
function userTimezone(userId) {
  try { return accountTimezone(store.getSettings(userId)); } catch { return 'UTC'; }
}

/** 图鉴（实体名单）：专名加权的名字从这里来（keyword-boost.mjs）。读不到就当没有。 */
function userEntities(userId) {
  try { return store.listEntities(userId) || []; } catch { return []; }
}

function clampLimit(limit) {
  const n = Math.floor(Number(limit));
  if (!Number.isFinite(n) || n < 1) return 8;
  return Math.min(RECALL_MAX_LIMIT, n);
}

/**
 * 检索路（ASSESSMENT §6.5）：
 *   episodes —— 情节碎片（抽取 + 复盘落下的），一直以来唯一的一路；
 *   raw      —— 原文兜底层（raw-layer.mjs，开关 MEMORY_RAW_LAYER），用户轮权重 0.7、助手轮 0.5；
 *   records  —— 生活记录（record-recall.mjs），关键词 + 向量，权重 0.8。
 * 缺省三路全开——只有评测 harness 与将来的调用方走缺省；现有调用方（对话工具、MCP）都显式只开 episodes。
 */
export const RECALL_ROUTES = ['episodes', 'raw', 'records'];
/** 原文层两种角色在 RRF 里的权重：正式碎片优先，原文兜底；助手说的话再低一档。 */
export const RAW_USER_WEIGHT = 0.7;
export const RAW_ASSISTANT_WEIGHT = 0.5;
/** 记录路权重：与碎片关键词路同档——记录是确认过的结构化事实，但它的渲染行比碎片短、更容易字面误撞。 */
export const RECORDS_WEIGHT = 0.8;

function envNumber(env, name, dflt) {
  const raw = String(env[name] ?? '').trim();
  const n = raw === '' ? NaN : Number(raw);
  return Number.isFinite(n) && n >= 0 ? n : dflt;
}

/**
 * 各路在 RRF 里的权重（MEMPALACE §4 第 2 条：可配置，缺省与此前逐一相同）。评测要比别的取值时按臂设 env，
 * **不对着基准调**（开发集上调，留出集上报）。
 */
export function routeWeights(env = process.env) {
  return {
    // 时间路（MEMORY_TIME_PROXIMITY 开着、问句里认出了时间才有）：与 buildMemoryContext 的时间路同权
    time: envNumber(env, 'MEMORY_RRF_W_TIME', 0.7),
    episodeVector: envNumber(env, 'MEMORY_RRF_W_EPISODE_VECTOR', 1.0),
    episodeKeyword: envNumber(env, 'MEMORY_RRF_W_EPISODE_BM25', 0.8),
    rawUser: envNumber(env, 'MEMORY_RRF_W_RAW_USER', RAW_USER_WEIGHT),
    rawAssistant: envNumber(env, 'MEMORY_RRF_W_RAW_ASSISTANT', RAW_ASSISTANT_WEIGHT),
    records: envNumber(env, 'MEMORY_RRF_W_RECORDS', RECORDS_WEIGHT),
  };
}

const envOn = (v) => ['on', '1', 'true', 'yes'].includes(String(v ?? '').trim().toLowerCase());
const envOff = (v) => ['off', '0', 'false', 'no'].includes(String(v ?? '').trim().toLowerCase());

/**
 * 校准排序（MEMORY_RANK_CALIBRATION，**10-22 起缺省开**，`=off` 回到旧排序）。诊断：
 * 最终名次此前只由 TSS 定（RRF 只决定谁进候选），而 TSS 的 γ（重要度）/ δ（被用过几次）只有碎片有——
 * 自动收下的碎片重要度 0.75–0.9，原文 / 记录一律按 0.5 算，于是无关会话的碎片系统性压过证据原文；
 * 再加上「整串命中保底」并不检查整串命中，limit 100 时会把最多 33 条关键词碎片前置（10-21 已在两档一并修掉，见 recallEpisodes 末尾）。
 * 校准档两件事（各自可单关）：
 *   · MEMORY_RANK_NEUTRAL_PRIORS（缺省开）：打分时各类一视同仁——重要度按 0.5、被用次数按 0；
 *   · MEMORY_RANK_RRF_BLEND（缺省 0.5）：最终分 = (1 − w)·TSS + w·（RRF 分 / 本批最高 RRF 分），让「几路都找到它」算数。
 * 此前还有第三件 MEMORY_RANK_STRICT_EXACT（保底只收整句命中）；10-22 起保底两档同一条规则，这个开关不再有作用。
 * 缺省开的依据（evals/memory-bench/reports/dev-1022 FOLLOWUP §3 与复测报告）：同一份 Add 快照上只换读侧，开关全开时两个基准名次都更好、
 * 答题不降；开关全关时 LoCoMo 大幅变好、LongMemEval 完整层前 5 名丢 3 题（原文里助手的话路权 0.5）——复测在答题层面量它。
 */
export function rankCalibration(env = process.env) {
  return {
    on: !envOff(env.MEMORY_RANK_CALIBRATION),
    neutralPriors: !envOff(env.MEMORY_RANK_NEUTRAL_PRIORS),
    blend: Math.min(1, envNumber(env, 'MEMORY_RANK_RRF_BLEND', 0.5)),
  };
}

/**
 * 「查东西」（intentType 'lookup'，对话工具 search_memory / MCP memory_search / 记忆清单卡的缺省）按哪一档 TSS 权重打分。
 * `MEMORY_RANK_LOOKUP_PROFILE`：缺省 **factual**（语义 0.6、新近度 0.05）；`lookup` 回到旧的 lookup 档（新近度 0.25、半衰期 30 天）。
 *
 * 旧档的问题（dev-1022 FOLLOWUP §3）：本机嵌入的余弦多在 0.2–0.4，条目之间语义分差只有几个百分点，而一天前的条目比一年前的多拿约 0.24 分——
 * 新近度压过相关度：LoCoMo（一年跨度、最后提问）碎片前 5 名 92% 来自最后 3 个会话，any@5 只有 34%。换 factual 档 + 校准后
 * 32% / 85%（同一份快照，只换读侧）。用户在问记得的事，什么时候说的不该比说了什么更重要；新近度仍留 0.05 作并列时的次序。
 */
export function lookupProfile(env = process.env) {
  const v = String(env.MEMORY_RANK_LOOKUP_PROFILE || 'factual').trim().toLowerCase();
  return v === 'lookup' ? 'lookup' : 'factual';
}

/**
 * 带了可见性谓词（MCP 的共享范围）就只走 episodes：原文与记录没有共享范围的语义，谓词挡不住它们，
 * 宁可不给也不要从侧门漏出去。唯一的例外是外部读者**显式**给了 rawScope（它自己写进来的那几段会话，
 * 记忆即服务 §4.2）：原文路留着，但只在那几段对话里找，每一条再过 rawScope.visible。记录路照旧不给。
 */
function resolveRoutes(routes, visible, rawScope) {
  let list = Array.isArray(routes) ? routes.filter((r) => RECALL_ROUTES.includes(r)) : [...RECALL_ROUTES];
  if (visible !== ALWAYS) list = list.filter((r) => r === 'episodes' || (r === 'raw' && rawScopeOk(rawScope)));
  return new Set(list);
}

/** rawScope 必须带一个收口谓词才算数——光有 visible 不收口，等于把整个原文层交出去。 */
function rawScopeOk(rawScope) {
  return !!rawScope && typeof rawScope.allowConversation === 'function';
}

/**
 * TSS 语义项对**每个**融合后的候选都要有值（ASSESSMENT §8.1 P4a）。此前 `vector_score` 只在向量路捞到、
 * 且 RRF 恰好留下了带分那份的候选上才有，其余一律算 0——只被关键词路捞到的碎片、关键词列表排在
 * 向量列表前面的原文 / 记录都吃这个亏。查询向量与它们的向量都在手上，补一次余弦就公平了。
 * 补不到的（没向量 / 嵌入服务不在）照旧 0。
 * @returns {Promise<Map<string, number>>} 只含补上的那些
 */
async function backfillSimilarities(userId, emb, candidates) {
  const out = new Map();
  if (!emb) return out;
  const ids = { episode: [], raw: [], record: [] };
  for (const c of candidates) {
    if (typeof c.vector_score === 'number') continue;
    (c.kind === 'raw' ? ids.raw : c.kind === 'record' ? ids.record : ids.episode).push(c.id);
  }
  const merge = (m) => { for (const [k, v] of m || []) out.set(k, v); };
  if (ids.episode.length && typeof memStore.scoreEpisodesByVector === 'function') {
    try { merge(await memStore.scoreEpisodesByVector(userId, emb, ids.episode)); } catch { /* 补不到就记 0 */ }
  }
  const pairIds = ids.raw.filter((id) => String(id).startsWith('raw:pair:'));
  const msgIds = ids.raw.filter((id) => !String(id).startsWith('raw:pair:'));
  if (msgIds.length) { try { merge(scoreRawByVector(userId, emb, msgIds)); } catch { /* 同上 */ } }
  if (pairIds.length) { try { merge(scoreRawPairsByVector(userId, emb, pairIds)); } catch { /* 同上 */ } }
  if (ids.record.length) { try { merge(scoreRecordsByVector(userId, emb, ids.record)); } catch { /* 同上 */ } }
  return out;
}

/**
 * 多路（keyword + vector × episodes / raw / records）→ RRF 融合 → TSS 排序，外加整串命中保底。
 * embedding 失败非致命（本地服务可能未起），降级为纯 keyword。
 *
 * @param {string} userId
 * @param {string} query
 * @param {object} [opts]
 * @param {number} [opts.limit]      上限 RECALL_MAX_LIMIT；候选池随它放大（recallPoolSizes）
 * @param {string} [opts.type]       按情节类型过滤（原文 / 记录没有类型，给了 type 就只剩 episodes）
 * @param {(ep: object) => boolean} [opts.visible]  排序**之前**的可见性谓词（挡下的不占名额；只作用于 episodes）
 * @param {string[]} [opts.routes]   走哪几路，缺省 RECALL_ROUTES 全开
 * @param {string} [opts.intentType] TSS 权重档（types.mjs TSS_WEIGHTS），缺省 'lookup'；事实型问句可传 'factual'（β 0.05 / α 0.6）。
 *   'lookup' 实际打分用哪一档由 MEMORY_RANK_LOOKUP_PROFILE 定（lookupProfile），缺省按 factual 打
 * @param {boolean} [opts.rerank]    LLM 重排前 N 条（memory/rerank.mjs）；不给则看 MEMORY_RERANK（缺省关）
 * @param {string[]} [opts.tiers]    只要这些层（core / active / cold）；不给按 MEMORY_COLD_READ 与意图定（tiering.coldReadableFor）
 * @param {boolean} [opts.includeCold] 调用方点名要冷藏层（对话工具「你记得我说过…」）
 * @param {boolean} [opts.cutoff]    相关度截断（relevance-cutoff.mjs）；不给则看 MEMORY_RELEVANCE_CUTOFF（缺省开）
 * @param {{ allowConversation: (conversationId: string) => boolean, visible?: (item: object) => boolean }} [opts.rawScope]
 *   外部读者读回自己写进来的会话（记忆即服务 §4.2）：原文路只在 allowConversation 放行的对话里找，排序前再过 visible
 * @returns {Promise<object[]>} 按相关度排好。episodes 原样（不带 kind）；原文条目 kind 'raw'；记录 kind 'record'
 */
export async function recallEpisodes(userId, query, { limit: rawLimit = 8, type, visible = ALWAYS, routes, intentType = 'lookup', rerank, tiers, includeCold = false, cutoff, rawScope = null, now = null } = {}) {
  const limit = clampLimit(rawLimit);
  // 「现在」的锚点（T2，AML 参赛叠层用）：Search 请求里没有提问时刻时，调用方可以给「该用户最新一条记忆的时间」当锚——
  // 问句里的「上个月」按它算、新近度衰减也按它算。不给＝此刻，与此前逐字相同
  const nowDate = now !== null && now !== undefined && Number.isFinite(new Date(now).getTime()) ? new Date(now) : null;
  // 认不出的档回落到 lookup——拼错一个名字不该悄悄换成另一套权重；lookup 本身按哪一档打分见 lookupProfile
  const asked = Object.prototype.hasOwnProperty.call(TSS_WEIGHTS, intentType) ? intentType : 'lookup';
  const size = recallPoolSizes(limit);
  const want = resolveRoutes(routes, visible, rawScope);
  // 原文路的收口（不给 rawScope 时两样都是空操作，与此前逐条相同）
  const allowConversation = rawScopeOk(rawScope) ? rawScope.allowConversation : undefined;
  const rawSee = rawScopeOk(rawScope) && typeof rawScope.visible === 'function' ? (list) => list.filter(rawScope.visible) : (list) => list;
  // 分级存储读侧（§4.4，M4）：显式 tiers 优先；否则冷藏层只在「查东西」的意图（lookup / factual）或 includeCold 时进候选。
  // 缺 tier 字段的旧行读作 active——没开分级存储写入时这一步不挡任何东西（缺省 intentType 'lookup' 更是一条不挡）。
  // 只并进碎片那几路的过滤；`want` 仍按调用方原来的 visible 定（MCP 靠它只走 episodes）。
  const tierOk = Array.isArray(tiers) && tiers.length
    ? (ep) => tiers.includes(tierOfEpisode(ep))
    : (coldReadableFor(asked, { includeCold }) ? null : (ep) => tierOfEpisode(ep) !== 'cold');
  const seeOk = tierOk ? (ep) => visible(ep) && tierOk(ep) : visible;
  const useRaw = want.has('raw') && rawLayerEnabled();
  const w = routeWeights();
  const cal = rankCalibration();
  // 原文的检索单元（raw-layer rawWindowMode）：message 逐条、pair 一问一答（缺省）、window 一问一答 + 前后各 N 轮
  const rawUnit = useRaw ? rawWindowMode() : null;
  // 问句锚定的时间邻近（MEMPALACE §4 第 4 条，MEMORY_TIME_PROXIMITY=on，缺省关）：认出问句里的时间（「上周二」
  // 「两周前」「先週」…，锚点是现在＝评测回放拨到的提问日），就多一条时间路，并让 TSS 的 β 改量「离问的那段多近」——
  // 碎片按发生时间（没有就按记下时间）、原文按那一轮的时间、记录按它的日期字段。关着时一切照旧。
  const timeWindow = timeProximityEnabled() ? parseTimeIntent(query, { tz: userTimezone(userId), ...(nowDate ? { now: nowDate } : {}) }) : null;
  // 「查东西」按哪档打分（lookupProfile，缺省 factual：新近度只占 0.05）。问句带了时间（timeWindow）时仍用 lookup 档——
  // 那时 β 量的是「离问的那段多近」，正是该算分的东西，压到 0.05 等于把时间邻近关掉。
  const tssIntent = asked === 'lookup' && !timeWindow ? lookupProfile() : asked;
  // 专名与引号加权（MEMPALACE §4 第 5 条，MEMORY_KEYWORD_BOOST=on，缺省关）：问句里的引号原话、图鉴名字 / 别名、
  // 英文大写专名——关键词路按命中加分（别名能带进字面没撞上的条目），融合后最终名次再小幅抬升
  const boost = keywordBoostConfig();
  const anchors = boost.on ? extractQueryAnchors(query, { entities: userEntities(userId) }) : null;
  const kwBoost = anchors ? { anchors, boost } : {};

  const sources = [];
  let keywordEps = [];
  if (want.has('episodes')) {
    keywordEps = memStore.searchEpisodes(userId, query, { limit: size.keyword, pool: size.pool, ...kwBoost }).filter(seeOk);
    sources.push({ results: keywordEps, weight: w.episodeKeyword, source: 'bm25' });
  }
  if (useRaw && rawUnit === 'message') {
    sources.push(
      { results: rawSee(searchRawByKeyword(userId, query, { limit: size.keyword, pool: size.pool, role: 'user', allowConversation, ...kwBoost })), weight: w.rawUser, source: 'raw_user_bm25' },
      { results: rawSee(searchRawByKeyword(userId, query, { limit: size.keyword, pool: size.pool, role: 'assistant', allowConversation, ...kwBoost })), weight: w.rawAssistant, source: 'raw_assistant_bm25' },
    );
  } else if (useRaw) {
    sources.push({ results: rawSee(searchRawPairsByKeyword(userId, query, { limit: size.keyword, pool: size.pool, allowConversation, ...kwBoost })), weight: w.rawUser, source: 'raw_pair_bm25' });
  }
  const useRecords = want.has('records');
  if (useRecords) {
    try {
      sources.push({ results: await searchRecordsByKeyword(userId, query, { limit: size.keyword, ...kwBoost }), weight: w.records, source: 'records_bm25' });
    } catch { /* 记录读不到（PG 抖动）不拖垮整次检索 */ }
  }

  let emb = null;
  try {
    emb = await embedQuery(query);
    if (!Array.isArray(emb) || !emb.length) emb = null;
  } catch { emb = null; }
  if (emb && want.has('episodes')) {
    try {
      const byVector = (await memStore.searchEpisodesByVector(userId, emb, { topK: size.vector })).filter(seeOk);
      sources.unshift({ results: byVector, weight: w.episodeVector, source: 'vector' });
    } catch { /* keyword-only fallback */ }
  }
  if (emb && useRaw && rawUnit === 'message') {
    sources.push(
      { results: rawSee(searchRawByVector(userId, emb, { topK: size.vector, role: 'user', allowConversation })), weight: w.rawUser, source: 'raw_user_vector' },
      { results: rawSee(searchRawByVector(userId, emb, { topK: size.vector, role: 'assistant', allowConversation })), weight: w.rawAssistant, source: 'raw_assistant_vector' },
    );
  } else if (emb && useRaw) {
    sources.push({ results: rawSee(searchRawPairsByVector(userId, emb, { topK: size.vector, allowConversation })), weight: w.rawUser, source: 'raw_pair_vector' });
  }
  if (emb && useRecords) {
    try {
      sources.push({ results: await searchRecordsByVector(userId, emb, { topK: size.vector }), weight: w.records, source: 'records_vector' });
    } catch { /* 同上 */ }
  }
  if (timeWindow && want.has('episodes')) {
    // 时间路只管「别漏」：落在问的那段里的碎片进候选；与问句无关的会被语义项压下去
    const inWindow = memStore.listEpisodes(userId, { limit: size.pool })
      .filter(seeOk)
      .filter((ep) => timeFit(ep, timeWindow) === 1)
      .slice(0, size.keyword);
    if (inWindow.length) sources.push({ results: inWindow, weight: w.time, source: 'time' });
  }
  if (!sources.length) return [];

  let episodes = sources.length > 1 ? reciprocalRankFusion(sources, { topK: size.fused }) : sources[0].results;
  const typeFilter = (list) => (type ? list.filter((ep) => ep.type === type) : list);
  episodes = typeFilter(episodes);
  const backfilled = await backfillSimilarities(userId, emb, episodes);
  const simOf = (ep) => (typeof ep.vector_score === 'number' ? ep.vector_score : backfilled.get(ep.id) ?? 0);
  const withBackfill = (ep) => (typeof ep.vector_score !== 'number' && backfilled.has(ep.id) ? { ...ep, vector_score: backfilled.get(ep.id) } : ep);

  // 时间贴合度与候选同序；没认出时间就是 null（β 照旧按新近度）
  const timeFits = timeWindow ? episodes.map((ep) => timeFit(ep, timeWindow)) : null;
  let ranked;
  // 有专名 / 引号要抬升时先排全量、抬升后再截（否则第 limit+1 名永远上不来）
  const rankLimit = anchors ? episodes.length : limit;
  if (!cal.on) {
    ranked = rankByTSS(episodes, {
      similarities: episodes.map(simOf),
      timeFits,
      intentType: tssIntent,
      limit: rankLimit,
      ...(nowDate ? { now: nowDate } : {}),
    }).slice(0, rankLimit)
      // 补上的余弦也挂成 vector_score（rankByTSS 返回的是拷贝，不碰缓存里的原件）
      .map(withBackfill);
  } else {
    ranked = calibratedRank(episodes, { simOf, timeFits, intentType: tssIntent, cal, limit: rankLimit, now: nowDate }).map(withBackfill);
  }
  if (anchors) ranked = liftByAnchors(ranked, anchors, boost, cal.on ? 'rank_score' : 'tss').slice(0, limit);

  const q = String(query || '').toLowerCase().trim();
  const isExact = (ep) => !!q && String(ep.content_raw || '').toLowerCase().includes(q);
  // 相关度截断（B1）：和问句不沾边的尾巴砍掉，不装满 limit。只在有查询向量时做——没有向量就没有「相关」的尺子；
  // 整句命中的豁免。保底回填（下面）只收整句命中与没有向量的，本来就不在砍的范围里
  if (emb && (cutoff === true || (cutoff === undefined && relevanceOn()))) ranked = relevanceCutoff(ranked, { cfg: relevanceConfig(), exempt: isExact });

  // 关键词命中保底（前置回填，最多 limit/3 条）：只救两种「排序没法公平对待」的命中——
  //   ① 整句问句是条目的子串：最强的字面信号；
  //   ② 条目没有向量（刚写入、嵌入还在路上，或嵌入服务不在）：语义项只能记 0，TSS 会把它挤出 top-K。
  // 有余弦分、只是被 TSS 排在 limit 之外的**不前置**——那是排序做过的判断，前置等于把名次倒过来。
  // 此前缺省档不检查任何条件，排序名单装不下的关键词命中整段塞到最前：10-21 开发集碎片从每题 55 条
  // 涨到 190 条后，前 33 名被弱命中（「try」「new」这类词）占满，同 30 题 any@5 76.7% → 23.3%、
  // MRR 0.69 → 0.21（evals/memory-bench/reports/dev-1021 §5）。记忆越多越糟，所以修在缺省档。
  // 嵌入服务不在时没有任何条目有向量，等于旧行为（关键词是唯一的相关信号）。
  // 校准档与缺省档同一条规则（10-22）：此前校准档只收 ①（MEMORY_RANK_STRICT_EXACT），校准改成缺省开之后，
  // 刚写入、还没有向量的正主（「我刚说过的那件事」）就排不进前几名——RRF 混合给它的关键词名次记了分，
  // 但语义项是 0，挤不过一批有向量的近邻（test/recall-keyword-backfill ⑦）。
  const rankedIds = new Set(ranked.map((ep) => ep.id));
  const missedPool = typeFilter(keywordEps).filter((ep) => !rankedIds.has(ep.id));
  // 不在融合候选里的那些还没补过余弦：先补，补不到（这条没有向量）才算排序没法公平对待它
  const unscored = missedPool.filter((ep) => typeof ep.vector_score !== 'number' && !backfilled.has(ep.id));
  const extra = unscored.length ? await backfillSimilarities(userId, emb, unscored) : new Map();
  const hasSim = (ep) => typeof ep.vector_score === 'number' || backfilled.has(ep.id) || extra.has(ep.id);
  const missedExact = missedPool.filter((ep) => isExact(ep) || !hasSim(ep)).slice(0, Math.max(1, Math.floor(limit / 3)));
  let out = [...missedExact, ...ranked].slice(0, limit);

  // window 模式：一问一答扩成前后各 N 轮（同一段对话），中心那一对原样、前后标 [context]
  // 外部读者（rawScope）不扩：前后那几轮没逐条过 rawScope.visible，扩进来就绕过了共享范围
  if (rawUnit === 'window' && !rawScopeOk(rawScope)) out = expandRawWindows(userId, out, rawWindowRadius());

  // LLM listwise 重排（缺省关；评测按臂开）：只重排前 N 条，失败 / 超时原样
  if (rerank === true || (rerank === undefined && rerankEnabled())) {
    out = await rerankCandidates(query, out);
  }
  return out;
}

/**
 * 校准档的排序（见 rankCalibration）：各类一视同仁地打 TSS（可选），再与 RRF 分混合。
 * 输出项保留原对象的全部字段（中性化只在打分时用），另挂 tss / tss_components / tss_raw / rank_score。
 */
function calibratedRank(candidates, { simOf, timeFits = null, intentType, cal, limit, now = null }) {
  const scoringCopies = candidates.map((c, i) => ({
    ...c,
    __i: i,
    ...(cal.neutralPriors ? { impact_score: 0.5, usage_count: 0 } : {}),
  }));
  const scored = rankByTSS(scoringCopies, {
    similarities: candidates.map(simOf),
    timeFits,
    intentType,
    limit: candidates.length,
    ...(now ? { now } : {}),
  });
  const rrfOf = (c, i) => (typeof c.rrf_score === 'number' ? c.rrf_score : 1 / (60 + i + 1));
  const maxRrf = Math.max(1e-9, ...candidates.map(rrfOf));
  const merged = scored.map((s) => {
    const orig = candidates[s.__i];
    const rrfNorm = rrfOf(orig, s.__i) / maxRrf;
    const rankScore = (1 - cal.blend) * s.tss + cal.blend * rrfNorm;
    return { ...orig, tss: s.tss, tss_components: s.tss_components, tss_raw: s.tss_raw, rank_score: Math.round(rankScore * 10000) / 10000 };
  });
  merged.sort((a, b) => b.rank_score - a.rank_score);
  return merged.slice(0, limit);
}

/**
 * 你自己的 AI 按一句话找记忆（对话工具用）。没给查询词＝最近几条。
 * @returns {Promise<object[]>}
 */
export async function recallOwnEpisodes(userId, query, { limit = 5, type } = {}) {
  if (isMemoryPaused(userId)) return [];
  const q = String(query || '').trim();
  if (!q) return recentOwnEpisodes(userId, { limit });
  // 只走 episodes：对话工具的消费方认的是碎片形状；原文 / 记录路接进对话是另一个产品决定（ASSESSMENT §6.5）
  // 「你记得我说过…」是在查：冷藏层也给（带「未确认·冷藏」标注由调用方渲染）
  return recallEpisodes(userId, q, { limit, type, routes: ['episodes'], includeCold: true });
}

/**
 * 同步版：只走关键词路（规划上下文、出行判断这类同步调用方用）。过滤口径与上面相同。
 * @returns {object[]}
 */
export function searchOwnEpisodes(userId, query, { limit = 5 } = {}) {
  if (isMemoryPaused(userId)) return [];
  const q = String(query || '').trim();
  if (!q) return recentOwnEpisodes(userId, { limit });
  return memStore.searchEpisodes(userId, q, { limit });
}

/**
 * 最近几条（新的在前）。
 * @returns {object[]}
 */
export function recentOwnEpisodes(userId, { limit = 5 } = {}) {
  if (isMemoryPaused(userId)) return [];
  return memStore.listEpisodes(userId, { limit });
}
