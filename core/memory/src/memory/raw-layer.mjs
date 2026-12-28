// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (c) 2026 GEDO PTE. LTD.
/**
 * 原文兜底层（evals/memory-bench/ASSESSMENT.md §6.4 / §6.5 P1）——对话原文落成可检索条目。
 *
 * 为什么要有它：记忆碎片是**抽取过的**——抽取器按产品定义只记关于人的事、数值归记录、
 * 助手说的话不记，还会把具体的名字和数字概括掉（A1 A2 D1 D2）。抽漏的东西此前就永远找不回来了。
 * 这一层把原话留一份可检索的副本：正式碎片优先，原文兜底，也是「凭什么这么记」的证据来源。
 *
 * 形状：每条 `{ id: 'raw:<messageId>#<i>', role: 'user'|'assistant', content_raw, conversation_id,
 * message_id, chunk_index, turn_id, created_at }`，长消息按约 1,500 字符切块。
 *
 * 存储（与 episodes 同一个用户目录，`wipeUserMemory` 删目录时一起没了）：
 *   data/memories/{uid}/raw/YYYY-MM.jsonl     条目，按月分文件、逐行追加（episodes 同格制）
 *   data/memories/{uid}/raw/embeddings.jsonl  向量（vector-file.mjs，每条与 embeddings.json 的记录同形）
 *
 * 纪律：
 *   · **开关 `MEMORY_RAW_LAYER`，缺省开**。关掉时不写也不读——为隐私关掉的人不该在检索里
 *     看见以前留下的原文。
 *   · 写入与抽取**同一个出口**：`pause_memory` 与无痕对话下 `_postProcessTurn` 早就返回了，
 *     走不到这里（conversation.service.mjs）。
 *   · 凭据清洗（secret-scrub）与卡片围栏剥离在落盘前做：这是要长期留存、会被检索的东西。
 *   · 助手的临时产物（代写的简历、拆解的里程碑、卡片载荷，§7.6 决策 8）不落：那不是对话里
 *     发生过的事，是交付物。
 *   · 删掉一段对话时它的原文跟着删（removeRawForConversation，conversations 路由调）。
 *   · 一条记忆被删 / 遗忘 / 标 AI 不可见，它出自的那几句原话从检索里退场，改回可见再回来
 *     （raw-hidden.mjs 的账本；条目上的 turn_id 与 src_hash 就是对账用的）。
 *   · 只有 `recallEpisodes` 的 raw 路读它；`buildMemoryContext`（聊天注入）暂不接。
 */

import crypto from 'node:crypto';
// 文件轨读写经密封垫片（lib/vault-fs.mjs，与 node:fs 同签名；不在登记表里的路径原样透传）
import fs from '../lib/vault-fs.mjs';
import path from 'node:path';
import { dataPath } from '../lib/data-dir.mjs';
import { nowIso, randomId } from '../lib/crypto.mjs';
import { writeFileAtomic } from '../lib/vault-fs.mjs';
import { stripCardFences } from '../lib/markdown-html.mjs';
import { scrubSecrets } from './secret-scrub.mjs';
import { scrubSensitive } from '../lib/sensitive-spans.mjs';
import { embedTextBatch, embeddingMeta } from './embedding.mjs';
import { mayProcessWithAI } from './source-privacy.mjs';
import { createFileVectorIndex } from './vector-file.mjs';
import { rankByKeyword } from './keyword-score.mjs';
import { episodeFingerprint } from './types.mjs';
import { hiddenRawIndex, isRawEntryHidden } from './raw-hidden.mjs';
import { closedSourcesOf, getSource } from './source-store.mjs';

/** 切块长度：一块约一段话，够检索到具体细节，又不至于把一整篇贴文压成一个向量。 */
export const RAW_CHUNK_CHARS = 1500;
/** 原文太短不值得留（「好」「嗯」「谢谢」）。 */
const RAW_MIN_CHARS = 2;

/** `MEMORY_RAW_LAYER=off|0|false` 关掉；缺省开。 */
export function rawLayerEnabled(env = process.env) {
  const v = String(env.MEMORY_RAW_LAYER ?? 'on').trim().toLowerCase();
  return !['off', '0', 'false', 'no'].includes(v);
}

function rawDir(userId) {
  return dataPath('memories', userId, 'raw');
}

const vectors = createFileVectorIndex((userId) => path.join(rawDir(userId), 'embeddings.jsonl'));
/** 一问一答（一轮）的向量：键是 turnKeyOf（窗口化检索单元，MEMPALACE §4 第 2 条）。 */
const pairVectors = createFileVectorIndex((userId) => path.join(rawDir(userId), 'pairs-embeddings.jsonl'));

/**
 * 原文的检索单元（MEMPALACE_COMPARISON §4 第 2 条「短轮次补窗口」）：
 *   message —— 逐条消息（P1 的原样）；
 *   pair    —— 一问一答（用户原话 + 当时的回复）一个单元，**缺省**；
 *   window  —— 一问一答为中心，前后各 MEMORY_RAW_WINDOW_RADIUS 轮同一段对话作 [context]。
 * 缺省 pair 的理由：闲聊式短轮次（「Yes, I did!」）离了上一句没有意义，逐条检索时它既撞不上关键词、
 * 向量也空洞；一问一答拼起来才是一件事。原文层还没上生产对话（P1 之前只在评测检索路里），换单元不改线上排序。
 * 逐条消息的 id（message_id / message_ids）照样带着，引用与会话映射不受影响。
 */
