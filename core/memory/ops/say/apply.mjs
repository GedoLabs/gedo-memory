// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (c) 2026 GEDO PTE. LTD.
/**
 * 「说一句就改」动手的那一半：POST /v1/memory/command/apply 收的几种改法。
 * 不调模型。先整批核一遍（写得对不对、是不是他的、现在还能不能改），有一处不对整批不做；核过了一条一条做，
 * 走的是页面上手动改的那几条路，写同一份数据。做完回一个撤销凭据（./undo.mjs）。
 *
 *   memory.add    { set: { content_raw, …memory.edit 的几格 } }         记成新的一条
 *   memory.edit   { episode_id, set: { content_raw?, event_time?, nature?, dimensions?, entity_ids?, tags?, life_event?, plan_outcome?, impact_score?, outside_ai_excluded? } }
 *   capture.edit  { capture_id, set: { content?, event_time?, nature?, dimensions? } }   还没点头的，改完还在单子上；待办那种是 { title?, due_date? }
 *   capture.drop  { capture_id }                                       单子上这一条不要
 *   basics.set    { field, value, since? }                             九项基础事实，加 location（现居）、profession（现在在做）；null＝清掉
 *                 这两样有一段日子还开着，页面上读的就是那一段：since（从什么时候，YYYY 或 YYYY-MM）没给回 since_needed，给了写成一段日子
 *   skill.set     { label, dimension }                                 dimension 给 null＝不算
 *   period.put    { period_id?, set }                                  不给 period_id 是新加；给 drv_… 是把那条草稿收下
 *   period.drop   { period_id }
 *   entity.edit   { entity_id?, set: { name?, relation?, aliases?, facts?: { 键: 值|null }, note?, span?, relations?, persona_nickname?, entity_type?, emoji?, dimensions?, tags?, trust? } }
 *                 facts 只动写到的那几样；不给 entity_id 是新加一张，没写 entity_type 是人物卡
 *   portrait.say  { text }                                             画像那段话哪里不对：记成一条「你说的」，当晚重写时照着来
 *   gedo.back     { change_id }                                        Gedo 动过的一处退回去（./changes.mjs）
 *   undo.token    { token }                                            撤掉前面某一次
 *
 * 清掉写 null，名单写 [] 也行（「到什么时候」空着是还在继续）：写坏了的一格回 400，不当成清掉。
 */
import { Readable } from 'node:stream';
import { isDeepStrictEqual } from 'node:util';
import { addRemark, waitingRemarks } from '../../src/memory/engines/identity-engine.mjs';
import { langOf } from '../../src/memory/engines/i18n.mjs';
import { closedVersionsOf } from '../../src/memory/closed-outside.mjs';
import { ENTITY_FACT_TEMPLATES, factKeyLabel } from '../../src/memory/entity-registry.mjs';
import * as EntitySummary from '../../src/memory/entity-summary.service.mjs';
import { withMentions } from '../../src/memory/entity-usage.mjs';
import { processCaptureDecisions } from '../../src/memory/inbox.service.mjs';
import { PERIOD_PEOPLE_KINDS, episodeById, keepOwnSkills, mergeBasics, normalizePeriodInput, skillKey } from '../../src/memory/memory-file.service.mjs';
import { FICTIONAL_TAGS, LIFE_DIMENSIONS, normalizeEventTime, normalizeLifeEvent } from '../../src/memory/types.mjs';
import { captureToCandidate } from '../../src/services/conversation.service.mjs';
import { ENTITY_TYPES, normalizePersonSpan, normalizeRelationHistory } from '../../store.slice.mjs';
import { FACT_KEY_LABELS } from '../waiting.mjs';
import { createUndo, fail, worldAgain } from './undo.mjs';

