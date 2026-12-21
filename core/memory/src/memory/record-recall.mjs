// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (c) 2026 GEDO PTE. LTD.
/**
 * 记录进检索池（evals/memory-bench/ASSESSMENT.md §6.3 / §6.5 P13）。
 *
 * 记录今天没有向量、没有文本检索，只在问句命中受控词时以聚合卡注入（card-context.mjs）。于是
 * 「我上个月在签证上花了多少」这类问题，答案明明躺在记录表里，按问题检索却一条都捞不到。
 *
 * 做法：每条记录渲染成一行文字（kind 标签 · 标题 · 关键字段 · 日期——renderCardLine 的风格，按单条），
 * 用与碎片同一个嵌入模型建向量，存在记录自己的旁路文件里：
 *   data/memories/{uid}/records-embeddings.jsonl   （vector-file.mjs，每行与 embeddings.json 的记录同形）
 * RecordService 的 create / update 时排一次嵌入（不挡写入），delete 时移除。
 *
 * 读侧：`recallEpisodes` 的 records 路——关键词（对**活的**记录现渲染、现打分，不读旁路，
 * 所以改过的记录与没向量的老记录都找得到）+ 向量（读旁路、与活的记录 join，删了的 / ai_excluded 的不出）。
 * 返回项 `{ id: 'rec:<recordId>', kind: 'record', content_raw: 渲染行, created_at, event_time: 记录的日期字段 }`。
 *
 * `buildMemoryContext`（聊天注入）不接这一路：那边维持受控词触发聚合卡。
 */

import crypto from 'node:crypto';
import { dataPath } from '../lib/data-dir.mjs';
import { Store } from '../lib/store.mjs';
import { getRecordKind, RECORD_KINDS } from '../records/types.mjs';
import { recordKindLabel, recordFieldLabel } from '../records/record-labels.mjs';
import { normalizeLang } from '../lib/language.mjs';
import { embedText, embedTextBatch, embeddingMeta } from './embedding.mjs';
import { createFileVectorIndex } from './vector-file.mjs';
import { rankByKeyword } from './keyword-score.mjs';

const store = Store();

const vectors = createFileVectorIndex((userId) => dataPath('memories', userId, 'records-embeddings.jsonl'));

/** 返回项 id 的前缀：与碎片 / 原文的 id 永不相撞（RRF 按 id 合并）。 */
export const RECORD_ID_PREFIX = 'rec:';

/**
 * 记录的主人用什么语言：settings.language → normalizeLang（认不出 / 没设一律 en，与产品缺省一致）。
 * 渲染行要用主人的语言：此前类型名写死中文，英文账号的一条记录渲染成「工作成果（win_log） · Personal best 5K…」——
 * 这一行就是建向量、打关键词、作为 content_raw 交出去的那段文字。
 */
export function recordOwnerLang(userId) {
  if (!userId) return 'en';
  try { return normalizeLang(store.getSettings(userId)?.language); } catch { return 'en'; }
}

const LINE_MAX = 400;
const FIELD_MAX = 120;

function present(v) {
  return v !== null && v !== undefined && v !== '' && !(Array.isArray(v) && !v.length);
}

function fieldText(v) {
  if (Array.isArray(v)) return v.map(String).join(', ');
  if (v && typeof v === 'object') return JSON.stringify(v);
  return String(v);
}

function defOf(record) {
  try { return getRecordKind(record?.kind, record?.user_id) || RECORD_KINDS[record?.kind] || null; } catch { return RECORD_KINDS[record?.kind] || null; }
}

/** 记录的「什么时候」：date → due → end 三个角色里第一个是完整日期的字段（纪念日的 MM-DD 不算）。 */
export function recordEventTime(record) {
  const roles = defOf(record)?.roles || {};
  const f = record?.fields || {};
  for (const role of ['date', 'due', 'end']) {
    const key = roles[role];
    const v = key ? String(f[key] ?? '') : '';
    const m = v.match(/^(\d{4}-\d{2}-\d{2})/);
    if (m) return { value: m[1], precision: 'day', approximate: false };
  }
  return null;
}

/** 自定义表单的字段名：多数是一串文字；按语言给的（{ zh, en, ja }）取对应语言，没有就英文。 */
function customFieldLabel(label, lang) {
  if (typeof label === 'string') return label;
  if (label && typeof label === 'object') return label[lang] || label.en || null;
  return null;
}