export function rawWindowMode(env = process.env) {
  const v = String(env.MEMORY_RAW_WINDOW || 'pair').trim().toLowerCase();
  return ['message', 'pair', 'window'].includes(v) ? v : 'pair';
}

/** window 模式下前后各带几轮（0–5，缺省 1）。 */
export function rawWindowRadius(env = process.env) {
  const n = Math.floor(Number(env.MEMORY_RAW_WINDOW_RADIUS));
  return Number.isFinite(n) && n >= 0 ? Math.min(5, n) : 1;
}

/** 一问一答的检索文字上限（嵌入 / 关键词都用它）。 */
const PAIR_TEXT_MAX = 3000;

/**
 * 长文按不超过 `size` 字符切块，**按整段装**（B2）：段落 → 行 → 句子逐级拆，能装下的整段 / 整句一起装进同一块，
 * 只有一句话本身就超长才硬切。此前是「往回找不超过 1/4 块长的断点，找不到就硬切」：贴进来的规章常在条款中间被切开，
 * 一条规则的条件与例外落在两块里，哪一块单独拿出来都不完整。
 * @returns {string[]}
 */
export function chunkRawText(text, size = RAW_CHUNK_CHARS) {
  const s = String(text || '').trim();
  if (!s) return [];
  if (s.length <= size) return [s];
  /** @type {{ t: string, sep: string }[]} 单元与它接在上一个单元后面时用的分隔 */
  const units = [];
  let last = '';
  const push = (t, sep) => { if (t) { units.push({ t, sep: units.length ? sep : '' }); last = t; } };
  for (const para of s.split(/\n\s*\n/)) {
    const p = para.trim();
    if (!p) continue;
    if (p.length <= size) { push(p, '\n\n'); continue; }
    let lineSep = '\n\n';
    for (const line of p.split('\n')) {
      const l = line.trim();
      if (!l) continue;
      if (l.length <= size) { push(l, lineSep); lineSep = '\n'; continue; }
      let sentSep = lineSep;
      for (const sent of l.split(/(?<=[。！？])|(?<=[.!?])\s+/)) {
        const st = sent.trim();
        if (!st) continue;
        const sep = sentSep === lineSep ? lineSep : (/[。！？]$/.test(last) ? '' : ' ');
        if (st.length <= size) push(st, sep);
        else for (let i = 0; i < st.length; i += size) push(st.slice(i, i + size), i ? '' : sep);
        sentSep = ' ';
      }
      lineSep = '\n';
    }
  }
  const out = [];
  let cur = '';
  for (const { t, sep } of units) {
    if (!cur) { cur = t; continue; }
    if (cur.length + sep.length + t.length <= size) cur += sep + t;
    else { out.push(cur); cur = t; }
  }
  if (cur) out.push(cur);
  return out;
}

// ── 条目读取（按文件签名缓存：检索每次都要扫，别每次都 parse）────────────────────

const ENTRY_CACHE_MAX = 100;
/** @type {Map<string, { sig: string, entries: object[] }>} */
const entryCache = new Map();

function monthFiles(userId) {
  const dir = rawDir(userId);
  let names = [];
  try { names = fs.readdirSync(dir).filter((f) => /^\d{4}-\d{2}\.jsonl$/.test(f)); } catch { return []; }
  return names.sort().reverse().map((f) => path.join(dir, f));
}

function signature(files) {
  return files.map((f) => {
    try { const st = fs.statSync(f); return `${f}:${st.size}:${st.mtimeMs}`; } catch { return `${f}:-`; }
  }).join('|');
}

/**
 * 这个用户的原文条目，新的在前。缺省**不含**被藏起来的（来源记忆被删 / 遗忘 / 标 AI 不可见，raw-hidden.mjs），
 * 也不含导入进来以后才关掉的聊天（标了敏感、关掉了「发给模型」，source-store 的 closedToAi）：条目还在，他放开就回来。
 * @param {string} userId
 * @param {{ conversationId?: string, role?: 'user'|'assistant', includeHidden?: boolean }} [opts]
 * @returns {object[]}
 */
export function listRawEntries(userId, { conversationId, role, includeHidden = false } = {}) {
  const files = monthFiles(userId);
  if (!files.length) { entryCache.delete(userId); return []; }
  const sig = signature(files);
  let entries;
  const hit = entryCache.get(userId);
  if (hit && hit.sig === sig) {
    entries = hit.entries;
  } else {
    const byId = new Map();
    for (const f of files) {
      let text = '';
      try { text = fs.readFileSync(f, 'utf8'); } catch { continue; }
      for (const line of text.split('\n')) {
        if (!line.trim()) continue;
        try {
          const e = JSON.parse(line);
          if (e?.id && !byId.has(e.id)) byId.set(e.id, e);
        } catch { /* 坏行跳过 */ }
      }
    }
    entries = [...byId.values()].sort((a, b) => String(b.created_at || '').localeCompare(String(a.created_at || '')));
    entryCache.set(userId, { sig, entries });
    while (entryCache.size > ENTRY_CACHE_MAX) entryCache.delete(entryCache.keys().next().value);
  }
  const hidden = includeHidden ? null : hiddenRawIndex(userId);
  const closed = includeHidden ? null : closedSourcesOf(userId);
  return entries.filter((e) => (!conversationId || e.conversation_id === conversationId) && (!role || e.role === role)
    && !(hidden && isRawEntryHidden(hidden, e)) && !(closed && closed(e.source_id)));
}