export const MAX_OPS = 20;
/** 界面上「事件 / 状态 / 计划 / 观点」各落成哪个类型（两端 TYPE_OF_NATURE 同一条）。 */
export const TYPE_OF_NATURE = Object.freeze({ event: 'key_event', state: 'important_info', plan: 'date_reminder', view: 'personal_trait' });
/** 现居、现在在做不在 basics 里，记在这两格；有时期的读时期。 */
export const PLAIN_FACTS = Object.freeze(['location', 'profession']);
/** 这两样各看哪几种日子；写新的一段用头一种。 */
const PERIODS_OF = { location: ['residence'], profession: ['stage', 'work', 'school'] };
/** 这两样是一份名单，整份写。 */
export const PEOPLE_FACTS = Object.freeze(['family', 'siblings']);
const OWN_SKILLS_MAX = 200;
/** 一笔里说「改的是哪一行、哪一格」的几样，都是一串字。 */
const POINTERS = ['episode_id', 'capture_id', 'entity_id', 'period_id', 'change_id', 'token', 'field'];

export const isFictional = (ep) => ep.source === 'world' || (ep.tags || []).some((t) => FICTIONAL_TAGS.includes(t));
/** 'YYYY' / 'YYYY-MM' / 'YYYY-MM-DD'，而且真有这一天。 */
export function isDay(v) {
  if (!/^\d{4}(-\d{2}(-\d{2})?)?$/.test(v)) return false;
  const at = new Date(v.padEnd(10, '-01'));
  return !Number.isNaN(at.getTime()) && at.toISOString().slice(0, v.length) === v;
}

const text = (v, max) => (typeof v === 'string' && v.trim() && v.trim().length <= max ? v.trim() : undefined);
const oneOf = (list) => (v) => (list.includes(v) ? v : undefined);
const orNull = (fn) => (v) => (v === null ? null : fn(v));
const words = (max) => (v) => text(v, max);
const asIs = (v) => v; // 引擎自己会核、写错了抛 bad_* 的那几格
/** 一个名字，或者 { name, entity_id }。 */
const named = (max) => (v) => (typeof v === 'string' ? text(v, max) : text(v?.name, max) && (v.entity_id == null || text(v.entity_id, 80)) ? v : undefined);
const people = (v) => (Array.isArray(v) && v.length <= 20 && v.every((p) => named(40)(p) && (p.relation == null || typeof p.relation === 'string')) ? v : undefined);
/** 引擎收拾过的这一份里，他写了的几格都还在才算：认不出的年份、倒着的起止，不悄悄丢掉。空着的是没写。 */
const kept = (said, out, keys) => (keys.every((k) => said[k] == null || said[k] === '' || out?.[k] != null) ? out : undefined);
const strings = (most, len) => (v) => (Array.isArray(v) && v.length <= most && v.every((x) => text(x, len)) ? [...new Set(v.map((x) => x.trim()))] : undefined);
const dims = (most) => (v) => (Array.isArray(v) && v.length <= most && v.every((d) => LIFE_DIMENSIONS.includes(d)) ? [...new Set(v)] : undefined);
const nature = oneOf(Object.keys(TYPE_OF_NATURE));
/** 整份写的几格：null 和 [] 一样，都是清空。 */
const LISTS = ['dimensions', 'entity_ids', 'tags', 'aliases', 'relations'];

/** 名单里没写「连着哪张卡」的，照名字从原来那一份带回来（World 认得这位家人是谁靠它）；写了 null 才是去掉。 */
function linked(list, had) {
  const left = [...had];
  return list.map((p) => {
    const said = typeof p === 'string' ? { name: p } : p;
    const i = left.findIndex((x) => x.name === String(said?.name ?? '').trim());
    return i < 0 ? said : { ...left.splice(i, 1)[0], ...said };
  });
}

const FACT_KEYS = Object.fromEntries(Object.entries(ENTITY_FACT_TEMPLATES).map(([type, rows]) => [type,
  new Map(rows.flatMap(({ key }) => [key, factKeyLabel(key), ...Object.values(FACT_KEY_LABELS).map((names) => names[key])].map((name) => [name.toLowerCase(), key])))]));
/** 这类卡上现成的几样，写成页面上的名字（「生日」「Birthday」「誕生日」）也认：是同一格，不另起一格。别的照写的。 */
export const factKey = (type, k) => FACT_KEYS[type]?.get(k.trim().toLowerCase()) ?? k;

