// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (c) 2026 GEDO PTE. LTD.
/**
 * 一句话，把经历、图鉴、生活记录、资料都找一遍（1.0「记忆」底下那个输入框；GET /v1/memory/find）。
 *
 * **只给本人看**：标了「不让 AI 提起」的照样找得到，所以这里不许接进对话工具、MCP、或者任何给模型的上下文。
 * 那些走 src/memory/recall.mjs，那边一条也不出；test/find.test.mjs 两头都钉着。
 *
 * 四类各找各的，哪一类读不出来就只少那一类（写进 failed）。字面上有的在前、新的在前；经历和记录再补几条意思相近的：
 * 拿问句的向量比，够近才要，门槛和智伴找记忆时是同一个（relevance-cutoff.mjs）。图鉴和资料只按字找：图鉴没有向量，
 * 资料一份几百块，边打字边比不起。
 */
import { embedQuery } from '../src/memory/embedding.mjs';
import { keywordScore, prepareKeywordQuery } from '../src/memory/keyword-score.mjs';
import { listConcepts, listNotes } from '../src/memory/knowledge-store.mjs';
import { keywordHitTerms } from '../src/memory/memory-file.service.mjs';
import { RECORD_ID_PREFIX, recordEventTime, scoreRecordsByVector } from '../src/memory/record-recall.mjs';
import { relevanceCutoff } from '../src/memory/relevance-cutoff.mjs';
import { listSources, readText } from '../src/memory/source-store.mjs';
import { accountTimezone } from '../src/lib/timezone.mjs';
import { dayKeyOf } from '../../kernel/platform/index.mjs';
import { whenOf } from './when.mjs';

export const GROUPS = Object.freeze(['memories', 'cards', 'records', 'sources']);

/** 意思相近的最多补几条：再往后就不相干了。 */
const NEAR_MAX = 10;
/** 问句的向量最多等多久；等不到就只按字找。 */
const EMBED_MS = 3000;
/** 资料的正文一次最多翻多少个字，从新的翻起；翻不到的只看标题。 */
const BODY_CHARS = 2_000_000;
/** 向量库一次最多认多少个编号（store/PgVectorIndex.mjs 的 score），多的分几次问。 */
const SCORE_IDS = 2000;
const SNIPPET = 120;
const ALL = 100000;

/** 让别人的请求插进来：清单和正文都是同步读的，大账号一口气找完要一两百毫秒。 */
const breathe = () => new Promise((next) => { setImmediate(next); });
const lower = (v) => String(v ?? '').toLowerCase();
const wordsOf = (q) => [...new Set(lower(q).split(/\s+/).filter(Boolean))].slice(0, 8);
const hasAll = (text, words) => words.every((w) => text.includes(w));
const hasAny = (text, words) => words.some((w) => text.includes(w));
const newest = (a, b) => b.at.localeCompare(a.at);
/** 一个字、一两个字母比不出意思。 */
const saysEnough = (q) => { const s = q.replace(/\s/g, ''); return /[^\x00-\x7f]/.test(s) ? [...s].length >= 2 : s.length >= 3; };
/** 一条记录的字段里写着的字，一层层翻到底；各种编号不算。 */
const leaves = (v) => (Array.isArray(v) ? v.flatMap(leaves)
  : v && typeof v === 'object' ? Object.entries(v).filter(([k]) => !/(^|_)id$/.test(k)).flatMap(([, x]) => leaves(x))
    : ['string', 'number'].includes(typeof v) ? [String(v)] : []);

/** 命中的那一小段。 */
function around(text, words) {
  const s = String(text || '');
  const low = lower(s);
  const at = Math.min(...words.map((w) => low.indexOf(w)).filter((i) => i >= 0), s.length);
  const from = at === s.length || at <= 40 ? 0 : at - 40;
  const cut = s.slice(from, from + SNIPPET).replace(/\s+/g, ' ').trim();
  return `${from ? '…' : ''}${cut}${from + SNIPPET < s.length ? '…' : ''}`;
}

/**
 * 字面上有的在前，意思相近的在后。
 * @param {Array<{ id: string, text: string, tags?: string[], at: string }>} rows  text 已小写
 * @param {Map<string, number>|null} sims  和问句的余弦；没有向量的不在里面，按共有的词算。null＝只按字找
 */