/**
 * 同一轮的那几条（用户 + 助手，各自可能切了块）共用的键：链路号；没有链路号的按「对话 + 落盘时刻」——
 * 同一次 ingestTurnRaw 写下的条目 created_at 逐字相同。
 */
export function turnKeyOf(entry) {
  if (!entry) return '';
  return entry.turn_id ? `t:${entry.turn_id}` : `c:${entry.conversation_id || ''}@${entry.created_at || ''}`;
}

/**
 * 原文条目按轮合成「一问一答」：{ key, conversation_id, turn_id, created_at, user, assistant, message_ids, entry_ids }。
 * 输入顺序决定输出顺序（第一次见到这一轮的位置）；块按 chunk_index 拼回。
 * @param {object[]} entries
 * @param {object[]} [universe] 拼全一轮时去哪儿找同轮的另一半（缺省就在 entries 里找）
 */
export function groupRawTurns(entries, universe = null) {
  const pool = universe || entries;
  const byKey = new Map();
  for (const e of pool) {
    const k = turnKeyOf(e);
    if (!byKey.has(k)) byKey.set(k, []);
    byKey.get(k).push(e);
  }
  const out = [];
  const seen = new Set();
  for (const e of entries) {
    const k = turnKeyOf(e);
    if (seen.has(k)) continue;
    seen.add(k);
    const members = (byKey.get(k) || [e]).slice().sort((a, b) => (a.chunk_index || 0) - (b.chunk_index || 0));
    const text = (role) => members.filter((m) => m.role === role).map((m) => m.content_raw).join('\n');
    out.push({
      key: k,
      conversation_id: e.conversation_id || null,
      // 外部会话写进来的（记忆即服务 §3.1）：哪条连接写的；Gedo 自己的对话与导入没有这个键
      ...(e.source_key ? { source_key: e.source_key } : {}),
      ...(members.find((m) => m.role === 'assistant' && m.speaker) ? { assistant_speaker: members.find((m) => m.role === 'assistant' && m.speaker).speaker } : {}),
      turn_id: e.turn_id || null,
      created_at: members.reduce((min, m) => (String(m.created_at || '') < min ? String(m.created_at) : min), String(e.created_at || '')),
      user: text('user'),
      assistant: text('assistant'),
      message_ids: [...new Set(members.map((m) => m.message_id).filter(Boolean))],
      entry_ids: members.map((m) => m.id),
    });
  }
  return out;
}

/** 一问一答的文字：用户原话在前，当时的回复在后（角色用英文标，嵌入与答题模型都认）。分段单元标出第几段。 */
export function pairText(group) {
  const parts = [];
  const label = (role, who) => (group?.part_role === role ? `${who} (part ${group.part + 1}/${group.parts} of a long message)` : who);
  if (group?.user) parts.push(`${label('user', 'User')}: ${group.user}`);
  if (group?.assistant) parts.push(`${label('assistant', group.assistant_speaker || 'Assistant')}: ${group.assistant}`);
  return parts.join('\n').slice(0, PAIR_TEXT_MAX);
}

/** 整轮文字超过 PAIR_TEXT_MAX：检索时拆成分段单元（rawUnits），整轮的向量用不上，也就不必嵌。 */
function isLongPair(g) {
  return (g?.user ? g.user.length + 6 : 0) + (g?.assistant ? g.assistant.length + 11 : 0) > PAIR_TEXT_MAX;
}

/** 分段单元里另一方只留开头这么多字（只作上下文，正文是那一段）。 */
const UNIT_OTHER_MAX = 300;
const UNIT_SEP = '~';
/** 分段单元的键去掉段号＝它所属那一轮的键。 */
export function baseUnitKey(key) {
  const s = String(key || '');
  const i = s.lastIndexOf(UNIT_SEP);
  return i > 0 && /^\d+[ua]$/.test(s.slice(i + 1)) ? s.slice(0, i) : s;
}

/** 一问一答 → recall 形状（kind 'raw'、role 'pair'）。message_id 取用户那一条（分段单元取那一段所在的消息）。 */
function shapePair(group, extra = {}) {
  const userMid = group.focus_message_id || group.user_message_id || group.message_ids?.[0] || null;
  return {
    id: `raw:pair:${group.key}`,
    kind: 'raw',
    role: 'pair',
    content_raw: pairText(group),
    conversation_id: group.conversation_id,
    ...(group.source_key ? { source_key: group.source_key } : {}),
    ...(group.assistant_speaker ? { assistant_speaker: group.assistant_speaker } : {}),
    turn_id: group.turn_id,
    message_id: userMid,
    message_ids: group.message_ids,
    entry_ids: group.entry_ids,
    created_at: group.created_at,
    evidence: [{ kind: 'turn', conversation_id: group.conversation_id, message_id: userMid, turn_id: group.turn_id }],
    ...(group.parts ? { part: group.part, parts: group.parts } : {}),
    ...extra,
  };
}

/**
 * 只留这些对话里的条目（外部读者：一条连接只读得回它自己写进来的会话，记忆即服务 §4.2）。不给谓词＝全部。
 * 放在成组 / 成单元**之前**：挡下的不占关键词池、不进向量的 allow 集，排序的尺子也只在允许的候选上量。
 */
function scoped(entries, allowConversation) {
  return typeof allowConversation === 'function' ? entries.filter((e) => allowConversation(e.conversation_id)) : entries;
}

/** 这个用户可见的全部一问一答，新的在前。 */
export function listRawPairs(userId, { allowConversation } = {}) {
  return pairsOf(scoped(listRawEntries(userId), allowConversation));
}