/** 卡上的几样：说到的改掉（null＝去掉），没说到的一条不动。同名的原来有两条，留一条。 */
function withFacts(type, have, said) {
  const left = new Map(Object.entries(said).map(([k, v]) => [factKey(type, k), v]));
  const touched = new Set(left.keys());
  const rows = have.flatMap((f) => {
    const k = factKey(type, f.k);
    if (!touched.has(k)) return [f];
    const v = left.get(k) ?? null;
    left.delete(k);
    return v === null ? [] : [{ k, v }];
  });
  return [...rows, ...[...left].filter(([, v]) => v !== null).map(([k, v]) => ({ k, v }))];
}

/** @param {{ store: object, memory: object, changes: object, find: (method: string, path: string) => object }} deps  find＝同一张路由表里取一条（手动改走的就是它们） */
export function createApply({ store, memory, changes, find }) {
  const undo = createUndo({ store, memory });

  const cards = (v, userId) => (Array.isArray(v) && v.length <= 10 && v.every((id) => store.getEntity(userId, id)) ? [...new Set(v)] : undefined);
  const EPISODE = {
    content_raw: (v) => text(v, 4000), nature, dimensions: dims(3), entity_ids: cards, tags: strings(20, 40), plan_outcome: orNull(oneOf(['done', 'missed'])),
    impact_score: (v) => (typeof v === 'number' && v >= 0 && v <= 1 ? v : undefined),
    // 只对外面的 AI 关上，智伴照样能用（../../src/memory/closed-outside.mjs）
    outside_ai_excluded: (v) => (typeof v === 'boolean' ? v : undefined),
    // precision 说只到哪一档，就只留到那一档
    event_time: orNull((v) => (isDay(v?.value) && (!v.end || isDay(v.end.value)) ? kept(v, normalizeEventTime({ value: v.value.slice(0, { year: 4, month: 7 }[v.precision]), end: v.end }), ['end']) : undefined)),
    // 哪一类、大不大，写了「之后有什么不一样」才带那一格（null 清掉）：地点这些是整理时算出来的，写进来会把它们冲掉
    life_event: orNull((v) => {
      const e = normalizeLifeEvent(v);
      if (!e || !['major', 'minor'].includes(v.level ?? 'major')) return undefined;
      const { transition: said = null } = v;
      const transition = said === null ? null : 'to' in Object(said) || 'from' in Object(said) ? kept(said, e.transition, ['from', 'to']) : undefined;
      return transition === undefined ? undefined : { kind: e.kind, level: v.level ?? 'major', ...('transition' in v ? { transition } : {}) };
    }),
  };
  const CAPTURE = {
    content: EPISODE.content_raw, nature, dimensions: dims(3), event_time: EPISODE.event_time,
    title: (v) => text(v, 120), due_date: orNull((v) => (v?.length === 10 && isDay(v) ? v : undefined)),
  };
  /** 哪种候选能改哪几格：别的种类（事实、时期、整理……）说的不是一句话，点进去改。 */
  const CAPTURE_KEYS = { memory: ['content', 'nature', 'dimensions', 'event_time'], task: ['title', 'due_date'] };
  const ENTITY = {
    name: (v) => text(v, 60), relation: orNull((v) => text(v, 30)), note: orNull((v) => text(v, 2000)),
    aliases: strings(12, 40), persona_nickname: orNull((v) => text(v, 30)), entity_type: oneOf([...ENTITY_TYPES]),
    emoji: orNull((v) => text(v, 16)), dimensions: dims(LIFE_DIMENSIONS.length), tags: strings(20, 40), trust: oneOf(['low', 'med', 'high']),
    facts: (v) => (v && typeof v === 'object' && !Array.isArray(v) && Object.keys(v).length && Object.entries(v).every(([k, x]) => text(k, 40) && (x === null || text(x, 500))) ? v : undefined),
    span: orNull((v) => kept(Object(v), normalizePersonSpan(v), ['from', 'to', 'end']) ?? undefined),
    relations: (v) => {
      if (isDeepStrictEqual(v, [])) return null;
      const rows = normalizeRelationHistory(v);
      return rows && rows.length === v.length && v.every((r) => text(r.relation, 30) && kept(r, normalizeRelationHistory([r])[0], ['to'])) ? rows : undefined;
    },
  };
  // 引擎把写坏了的当成空的，那样会清掉原来的：先在这儿拦下
  const FACT = {
    location: orNull(words(60)), profession: orNull(words(60)), call_me: orNull(words(30)), birth: asIs, gender: orNull(words(40)), marital: orNull(words(40)),
    hometown: orNull(named(60)), birthplace: orNull(named(60)), parents_city: orNull(named(60)), family: orNull(people), siblings: orNull(people),
  };
  const PERIOD = {
    kind: asIs, label: words(60), start: asIs, end: asIs, place: orNull(named(60)), org: orNull(named(60)), entity_ids: cards, employment_form: orNull(words(40)),
  };
  /** 只收认识的几格，每一格都得写对。 */
  function shape(rules, set, userId) {
    const keys = Object.keys(set && typeof set === 'object' ? set : {});
    const out = Object.fromEntries(keys.map((k) => [k, Object.hasOwn(rules, k) ? rules[k](set[k] === null && LISTS.includes(k) ? [] : set[k], userId) : undefined]));
    if (!keys.length || Object.values(out).includes(undefined)) throw fail('invalid_op');
    return out;
  }
  const shaped = (fn) => { try { return fn(); } catch (e) { throw e.status ? e : fail(/^bad_/.test(e.message) ? e.message : 'invalid_op'); } };

  /** 走同一张路由表里的那一条，和页面上点的一样。from＝他发来的那个请求，记安全记录的那几条要看是哪台设备。 */
  async function call(user, method, path, params, body, from = {}) {
    let status = 0; let out = '';
    const res = { setHeader() {}, writeHead(s) { status = s; return res; }, write(x) { out += x; }, end(x) { out += x ?? ''; } };
    // 那几条路由读请求体只认流
    const req = Object.assign(Readable.from(body === undefined ? [] : [Buffer.from(JSON.stringify(body))]), { method, url: '', headers: from.headers || {}, socket: from.socket });
    await find(method, path).handler(req, res, { user, params, u: new URL('http://in-process/') });
    const row = JSON.parse(out || 'null');
    if (status !== 200) throw fail(row?.error || 'failed', status);
    return row;
  }
  const patch = (user, id, body) => call(user, 'PATCH', '/v1/me/episodes/:id', { id }, body);
  /** 正文以外的几格，就地改。 */
  const mark = (user, row, flags) => (Object.keys(flags).length ? patch(user, row.id, { ...flags, ...(flags.nature ? { type: TYPE_OF_NATURE[flags.nature] } : {}) }) : row);
  /** 记下新的一条，原话照写；是哪天、归到哪一面，那条路由自己会看。 */
  async function jot(user, said, also) {
    const row = await call(user, 'POST', '/v1/memory/episodes', {}, { type: TYPE_OF_NATURE.state, content_raw: said });
    also('new_episode', row.id);
    return row;
  }
  const card = (user, id) => withMentions([store.getEntity(user.id, id)], memory.listEpisodes(user.id, { limit: 100000, includeExcluded: true }))[0];
  /** 他说的是哪一行。不是他的抛 404；换过版本了、点过头了抛 409；平行人生和世界里的不在这儿改。 */
  const open = {
    episode(userId, id) {
      const ep = episodeById(userId, id);
      if (!ep) throw fail('not_found', 404);
      if (!['active', 'provisional'].includes(ep.status || 'active')) throw fail('changed', 409);
      if (isFictional(ep)) throw fail('not_editable', 409);
      return ep;
    },
    capture(userId, id) {
      const c = store.getCapture(userId, id);
      if (!c) throw fail('not_found', 404);
      if (c.status !== 'pending') throw fail('changed', 409);
      return c;
    },
    period(userId, id) {
      const p = memory.listPeriods(userId).periods.find((x) => x.id === id);
      if (!p) throw fail('not_found', 404);
      return p;
    },
    entity(userId, id) {
      const e = store.getEntity(userId, id);
      if (!e) throw fail('not_found', 404);
      return e;
    },
    /** 现居、现在在做：还开着的那一段日子，开始得最晚的在前。 */
    going: (userId, field) => memory.listPeriods(userId).periods.filter((p) => p.status === 'confirmed' && PERIODS_OF[field].includes(p.kind) && !p.end)
      .sort((a, b) => b.start.value.localeCompare(a.start.value))[0],
  };
  /** 基础事实，照页面上读的给：有一段日子还开着的，现居、现在在做就是那一段的名字。 */
  const facts = (userId) => {
    const { basics = {}, ...rest } = memory.getProfile(userId).core_identity || {};
    return { basics, ...Object.fromEntries(PLAIN_FACTS.map((k) => [k, open.going(userId, k)?.label ?? rest[k] ?? null])) };
  };
  const profileRow = [['profile', '']];

  const OPS = {
    'memory.add': {
      check(userId, { set }) {
        const next = shape(EPISODE, set, userId);
        if (!next.content_raw) throw fail('invalid_op');
        return { set: next };
      },
      rows: () => [],
      async run(user, { set: { content_raw, ...flags } }, also) {
        const row = await mark(user, await jot(user, content_raw, also), flags);
        return { id: row.id, row };
      },
    },
    'memory.edit': {
      check(userId, { episode_id, set }) {
        const { id } = open.episode(userId, episode_id);
        const next = shape(EPISODE, set, userId);
        // 打开的时候，关着的旧说法跟着打开：撤要连它们一起关回去
        const versions = next.outside_ai_excluded === false
          ? closedVersionsOf(memory.listEpisodes(userId, { limit: 1_000_000, includeExcluded: true, includeSuperseded: true }), id).map((ep) => ep.id) : [];
        return { id, set: next, versions };
      },
      rows: ({ id, versions }) => [id, ...versions].map((x) => ['episode', x]),
      async run(user, { id, set: { content_raw, ...flags } }, also) {
        const cur = episodeById(user.id, id);
        let row = cur;
        if (content_raw && content_raw !== cur.content_raw) {
          row = await patch(user, id, { content_raw });
          // 改正文是生成新的一版，这几格那条路不带过去；说的是谁、在哪儿，新的这句里还提着才带
          const still = (x) => x?.name && content_raw.includes(x.name);
          const carry = Object.entries(cur).filter(([k, v]) => v != null && (['nature', 'plan_outcome', 'valid_at', 'invalid_at'].includes(k) || (['subject', 'place'].includes(k) && still(v))));
          if (carry.length) row = memory.setEpisodeFlag(user.id, row.id, { put_back: Object.fromEntries(carry) }, { actor: 'user' });
        }
        row = await mark(user, row, flags);
        if (row.id !== id) also('new_episode', row.id);
        return { id: row.id, row };
      },
    },
    'capture.edit': {
      check(userId, { capture_id, set }) {
        const c = open.capture(userId, capture_id);
        const next = shape(CAPTURE, set, userId);
        if (!Object.keys(next).every((k) => CAPTURE_KEYS[c.kind]?.includes(k))) throw fail('not_editable', 409);
        return { id: c.id, set: next };
      },
      rows: ({ id }) => [['capture', id]],
      run(user, { id, set }) {
        const { payload } = store.getCapture(user.id, id);
        const row = store.updateCapture(user.id, id, { payload: { ...payload, ...set, ...(set.nature ? { type: TYPE_OF_NATURE[set.nature] } : {}) } });
        return { id, row: captureToCandidate(row, langOf(user.id)) }; // 和单子上那一条的 candidate 一个样
      },
    },
    'capture.drop': {
      check: (userId, { capture_id }) => ({ id: open.capture(userId, capture_id).id }),
      rows: () => [],
      async run(user, { id }, also) {
        const r = await processCaptureDecisions(user, [{ id, decision: 'reject' }]);
        if (r.failed?.length) throw fail(r.failed[0].error || 'failed');
        also('dropped_capture', id);
        return { id };
      },
    },
    'basics.set': {
      check(userId, { field, value, since = null }) {
        const said = shape(FACT, { [field]: value })[field];
        if (PLAIN_FACTS.includes(field)) {
          const label = said;
          const cur = open.going(userId, field);
          if (cur && !since) throw fail('since_needed', 409);
          if (!since || (!cur && label === null)) return { field, value: label };
          const [kind] = PERIODS_OF[field];
          const [period_id, set] = label === null ? [cur.id, { end: since }]
            : label === cur?.label ? [cur.id, { start: since }]
              : [null, { kind, label, start: since, ...(kind === 'residence' ? { place: { name: label } } : {}) }];
          return { field, period: OPS['period.put'].check(userId, { period_id, set }) };
        }
        const next = PEOPLE_FACTS.includes(field) && said ? linked(said, facts(userId).basics[field] || []) : said;
        return { field, value: shaped(() => mergeBasics({}, { [field]: next })[field]) };
      },
      rows: () => profileRow,
      run(user, { field, value, period }) {
        if (period) OPS['period.put'].run(user, period);
        // 清空现居、现在在做：updateProfile 的合并跳过 null，这两格直接写
        else if (PLAIN_FACTS.includes(field)) {
          const p = memory.getProfile(user.id);
          p.core_identity[field] = value;
          memory.replaceProfile(user.id, p, { actor: 'user' });
        } else memory.updateProfile(user.id, { core_identity: { basics: { [field]: value } } }, { actor: 'user' });
        return { id: field, row: facts(user.id) };
      },
    },
    'skill.set': {
      check: (userId, { label, dimension }) => shape({ label: (v) => text(v, 40), dimension: orNull(oneOf(LIFE_DIMENSIONS)) }, { label, dimension }, userId),
      rows: () => profileRow,
      run(user, { label, dimension }) {
        const p = memory.getProfile(user.id);
        const sm = p.semantic_memory;
        sm.own_skills = [...(sm.own_skills || []).filter((s) => skillKey(s.label) !== skillKey(label)), { label, dimension, at: new Date().toISOString() }].slice(-OWN_SKILLS_MAX);
        memory.replaceProfile(user.id, keepOwnSkills(p), { actor: 'user' });
        return { id: label, row: { label, dimension } };
      },
    },
    'period.put': {
      check(userId, { period_id = null, set }) {
        const cur = period_id ? open.period(userId, period_id) : null;
        const draft = cur?.status === 'draft';
        // 草稿原样收下，一格都不用写
        const said = draft && isDeepStrictEqual(set, {}) ? {} : shape(PERIOD, set, userId);
        // 工作形式只有工作那种有：换成别的种类，没说到它也跟着去掉
        if (cur?.employment_form && 'kind' in said && said.kind !== 'work') said.employment_form ??= null;
        const next = shaped(() => normalizePeriodInput({ ...cur, ...said }));
        if (said.entity_ids && !PERIOD_PEOPLE_KINDS.includes(next.kind)) throw fail('invalid_op');
        if (draft) return { id: null, set: { ...next, from_draft: cur.id } };
        // 清空的那两格（身边有谁、工作形式）归一以后整个不在 next 里：照他写的交过去，不然等于没清
        return { id: cur?.id ?? null, set: Object.fromEntries(Object.keys(said).map((k) => [k, next[k] ?? said[k]])) };
      },
      rows: () => profileRow,
      run(user, { id, set }) {
        const saved = memory.savePeriod(user.id, set, { id });
        return { id: saved.id, row: { ...saved, status: 'confirmed' } };
      },
    },
    'period.drop': {
      check: (userId, { period_id }) => ({ id: open.period(userId, period_id).id }),
      rows: () => profileRow,
      run(user, { id }) { memory.deletePeriod(user.id, id); return { id }; },
    },
    'entity.edit': {
      check(userId, { entity_id = null, set }) {
        const cur = entity_id ? open.entity(userId, entity_id) : null;
        const next = shape(ENTITY, set, userId);
        // 从哪年认识的、关系变过只有人有：别的卡存不进去，不当做成了
        const type = next.entity_type ?? cur?.entity_type ?? 'person';
        if ((!cur && !next.name) || ((next.span || next.relations) && type !== 'person')) throw fail('invalid_op');
        return { id: cur?.id ?? null, set: next };
      },
      rows: ({ id }) => (id ? [['entity', id]] : []),
      run(user, { id, set: { facts: said, ...set } }, also) {
        const cur = id ? store.getEntity(user.id, id) : {};
        const saved = store.upsertEntity(user.id, {
          ...(id ? { id } : { entity_type: 'person' }), ...Object.fromEntries(Object.entries(set).map(([k, v]) => [k, v ?? ''])),
          ...(said ? { facts: withFacts(set.entity_type ?? cur.entity_type ?? 'person', cur.facts ?? [], said) } : {}),
        });
        if (!id) also('new_entity', saved.id);
        EntitySummary.markDirty(user.id, saved.id);
        return { id: saved.id, row: card(user, saved.id) };
      },
    },
    'portrait.say': {
      check: (_userId, { text: said }) => shape({ said: EPISODE.content_raw }, { said }),
      rows: () => [],
      async run(user, { said }, also) {
        const { id } = await jot(user, said, also);
        addRemark(user.id, id);
        return { id, row: waitingRemarks(user.id) };
      },
    },
    'gedo.back': {
      check: (userId, { change_id }, seen) => changes.open(userId, change_id, seen),
      rows: ({ rows }) => rows,
      async run(user, { id, back }, _also, from, seen) { await back(user, (method, path, params) => call(user, method, path, params, undefined, from), seen); return { id }; },
    },
    'undo.token': {
      check(userId, { token }) {
        const why = undo.problem(userId, token);
        if (why) throw fail(why, 409);
        return { token };
      },
      rows: () => [],
      async run(user, { token }) { await undo.undo(user, token); return {}; },
    },
  };

  /** 整批核一遍。回核过的一批；有一处不对抛 { code, status, index }。seen＝这一批里只算一次的（./changes.mjs）。 */
  function check(userId, ops, seen = {}) {
    return ops.map((o, index) => {
      try {
        const op = typeof o?.op === 'string' && Object.hasOwn(OPS, o.op) ? OPS[o.op] : null;
        if (!op || POINTERS.some((k) => o[k] != null && typeof o[k] !== 'string')) throw fail('invalid_op');
        return { op, name: o.op, args: op.check(userId, o, seen) };
      } catch (e) {
        throw Object.assign(e, { index });
      }
    });
  }

  // check 也给「听懂一句」用：听出来的每一笔先在这里过一遍，过不了的不拿给他看
  /** @returns {Promise<{ ok, applied, failed: [{ index, error }], done: [{ index, op, id, row }], undo: [{ op, token }]|null }>} */
  async function apply(user, ops, from) {
    const done = []; const failed = [];
    const seen = {};
    const all = check(user.id, ops, seen);
    const batch = undo.begin(user.id);
    for (const [index, { op, name, args }] of all.entries()) {
      try {
        done.push({ index, op: name, ...await batch.run(op.rows(args), (also) => op.run(user, args, also, from, seen)) });
      } catch (e) {
        if (!e?.status) console.error(`[say] ${name} failed:`, e?.message || e);
        failed.push({ index, error: e?.status ? e.code : 'failed' });
      }
    }
    const { cells, token } = batch.end();
    if (cells.some((c) => c.kind === 'profile' && isDeepStrictEqual(c.path.slice(0, 2), ['semantic_memory', 'life']))) worldAgain(user.id);
    return { ok: !failed.length, applied: done.length, failed, done, undo: token ? [{ op: 'undo.token', token }] : null };
  }
  return { open, check, apply };
}