/**
 * 一条记录 → 一行文字：kind 标签 · 标题 · 金额 / 数值 / 周期 · 其余字段 · 日期。
 *
 * 类型名与字段名用主人的账号语言（records/record-labels.mjs，逐字取自产品文案）；类型名后面括号里留着
 * kind 码（「Work wins (win_log)」「工作成果（win_log）」），换一种语言问也撞得上。字段的**值**原样不动。
 * 自定义表单：类型名用表单自己的名字，字段名用表单定义里的 labels，没有就退回原键名。
 *
 * @param {object} record
 * @param {{ lang?: string }} [opts]  缺省按 record.user_id 查主人的语言
 * @returns {string}
 */
export function renderRecordLine(record, { lang } = {}) {
  if (!record) return '';
  const l = normalizeLang(lang ?? recordOwnerLang(record.user_id));
  const cjk = l === 'zh' || l === 'ja';
  const def = defOf(record) || {};
  const roles = def.roles || {};
  const f = record.fields || {};
  const used = new Set();
  const bits = [];
  const titleKeys = Array.isArray(roles.title) ? roles.title : roles.title ? [roles.title] : [];
  const title = String(record.title || '').trim();
  // 标题字段的值与标题相同时不再重复一遍
  for (const k of titleKeys) if (present(f[k]) && String(f[k]).trim() === title) used.add(k);

  const pair = (a, b) => {
    if (!a || !present(f[a])) return;
    used.add(a);
    let s = fieldText(f[a]);
    if (b && present(f[b])) { used.add(b); s += ` ${fieldText(f[b])}`; }
    bits.push(s);
  };
  pair(roles.amount, roles.currency);
  pair(roles.value, f.unit !== undefined ? 'unit' : null);
  if (roles.cycle && present(f[roles.cycle])) { used.add(roles.cycle); bits.push(fieldText(f[roles.cycle])); }

  const dateKeys = ['date', 'due', 'end'].map((r) => roles[r]).filter(Boolean);
  for (const k of dateKeys) used.add(k);
  for (const [k, v] of Object.entries(f)) {
    if (used.has(k) || /_id$/.test(k) || !present(v)) continue;
    const name = (def.custom ? customFieldLabel(def.labels?.[k], l) : recordFieldLabel(k, l)) || k;
    bits.push(`${name}${cjk ? '：' : ': '}${fieldText(v).slice(0, FIELD_MAX)}`);
  }
  const dates = [...new Set(dateKeys.filter((k) => present(f[k])).map((k) => String(f[k]).slice(0, 16)))];

  const kindName = def.custom ? null : recordKindLabel(record.kind, l);
  const label = kindName
    ? (cjk ? `${kindName}（${record.kind}）` : `${kindName} (${record.kind})`)
    : String(def.name || record.kind || '');
  return [label, title, ...bits, ...dates].filter(Boolean).join(' · ').slice(0, LINE_MAX);
}

function sourceHash(text) {
  return crypto.createHash('sha1').update(text).digest('hex');
}

// ── 写侧：建 / 改排一次嵌入，删即移除 ───────────────────────────────────────────

/** userId → 还在飞的嵌入（检索前等它们落完，Add 完马上 Search 才看得见）。 */
const inflight = new Map();

/**
 * 给一条记录建（或重建）向量。文字没变（source_hash 相同）就跳过。永不抛错。
 * @returns {Promise<boolean>} 这次是否写了向量
 */
export async function indexRecord(userId, record) {
  if (!userId || !record?.id) return false;
  try {
    const text = renderRecordLine(record, { lang: recordOwnerLang(userId) });
    if (!text) return false;
    const hash = sourceHash(text);
    if (vectors.hashes(userId).get(record.id) === hash) return false;
    const vec = await embedText(text, { owner: userId });
    if (!vec) return false;
    // 嵌入那一下可能跨过一次删除：落向量前确认记录还在，别留孤儿
    const still = await store.getRecord(userId, record.id);
    if (!still) return false;
    return vectors.save(userId, [{ id: record.id, vector: vec, meta: { ...embeddingMeta(text, vec), source_hash: hash } }]) > 0;
  } catch (e) {
    console.warn('[record-recall] index failed:', e?.message || e);
    return false;
  }
}

/**
 * 排一次嵌入（RecordService 调；不 await，写记录不等向量）。检索前 settleRecordIndex 会等它。
 * @returns {Promise<boolean>|null}
 */