function pairsOf(entries) {
  const groups = groupRawTurns(entries);
  const userMid = new Map();
  for (const e of entries) if (e.role === 'user' && !userMid.has(turnKeyOf(e))) userMid.set(turnKeyOf(e), e.message_id);
  for (const g of groups) g.user_message_id = userMid.get(g.key) || null;
  return groups;
}

/**
 * 检索单元（B2）：一问一答是一个单元；**全文超过 PAIR_TEXT_MAX 的长轮次按块拆成分段单元**——
 * 每块一个，文字＝那一块 + 另一方的开头，向量用那一块自己的（ingest 时逐块就嵌了）。
 * 此前一问一答的文字与向量都只取前 3000 字：贴进来的长规章、助手列的长清单，后半截既撞不上关键词、也没有向量，
 * 怎么问都找不回来。短轮次照旧，键不变。
 * @returns {object[]} 新的在前；分段单元带 base_key / part / parts / part_role / focus_entry_id
 */
function rawUnits(userId, { allowConversation } = {}) {
  const entries = scoped(listRawEntries(userId), allowConversation);
  const groups = pairsOf(entries);
  const byKey = new Map();
  for (const e of entries) {
    const k = turnKeyOf(e);
    if (!byKey.has(k)) byKey.set(k, []);
    byKey.get(k).push(e);
  }
  const out = [];
  for (const g of groups) {
    if (!isLongPair(g)) { out.push({ ...g, base_key: g.key }); continue; }
    const members = (byKey.get(g.key) || []).slice().sort((a, b) => (a.chunk_index || 0) - (b.chunk_index || 0));
    for (const role of ['user', 'assistant']) {
      const chunks = members.filter((m) => m.role === role);
      chunks.forEach((m, i) => {
        const other = role === 'user' ? g.assistant : g.user;
        const otherText = other && other.length > UNIT_OTHER_MAX ? `${other.slice(0, UNIT_OTHER_MAX)}…` : other;
        out.push({
          ...g,
          key: `${g.key}${UNIT_SEP}${i}${role[0]}`,
          base_key: g.key,
          user: role === 'user' ? m.content_raw : otherText,
          assistant: role === 'assistant' ? m.content_raw : otherText,
          part: i, parts: chunks.length, part_role: role,
          focus_entry_id: m.id, focus_message_id: m.message_id,
          entry_ids: [m.id],
        });
      });
    }
  }
  return out;
}

/** 关键词路（一问一答 / 分段单元）。 */
export function searchRawPairsByKeyword(userId, query, { limit = 60, pool = 500, anchors = null, boost = null, allowConversation } = {}) {
  if (!rawLayerEnabled()) return [];
  const units = rawUnits(userId, { allowConversation }).slice(0, Math.max(1, pool));
  return rankByKeyword(units, query, (g) => ({ content: pairText(g) }), limit, { anchors, boost }).map((g) => shapePair(g));
}

/**
 * 向量路（一问一答 / 分段单元）：一问一答自己的向量优先；还没建的（P1 时期的存量、补嵌前）退回用它
 * 成员消息里最高的那个余弦——不用等补嵌也能用，补嵌之后更准。分段单元用它那一块的向量。
 */
export function searchRawPairsByVector(userId, queryVector, { topK = 80, allowConversation } = {}) {
  if (!rawLayerEnabled()) return [];
  const units = rawUnits(userId, { allowConversation });
  if (!units.length) return [];
  const byKey = new Map(units.map((g) => [g.key, g]));
  const keyOfEntry = new Map();
  for (const g of units) for (const id of g.entry_ids) keyOfEntry.set(id, g.key);
  const best = new Map();
  for (const { id, vector_score } of pairVectors.search(userId, queryVector, { topK: topK * 2, allow: (k) => byKey.has(k) })) {
    best.set(id, vector_score);
  }
  // 自己有向量（当前模型）的一问一答只认自己的分；没有的取成员消息里最高的
  const hasOwn = pairVectors.hashes(userId);
  for (const { id, vector_score } of vectors.search(userId, queryVector, { topK: topK * 3, allow: (eid) => keyOfEntry.has(eid) })) {
    const k = keyOfEntry.get(id);
    if (hasOwn.has(k)) continue;
    best.set(k, Math.max(best.get(k) ?? -Infinity, vector_score));
  }
  return [...best.entries()]
    .sort((a, b) => b[1] - a[1])
    .slice(0, topK)
    .map(([k, score]) => shapePair(byKey.get(k), { vector_score: score }));
}

/** 给定一问一答（'raw:pair:<key>'）与查询的余弦：自己的向量优先，没有就取成员消息最高的；分段单元取那一块的。 */
export function scoreRawPairsByVector(userId, queryVector, ids, { allowConversation } = {}) {
  const out = new Map();
  if (!rawLayerEnabled() || !ids?.length) return out;
  const keys = ids.filter((id) => String(id).startsWith('raw:pair:')).map((id) => String(id).slice('raw:pair:'.length));
  if (!keys.length) return out;
  const units = new Map(rawUnits(userId, { allowConversation }).map((g) => [g.key, g]));
  // 收口时只给允许的那几段对话里的单元打分（不收口时与此前逐条相同）
  const own = pairVectors.score(userId, queryVector, typeof allowConversation === 'function' ? keys.filter((k) => units.has(k)) : keys);
  for (const k of keys) {
    let s = units.get(k)?.part_role ? undefined : own.get(k);
    if (s === undefined && units.has(k)) {
      const m = vectors.score(userId, queryVector, units.get(k).entry_ids);
      if (m.size) s = Math.max(...m.values());
    }
    if (s !== undefined) out.set(`raw:pair:${k}`, s);
  }
  return out;
}