function rank(rows, { q, words }, sims) {
  const said = rows.filter((r) => hasAll(r.text, words)).sort(newest);
  if (!sims) return { said, near: [] };
  const skip = new Set(said);
  const close = relevanceCutoff(rows.filter((r) => sims.has(r.id)).map((r) => ({ r, vector_score: sims.get(r.id) }))
    .sort((a, b) => b.vector_score - a.vector_score)).map((x) => x.r);
  const asked = prepareKeywordQuery(q);
  const half = rows.filter((r) => !sims.has(r.id)).map((r) => ({ r, score: keywordScore(asked, r.text, r.tags) }))
    .filter((x) => x.score >= 1).sort((a, b) => b.score - a.score).map((x) => x.r);   // 1＝问句里的词至少有三分之一（满分 3）
  return { said, near: [...close, ...half].filter((r) => !skip.has(r)).slice(0, NEAR_MAX) };
}

/**
 * @param {object} d
 * @param {object} d.store   引擎的 Store()
 * @param {object} d.memory  getMemoryStore()
 * @param {{ error?: Function }} [d.log]
 */
export function createFind({ store, memory, log = console }) {
  async function closeness(userId, vector, ids) {
    const out = new Map();
    for (let i = 0; i < ids.length; i += SCORE_IDS) {
      for (const [id, score] of await memory.scoreEpisodesByVector(userId, vector, ids.slice(i, i + SCORE_IDS))) out.set(id, score);
    }
    return out;
  }

  // 每一类回 { said, near?, show, partial? }：找到的行（没整理过的）、怎么摆出来
  const LOOK = {
    async memories(userId, ask) {
      const { q, words, timezone, dimension, origin, sourceId, from, to } = ask;
      const rows = memory.listEpisodes(userId, { limit: ALL, includeExcluded: true, includeSuperseded: true, dimension, origin, sourceId })
        .filter((ep) => ep.status !== 'superseded')
        .map((ep) => { const when = whenOf(ep, timezone); return { id: ep.id, ep, when, at: `${when.at} ${ep.created_at}`, text: lower(ep.content_raw), tags: ep.tags }; })
        .filter(({ when }) => (!from || when.to >= from) && (!to || (when.from && when.from <= to)));
      const v = await ask.vector();
      return {
        ...rank(rows, ask, v && await closeness(userId, v, rows.map((r) => r.id))),
        show: ({ ep, when }, by) => ({ ...ep, hit: { by, terms: by === 'word' ? words : keywordHitTerms(q, ep.content_raw, ep.tags), date: when.date } }),
      };
    },

    async cards(userId, { words }) {
      const rows = store.listEntities(userId).map((c) => {
        const names = [c.name, ...c.aliases].map(lower).join('\n');
        const lines = [c.relation, c.note, ...c.facts.map((f) => f.v), c.ai_summary].map((x) => String(x || '').trim()).filter(Boolean);
        return { c, lines, named: hasAll(names, words), at: String(c.updated_at || ''), text: [names, ...lines, ...c.tags].map(lower).join('\n') };
      });
      return {
        said: rows.filter((r) => hasAll(r.text, words)).sort((a, b) => b.named - a.named || newest(a, b)),
        show: ({ c, lines }) => ({
          id: c.id, name: c.name, entity_type: c.entity_type, emoji: c.emoji || '', image_url: c.image_url || null, ai_excluded: c.ai_excluded,
          hit: { by: 'word', terms: words, text: around(lines.find((l) => hasAny(lower(l), words)) ?? lines[0], words) },
        }),
      };
    },

    async records(userId, ask) {
      const { q, words, timezone } = ask;
      const rows = (await store.listRecords(userId, { limit: ALL })).map((r) => {
        const lines = leaves(r.fields);
        const date = recordEventTime(r)?.value ?? dayKeyOf(r.created_at, timezone);
        return { id: `${RECORD_ID_PREFIX}${r.id}`, r, lines, date, at: `${date} ${r.created_at}`, text: lower([r.title, ...lines].join('\n')) };
      });
      const v = await ask.vector();
      return {
        ...rank(rows, ask, v && scoreRecordsByVector(userId, v, rows.map((x) => x.id))),
        show: ({ r, lines, date, text }, by) => {
          const why = by === 'word' && !hasAll(lower(r.title), words) ? lines.find((l) => hasAny(lower(l), words)) : null;
          return {
            id: r.id, kind: r.kind, title: r.title, fields: r.fields || {}, status: r.status || 'active', ai_excluded: r.ai_excluded === true,
            hit: { by, terms: by === 'word' ? words : keywordHitTerms(q, text), date, ...(why ? { text: around(why, words) } : {}) },
          };
        },
      };
    },

    async sources(userId, { words, timezone }) {
      const rows = [
        ...listNotes(userId, { limit: ALL }).map((n) => ({ id: n.id, kind: 'note', title: n.title, names: n.title, at: n.updated_at, body: () => n.body })),
        ...listConcepts(userId, { limit: ALL }).map((c) => ({ id: c.id, kind: 'concept', title: c.title, names: [c.title, ...c.aliases].join('\n'), at: c.updated_at, body: () => c.definition })),
        ...listSources(userId).map((s) => {
          const title = s.title || s.origin?.filename || s.origin?.url || '';
          return { id: s.id, kind: 'source', type: s.type, platform: s.platform, title, names: title, at: s.created_at, long: s.stats?.char_count || 0, body: () => readText(userId, s.id) };
        }),
      ];
      let left = BODY_CHARS;
      let partial = false;
      const said = [];
      for (const r of rows) {
        const named = hasAll(lower(r.names), words);
        let text = '';
        if (!named) {
          if (r.long > left) { partial = true; continue; }
          const body = String(r.body() || '');
          if (r.kind === 'source') { left -= body.length; await breathe(); }
          if (!hasAll(lower(`${r.names}\n${body}`), words)) continue;
          text = around(body, words);
        }
        said.push({ ...r, named, text });
      }
      return {
        partial,
        said: said.sort((a, b) => b.named - a.named || newest(a, b)),
        show: (r) => ({
          id: r.id, kind: r.kind, title: r.title, ...(r.kind === 'source' ? { type: r.type, platform: r.platform } : {}),
          hit: { by: 'word', terms: words, date: dayKeyOf(r.at, timezone), ...(r.text ? { text: r.text } : {}) },
        }),
      };
    },
  };

  /**
   * @param {string} userId
   * @param {object} ask
   * @param {string} ask.q
   * @param {number} [ask.limit]    每类先给几条
   * @param {number} [ask.offset]   从第几条起，配 only 往后翻
   * @param {readonly string[]} [ask.only]   只找哪几类
   * @param {boolean} [ask.wordsOnly]  只按字找、不算向量：边打字边筛时用
   * @param {string} [ask.dimension] 这五样只管经历：哪个方面
   * @param {string} [ask.origin]    怎么来的（chat / manual / import）
   * @param {string} [ask.sourceId]  出自哪份资料
   * @param {string} [ask.from]      什么时候，YYYY-MM-DD，两头都算
   * @param {string} [ask.to]
   * @returns {Promise<{ q: string, total: number, groups: object[], failed?: string[] }>}  一类都没取到就抛
   */
  return async function find(userId, { q, limit = 3, offset = 0, only = GROUPS, wordsOnly = false, ...filters }) {
    let asked;   // 一次请求只算一回向量。null＝不按意思找；空数组＝没算出来
    const vector = () => (asked ??= (async () => {
      if (wordsOnly || !saysEnough(q)) return null;
      let timer;
      const late = new Promise((done) => { timer = setTimeout(done, EMBED_MS); });
      try { return await Promise.race([embedQuery(q), late]) || []; } catch { return []; } finally { clearTimeout(timer); }
    })());
    const ask = { ...filters, q, words: wordsOf(q), timezone: accountTimezone(store.getSettings(userId)), vector };
    if (only.includes('memories') || only.includes('records')) vector();   // 先起跑，读清单的工夫它也在算
    const groups = [];
    const failed = [];
    for (const id of GROUPS.filter((g) => only.includes(g))) {
      await breathe();
      try {
        const { said, near = [], show, partial } = await LOOK[id](userId, ask);
        const rows = [...said.map((r) => [r, 'word']), ...near.map((r) => [r, 'meaning'])];
        groups.push({ id, total: rows.length, by_word: said.length, items: rows.slice(offset, offset + limit).map(([r, by]) => show(r, by)), ...(partial ? { partial } : {}) });
      } catch (e) {
        log.error?.(`[memory] find ${id} failed:`, e?.message || e);
        failed.push(id);
      }
    }
    if (!groups.length) throw new Error('find: nothing could be read');
    return { q, total: groups.reduce((n, g) => n + g.total, 0), groups, ...(failed.length ? { failed } : {}) };
  };
}