export function scheduleRecordIndex(userId, record) {
  if (!userId || !record?.id) return null;
  let set = inflight.get(userId);
  if (!set) { set = new Set(); inflight.set(userId, set); }
  const p = indexRecord(userId, record).finally(() => {
    set.delete(p);
    if (!set.size && inflight.get(userId) === set) inflight.delete(userId);
  });
  set.add(p);
  return p;
}

/** 等这个用户还在飞的嵌入落完（最多 timeoutMs，嵌入服务卡住时不拖住检索）。 */
export async function settleRecordIndex(userId, timeoutMs = 5000) {
  const set = inflight.get(userId);
  if (!set?.size) return;
  let timer;
  await Promise.race([
    Promise.allSettled([...set]),
    new Promise((resolve) => { timer = setTimeout(resolve, timeoutMs); }),
  ]);
  clearTimeout(timer);
}

/** 记录删了，向量跟着走。 */
export function removeRecordIndex(userId, recordId) {
  if (!userId || !recordId) return 0;
  try { return vectors.remove(userId, [recordId]); } catch { return 0; }
}

/** 补嵌一批送几条进嵌入（与 episodes 回填同一个批量）。 */
const REINDEX_BATCH = 64;

/**
 * 盘点这个用户的记录向量：哪些记录还没有当前模型的向量、或渲染行变了（source_hash 对不上），
 * 哪些向量已经是孤儿（记录删了——不经 RecordService 的删除不会顺手清它）。只读，不写。
 *
 * 「当前模型」与 episodes 同一条守卫：换过 EMBEDDING_MODEL 之后，旧模型的向量一律算缺，会被重嵌。
 *
 * @returns {Promise<{ total: number, todo: Array<{ record: object, text: string, hash: string }>, orphans: string[] }>}
 */
export async function recordIndexStatus(userId) {
  // 盘点按全量算：ai_excluded 的记录也嵌——检索时按活的记录过滤，取消排除那一刻就能找到
  const recs = await store.listRecords(userId, { limit: 100000 });
  const have = vectors.hashes(userId);
  const live = new Set();
  const todo = [];
  // 渲染行随主人的语言变（类型名 / 字段名），所以 source_hash 也随它变：换过语言之后旧向量全算「缺」，补嵌会重嵌
  const lang = recordOwnerLang(userId);
  for (const record of recs) {
    live.add(record.id);
    const text = renderRecordLine(record, { lang });
    if (!text) continue;
    const hash = sourceHash(text);
    if (have.get(record.id) !== hash) todo.push({ record, text, hash });
  }
  const orphans = vectors.ids(userId).filter((id) => !live.has(id));
  return { total: recs.length, todo, orphans };
}

/**
 * 补嵌：给不经 RecordService 写进来的记录（导入、.gmp、本功能上线前的存量）补上向量，并清掉孤儿向量。
 * `scripts/backfill-embeddings.mjs` 调它；检索路不会自己调。
 *
 * 按批嵌入（embedTextBatch，Ollama 走 /api/embed）、按批落盘。永不抛错：嵌入服务不在时 stored 为 0，
 * 下次再跑补上。与线上写入并发时，跑到一半被删的记录会留下孤儿向量——下次跑时清掉（读侧本来就按活的记录 join）。
 *
 * @param {string} userId
 * @param {{ dryRun?: boolean, batch?: number }} [opts]
 * @returns {Promise<{ total: number, missing: number, stored: number, orphans: number, pruned: number }>}
 */
export async function reindexRecords(userId, { dryRun = false, batch = REINDEX_BATCH } = {}) {
  let status;
  try {
    status = await recordIndexStatus(userId);
  } catch (e) {
    console.warn('[record-recall] reindex status failed:', e?.message || e);
    return { total: 0, missing: 0, stored: 0, orphans: 0, pruned: 0 };
  }
  const { total, todo, orphans } = status;
  const out = { total, missing: todo.length, stored: 0, orphans: orphans.length, pruned: 0 };
  if (dryRun) return out;
  const step = Math.max(1, Math.floor(batch) || REINDEX_BATCH);
  for (let i = 0; i < todo.length; i += step) {
    const slice = todo.slice(i, i + step);
    try {
      const vecs = await embedTextBatch(slice.map((x) => x.text), { owner: userId });
      const entries = [];
      slice.forEach((x, k) => {
        if (vecs[k]) entries.push({ id: x.record.id, vector: vecs[k], meta: { ...embeddingMeta(x.text, vecs[k]), source_hash: x.hash } });
      });
      if (entries.length) out.stored += vectors.save(userId, entries);
    } catch (e) {
      console.warn('[record-recall] reindex batch failed:', e?.message || e);
    }
  }
  if (orphans.length) {
    try { out.pruned = vectors.remove(userId, orphans); } catch { /* 下次再清 */ }
  }
  return out;
}