/**
 * window 模式：把一问一答扩成「前后各 radius 轮」的窗口（同一段对话、按时间排）。中心原样（分段单元就是那一段），
 * 前后的标 [context]；message_id 仍是中心那一条（引用 / 会话映射不变）。
 */
export function expandRawWindows(userId, items, radius = rawWindowRadius()) {
  if (!radius || !items?.some((x) => x.role === 'pair')) return items;
  const byConv = new Map();
  for (const g of listRawPairs(userId)) {
    if (!byConv.has(g.conversation_id)) byConv.set(g.conversation_id, []);
    byConv.get(g.conversation_id).push(g);
  }
  for (const list of byConv.values()) list.sort((a, b) => String(a.created_at).localeCompare(String(b.created_at)));
  // 前后文用的是整轮：太长的只留开头，别让一段上下文把中心挤没了
  const clipCtx = (g) => pairText({ ...g, user: clipTo(g.user, UNIT_OTHER_MAX * 2), assistant: clipTo(g.assistant, UNIT_OTHER_MAX * 2) });
  return items.map((it) => {
    if (it.role !== 'pair') return it;
    const list = byConv.get(it.conversation_id) || [];
    const key = baseUnitKey(String(it.id).slice('raw:pair:'.length));
    const at = list.findIndex((g) => g.key === key);
    if (at < 0) return it;
    const ctx = (g) => clipCtx(g).split('\n').map((l) => `[context] ${l}`).join('\n');
    const before = list.slice(Math.max(0, at - radius), at).map(ctx);
    const after = list.slice(at + 1, at + 1 + radius).map(ctx);
    return {
      ...it,
      content_raw: [...before, it.content_raw, ...after].join('\n'),
      window: { before: before.length, after: after.length },
    };
  });
}

function clipTo(s, n) {
  const t = String(s || '');
  return t.length > n ? `${t.slice(0, n)}…` : t;
}

/**
 * 补嵌一问一答的向量（scripts/backfill-embeddings.mjs 调）：没有、或文字变了（source_hash 对不上）的重嵌；
 * 已经没有了的（对话删了）清掉。
 * @returns {Promise<{ total: number, missing: number, stored: number, orphans: number, pruned: number }>}
 */
export async function reindexRawPairs(userId, { dryRun = false, batch = 64 } = {}) {
  if (!rawLayerEnabled()) return { total: 0, missing: 0, stored: 0, orphans: 0, pruned: 0 };
  const pairs = listRawPairs(userId);
  const have = pairVectors.hashes(userId);
  const live = new Set(pairs.map((g) => g.key));
  const todo = [];
  for (const g of pairs) {
    const text = isLongPair(g) ? '' : pairText(g);
    if (!text) continue;
    const hash = textHash(text);
    if (have.get(g.key) !== hash) todo.push({ key: g.key, text, hash });
  }
  const orphans = pairVectors.ids(userId).filter((k) => !live.has(k));
  const out = { total: pairs.length, missing: todo.length, stored: 0, orphans: orphans.length, pruned: 0 };
  if (dryRun) return out;
  for (let i = 0; i < todo.length; i += batch) {
    const slice = todo.slice(i, i + batch);
    const vecs = await embedTextBatch(slice.map((x) => x.text), { owner: userId });
    const entries = [];
    slice.forEach((x, k) => { if (vecs[k]) entries.push({ id: x.key, vector: vecs[k], meta: { ...embeddingMeta(x.text, vecs[k]), source_hash: x.hash } }); });
    if (entries.length) out.stored += pairVectors.save(userId, entries);
  }
  if (orphans.length) out.pruned = pairVectors.remove(userId, orphans);
  return out;
}

function textHash(text) {
  return crypto.createHash('sha1').update(String(text)).digest('hex');
}

/**
 * 记忆的证据指向的那几轮原话（evidence kind 'turn'：对话 + 链路号，或对话 + 原话指纹）。被藏起来的不出。
 * @param {Array<{ conversation_id?: string|null, turn_id?: string|null, hash?: string|null }>} refs
 * @returns {object[]} 原文条目（未分组）
 */
export function rawEntriesForRefs(userId, refs = []) {
  if (!rawLayerEnabled() || !refs.length) return [];
  const turns = new Set();
  const hashes = new Set();
  for (const r of refs) {
    if (r?.turn_id) turns.add(`${r.conversation_id || ''}|${r.turn_id}`);
    if (r?.hash) hashes.add(`${r.conversation_id || ''}|${r.hash}`);
  }
  return listRawEntries(userId).filter((e) => {
    const conv = e.conversation_id || '';
    return (e.turn_id && turns.has(`${conv}|${e.turn_id}`)) || (e.src_hash && hashes.has(`${conv}|${e.src_hash}`));
  });
}

/** 原文条目 → recall 的返回形状（kind 'raw'，证据指回那段对话、那条消息）。 */
function shape(e, extra = {}) {
  return {
    ...e,
    kind: 'raw',
    evidence: [{ kind: 'turn', conversation_id: e.conversation_id || null, message_id: e.message_id || null, turn_id: e.turn_id || null }],
    ...extra,
  };
}

// ── 写入 ──────────────────────────────────────────────────────────────────────

function cleanText(text, role) {
  let s = String(text || '');
  if (role === 'assistant') s = stripCardFences(s);
  s = scrubSecrets(s).text;
  // 保险箱那一类不进原文层（§15.6）：对话里那条消息本身不动，进检索的这份换成占位
  s = scrubSensitive(s).text;
  return s.trim();
}

/**
 * 一轮对话的原文落盘并嵌入（用户轮 + 这一轮的助手回复）。
 *
 * 幂等：同一条消息再来一次（重试 / 重放）不重复写。返回的 Promise 在向量也落完之后才 resolve——
 * `_postProcessTurn` 与抽取并行跑它、在结尾等它，所以回合结束时这一轮的原文已经可检索
 * （评测回放依赖这一点：Add 完马上 Search）。永不抛错。
 *
 * @param {string} userId
 * @param {object} turn
 * @param {string|null} [turn.conversationId]
 * @param {string|null} [turn.turnId]            本轮链路号（无消息 id 时用来拼一个稳定的 id）
 * @param {string} [turn.userText]
 * @param {string|null} [turn.userMessageId]
 * @param {string} [turn.assistantText]
 * @param {string|null} [turn.assistantMessageId]
 * @param {string|null} [turn.assistantEphemeral]  助手正文是临时产物（ephemeral.mjs 的原因码）→ 不落助手轮
 * @param {boolean} [turn.embed=true]
 * @param {string|null} [turn.createdAt]          这一轮发生的时刻（ISO，B3：导入的旧聊天、回放）；缺省此刻
 * @param {string|null} [turn.sourceKey]          外部会话写进来的：哪条连接（`pat:<id>` / `oauth:<id>`，记忆即服务 §3.1）
 * @param {string|null} [turn.assistantSpeaker]   回话的那一方是个真人（外部会话的 role human）：他的名字，渲染时标他而不标 Assistant
 * @returns {Promise<{ written: number, embedded: number, skipped?: string }>}
 */
export async function ingestTurnRaw(userId, {
  conversationId = null, turnId = null,
  userText = '', userMessageId = null,
  assistantText = '', assistantMessageId = null, assistantEphemeral = null,
  embed = true, createdAt: at = null, sourceKey = null, assistantSpeaker = null,
} = {}) {
  if (!userId) return { written: 0, embedded: 0, skipped: 'no_user' };
  if (!rawLayerEnabled()) return { written: 0, embedded: 0, skipped: 'disabled' };
  try {
    const createdAt = at && Number.isFinite(Date.parse(at)) ? new Date(at).toISOString() : nowIso();
    // 用户原话的指纹（与记忆证据 evidence.hash 同一个算法与输入）：没有链路号的老证据靠它对上这一轮
    const said = String(userText || '').trim();
    const srcHash = said ? episodeFingerprint('turn', said) : null;
    const parts = [];
    const userMid = userMessageId || (turnId ? `${turnId}:user` : randomId());
    parts.push({ role: 'user', mid: userMid, text: cleanText(userText, 'user') });
    if (!assistantEphemeral) {
      const asstMid = assistantMessageId || (turnId ? `${turnId}:assistant` : randomId());
      parts.push({ role: 'assistant', mid: asstMid, text: cleanText(assistantText, 'assistant') });
    }

    const known = new Set(listRawEntries(userId, { includeHidden: true }).map((e) => e.id));
    const fresh = [];
    for (const { role, mid, text } of parts) {
      if (text.length < RAW_MIN_CHARS) continue;
      chunkRawText(text).forEach((chunk, i) => {
        const id = `raw:${mid}#${i}`;
        if (known.has(id)) return;
        fresh.push({
          id, role, content_raw: chunk,
          conversation_id: conversationId || null,
          ...(sourceKey ? { source_key: String(sourceKey).slice(0, 200) } : {}),
          ...(role === 'assistant' && assistantSpeaker ? { speaker: String(assistantSpeaker).slice(0, 80) } : {}),
          message_id: mid,
          chunk_index: i,
          turn_id: turnId || null,
          src_hash: srcHash,
          created_at: createdAt,
        });
      });
    }
    if (!fresh.length) return { written: 0, embedded: 0 };

    const dir = rawDir(userId);
    fs.mkdirSync(dir, { recursive: true });
    fs.appendFileSync(path.join(dir, `${createdAt.slice(0, 7)}.jsonl`), `${fresh.map((e) => JSON.stringify(e)).join('\n')}\n`, 'utf8');

    let embedded = 0;
    if (embed) {
      // 一问一答（这一轮）的检索单元也一起嵌（同一次批量调用）；逐条消息模式下不建
      const pairDoc = rawWindowMode() === 'message' ? null : (() => {
        const g = groupRawTurns(fresh)[0];
        const text = g && !isLongPair(g) ? pairText(g) : '';
        return text ? { key: g.key, text } : null;
      })();
      const texts = fresh.map((e) => e.content_raw);
      if (pairDoc) texts.push(pairDoc.text);
      const vecs = await embedTextBatch(texts, { owner: userId });
      const entries = [];
      fresh.forEach((e, i) => {
        if (vecs[i]) entries.push({ id: e.id, vector: vecs[i], meta: embeddingMeta(e.content_raw, vecs[i]) });
      });
      // 嵌入那一下可能跨过一次删除（对话刚被删 / 账号刚注销）：落向量前再确认条目还在
      const still = new Set(listRawEntries(userId, { includeHidden: true }).map((e) => e.id));
      // 这批 id 上面按条目表去过重，都是新的：直接追加，不解析整个向量文件
      embedded = vectors.save(userId, entries.filter((x) => still.has(x.id)), { assumeNew: true });
      const pairVec = pairDoc ? vecs[texts.length - 1] : null;
      if (pairVec && fresh.some((e) => still.has(e.id))) {
        pairVectors.save(userId, [{ id: pairDoc.key, vector: pairVec, meta: { ...embeddingMeta(pairDoc.text, pairVec), source_hash: textHash(pairDoc.text) } }]);
      }
    }
    return { written: fresh.length, embedded };
  } catch (e) {
    console.warn('[raw-layer] ingest failed:', e?.message || e);
    return { written: 0, embedded: 0, skipped: 'error' };
  }
}