// ── 读侧 ──────────────────────────────────────────────────────────────────────

/** 收件箱里收下的记录建议：record_id → 当时那段对话（P12 的记录出处只有 channel，证据在候选上）。 */
function suggestionOrigins(userId) {
  const out = new Map();
  try {
    for (const c of store.listCaptures(userId, { kind: 'record_suggest', status: 'confirmed', limit: 100000 })) {
      if (c.record_id) out.set(c.record_id, { conversation_id: c.conversation_id || null, turn_id: c.turn_id || null });
    }
  } catch { /* 拿不到就不带证据 */ }
  return out;
}

function shape(record, origins, extra = {}, lang = 'en') {
  const o = record.origin || {};
  const fromSuggest = origins.get(record.id) || {};
  const conversationId = o.conversation_id || fromSuggest.conversation_id || null;
  const turnId = o.turn_id || fromSuggest.turn_id || null;
  return {
    id: `${RECORD_ID_PREFIX}${record.id}`,
    kind: 'record',
    record_id: record.id,
    record_kind: record.kind,
    title: record.title,
    content_raw: renderRecordLine(record, { lang }),
    created_at: record.created_at,
    updated_at: record.updated_at || null,
    event_time: recordEventTime(record),
    evidence: conversationId || turnId ? [{ kind: 'record', conversation_id: conversationId, turn_id: turnId }] : [],
    ...extra,
  };
}

async function liveRecords(userId) {
  // ai_excluded 只挡 AI 读取路径——与 entities 同语义（store.listRecords 的 includeExcluded）
  return store.listRecords(userId, { includeExcluded: false, limit: 100000 });
}

/**
 * 关键词路：对活的记录现渲染、现打分（公式与 searchEpisodes 同，keyword-score.mjs）。
 * @returns {Promise<object[]>}
 */
export async function searchRecordsByKeyword(userId, query, { limit = 60, anchors = null, boost = null } = {}) {
  const recs = await liveRecords(userId);
  if (!recs.length) return [];
  const origins = suggestionOrigins(userId);
  const lang = recordOwnerLang(userId);
  const shaped = recs.map((r) => shape(r, origins, {}, lang));
  return rankByKeyword(shaped, query, (x) => ({ content: x.content_raw }), limit, { anchors, boost });
}

/**
 * 向量路：读旁路、与活的记录 join。
 * @returns {Promise<object[]>} 带 vector_score
 */
export async function searchRecordsByVector(userId, queryVector, { topK = 80 } = {}) {
  await settleRecordIndex(userId);
  const recs = await liveRecords(userId);
  if (!recs.length) return [];
  const byId = new Map(recs.map((r) => [r.id, r]));
  const origins = suggestionOrigins(userId);
  const lang = recordOwnerLang(userId);
  return vectors.search(userId, queryVector, { topK, allow: (id) => byId.has(id) })
    .map(({ id, vector_score }) => shape(byId.get(id), origins, { vector_score }, lang));
}

/**
 * 给定（recall 形状的）记录 id 与查询的余弦（TSS 语义项补分用）。
 * @param {string[]} ids  'rec:<recordId>'
 * @returns {Map<string, number>} 键同入参
 */
export function scoreRecordsByVector(userId, queryVector, ids) {
  const raw = (ids || []).filter((id) => String(id).startsWith(RECORD_ID_PREFIX)).map((id) => String(id).slice(RECORD_ID_PREFIX.length));
  const scored = vectors.score(userId, queryVector, raw);
  const out = new Map();
  for (const [id, s] of scored) out.set(`${RECORD_ID_PREFIX}${id}`, s);
  return out;
}

export default {
  renderRecordLine, recordEventTime, recordOwnerLang, indexRecord, scheduleRecordIndex, settleRecordIndex, removeRecordIndex,
  recordIndexStatus, reindexRecords, searchRecordsByKeyword, searchRecordsByVector, scoreRecordsByVector, RECORD_ID_PREFIX,
};