// ── 导入的聊天（B4）──────────────────────────────────────────────────────────

/**
 * 导入的聊天记录（ChatGPT / Claude / Gemini / 自家导出）进原文层：逐条消息带它原本的时刻，用户一句起一轮，
 * 之后的回复挂在这一轮上。与 ingestTurnRaw 的差别：
 *   · 一次写一整份：只扫一遍已有 id、按月份文件成批追加（逐轮调 ingestTurnRaw 是 O(N²)，几千轮的导入撑不住）；
 *   · 不在这里嵌入：向量走 embedRawForSource（后台补，补完之前关键词路照样找得到）；
 *   · 条目带 source_id：删来源时 removeRawForSource 连原文一起清。
 * 对话 id 是 `src:<sourceId>:<序号>`（不是 Gedo 的对话），消息 id 带来源前缀，不会和对话里的消息撞。
 * @param {string} userId
 * @param {{ sourceId: string, conversations: Array<{ messages: Array<{ role: string, text: string, at?: number, id?: string|null }>, fallbackAt?: number|null }> }} input
 * @returns {{ written: number, turns: number, conversations: number }}
 */
export function ingestRawImport(userId, { sourceId, conversations = [] } = {}) {
  const out = { written: 0, turns: 0, conversations: 0 };
  if (!userId || !sourceId || !rawLayerEnabled()) return out;
  const known = new Set(listRawEntries(userId, { includeHidden: true }).map((e) => e.id));
  const fresh = [];
  const nowMs = Date.now();
  conversations.forEach((conv, ci) => {
    const msgs = (Array.isArray(conv?.messages) ? conv.messages : []).filter((m) => m && String(m.text || '').trim());
    if (!msgs.length) return;
    out.conversations += 1;
    const conversationId = `src:${sourceId}:${ci}`;
    let turn = -1;
    let srcHash = null;
    msgs.forEach((m, mi) => {
      const role = m.role === 'user' ? 'user' : 'assistant';
      if (role === 'user' || turn < 0) {
        turn += 1;
        out.turns += 1;
        const said = role === 'user' ? String(m.text).trim() : '';
        srcHash = said ? episodeFingerprint('turn', said) : null;
      }
      const atMs = m.at > 0 ? m.at : (conv.fallbackAt > 0 ? conv.fallbackAt : nowMs);
      const createdAt = new Date(Math.min(atMs, nowMs)).toISOString();
      const mid = `imp:${sourceId}:${ci}:${m.id || mi}`;
      const text = cleanText(m.text, role);
      if (text.length < RAW_MIN_CHARS) return;
      chunkRawText(text).forEach((chunk, i) => {
        const id = `raw:${mid}#${i}`;
        if (known.has(id)) return;
        known.add(id);
        fresh.push({
          id, role, content_raw: chunk, conversation_id: conversationId, message_id: mid, chunk_index: i,
          turn_id: `${conversationId}#${turn}`, src_hash: srcHash, created_at: createdAt, source_id: sourceId,
        });
      });
    });
  });
  if (!fresh.length) return out;
  const dir = rawDir(userId);
  fs.mkdirSync(dir, { recursive: true });
  const byMonth = new Map();
  for (const e of fresh) {
    const k = e.created_at.slice(0, 7);
    if (!byMonth.has(k)) byMonth.set(k, []);
    byMonth.get(k).push(JSON.stringify(e));
  }
  for (const [month, lines] of byMonth) fs.appendFileSync(path.join(dir, `${month}.jsonl`), `${lines.join('\n')}\n`, 'utf8');
  entryCache.delete(userId);
  out.written = fresh.length;
  return out;
}

/**
 * 给一份导入来源的原文补向量（B4）：逐条消息的向量 + 一问一答的向量（长轮次不建，它按块拆成分段单元）。
 * 后台跑、可中断、可重跑——已经有当前模型向量的跳过。嵌入服务不在就停（下次再补）；他把这份关掉了（标了敏感、关掉了
 * 「发给模型」）也停，放开的时候接着补。
 * @returns {Promise<{ entries: number, pairs: number }>}
 */
export async function embedRawForSource(userId, sourceId, { batch = 32 } = {}) {
  const done = { entries: 0, pairs: 0 };
  if (!userId || !sourceId || !rawLayerEnabled()) return done;
  const mine = listRawEntries(userId, { includeHidden: true }).filter((e) => e.source_id === sourceId);
  if (!mine.length) return done;
  const have = vectors.hashes(userId);
  const todo = mine.filter((e) => !have.has(e.id));
  const open = () => mayProcessWithAI(getSource(userId, sourceId));
  for (let i = 0; i < todo.length; i += batch) {
    if (!open()) return done;
    const slice = todo.slice(i, i + batch);
    const vecs = await embedTextBatch(slice.map((e) => e.content_raw), { owner: userId });
    if (!vecs.some(Boolean)) return done;
    const still = new Set(listRawEntries(userId, { includeHidden: true }).map((e) => e.id));
    done.entries += vectors.save(userId, slice.map((e, k) => (vecs[k] && still.has(e.id)
      ? { id: e.id, vector: vecs[k], meta: embeddingMeta(e.content_raw, vecs[k]) } : null)).filter(Boolean), { assumeNew: true });
  }
  if (rawWindowMode() === 'message') return done;
  const havePairs = pairVectors.hashes(userId);
  const pairs = groupRawTurns(mine).filter((g) => !isLongPair(g)).map((g) => ({ key: g.key, text: pairText(g) }))
    .filter((p) => p.text && havePairs.get(p.key) !== textHash(p.text));
  for (let i = 0; i < pairs.length; i += batch) {
    if (!open()) return done;
    const slice = pairs.slice(i, i + batch);
    const vecs = await embedTextBatch(slice.map((p) => p.text), { owner: userId });
    if (!vecs.some(Boolean)) return done;
    done.pairs += pairVectors.save(userId, slice.map((p, k) => (vecs[k]
      ? { id: p.key, vector: vecs[k], meta: { ...embeddingMeta(p.text, vecs[k]), source_hash: textHash(p.text) } } : null)).filter(Boolean));
  }
  return done;
}

// ── 检索 ──────────────────────────────────────────────────────────────────────

/**
 * 关键词路：扫最近 `pool` 条，公式与 searchEpisodes 同（keyword-score.mjs）。
 * @returns {object[]} recall 形状的原文条目
 */
export function searchRawByKeyword(userId, query, { limit = 60, pool = 500, role, anchors = null, boost = null, allowConversation } = {}) {
  if (!rawLayerEnabled()) return [];
  const recent = scoped(listRawEntries(userId, { role }), allowConversation).slice(0, Math.max(1, pool));
  return rankByKeyword(recent, query, (e) => ({ content: e.content_raw }), limit, { anchors, boost }).map((e) => shape(e));
}

/**
 * 向量路。
 * @returns {object[]} recall 形状的原文条目，带 vector_score
 */
export function searchRawByVector(userId, queryVector, { topK = 80, role, allowConversation } = {}) {
  if (!rawLayerEnabled()) return [];
  const all = scoped(listRawEntries(userId, { role }), allowConversation);
  if (!all.length) return [];
  const byId = new Map(all.map((e) => [e.id, e]));
  return vectors.search(userId, queryVector, { topK, allow: (id) => byId.has(id) })
    .map(({ id, vector_score }) => shape(byId.get(id), { vector_score }));
}

/** 给定原文条目与查询的余弦（TSS 语义项补分用）。 */
export function scoreRawByVector(userId, queryVector, ids) {
  if (!rawLayerEnabled()) return new Map();
  return vectors.score(userId, queryVector, ids);
}

// ── 删除 ──────────────────────────────────────────────────────────────────────

/**
 * 删掉一段对话留下的全部原文（条目 + 向量）。对话删了，它的原话不该还能被检索到。
 * @returns {number} 删掉的条目数
 */
export function removeRawForConversation(userId, conversationId) {
  if (!userId || !conversationId) return 0;
  return removeRawWhere(userId, (e) => e?.conversation_id === conversationId);
}

/** 删掉一份导入来源写进原文层的全部原文（条目 + 向量，B4）。来源删了，它的原话不该还能被检索到。 */
export function removeRawForSource(userId, sourceId) {
  if (!userId || !sourceId) return 0;
  return removeRawWhere(userId, (e) => e?.source_id === sourceId);
}

function removeRawWhere(userId, pred) {
  let removed = 0;
  const gone = new Set();
  const goneKeys = new Set();
  for (const f of monthFiles(userId)) {
    let text = '';
    try { text = fs.readFileSync(f, 'utf8'); } catch { continue; }
    const keep = [];
    for (const line of text.split('\n')) {
      if (!line.trim()) continue;
      let e = null;
      try { e = JSON.parse(line); } catch { keep.push(line); continue; }
      if (pred(e)) { gone.add(e.id); goneKeys.add(turnKeyOf(e)); removed += 1; } else keep.push(line);
    }
    if (keep.length) writeFileAtomic(f, `${keep.join('\n')}\n`);
    else { try { fs.unlinkSync(f); } catch { /* 已经没了 */ } }
  }
  entryCache.delete(userId);
  if (gone.size) vectors.remove(userId, [...gone]);
  if (goneKeys.size) pairVectors.remove(userId, [...goneKeys]);
  return removed;
}

/** 删光这个用户的原文层（`wipeUserMemory` 删整个用户目录时天然覆盖；这里给只想清原文的调用方）。 */
export function wipeRawLayer(userId) {
  if (!userId) return false;
  entryCache.delete(userId);
  vectors.invalidate(userId);
  pairVectors.invalidate(userId);
  try { fs.rmSync(rawDir(userId), { recursive: true, force: true }); return true; } catch { return false; }
}

export default {
  rawLayerEnabled, chunkRawText, ingestTurnRaw, listRawEntries, turnKeyOf, groupRawTurns, rawEntriesForRefs,
  rawWindowMode, rawWindowRadius, pairText, listRawPairs, searchRawPairsByKeyword, searchRawPairsByVector,
  scoreRawPairsByVector, expandRawWindows, reindexRawPairs,
  searchRawByKeyword, searchRawByVector, scoreRawByVector,
  removeRawForConversation, removeRawForSource, ingestRawImport, embedRawForSource, wipeRawLayer, RAW_CHUNK_CHARS,
};
