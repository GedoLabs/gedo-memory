// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (c) 2026 GEDO PTE. LTD.
/**
 * 「等你确认」里记忆这一块有什么。
 *
 * 纯函数：收件箱快照（buildInboxSnapshot）、情节、推测进来，归成「听你说的 / 画像变更 / 成批的 / 年份对不上 / 拿不准 /
 * 日子过了的计划 / 推测 / 已经收下的」出去。真引擎（./added.mjs）与假实现（../contract/fake.mjs）共用，归类只有这一份。
 *
 * 每条候选写成的那一句也在这里：它要按候选的种类和正文来拼，只有记忆这边认得。栏目名、按钮、批的名字归 chat 写。
 */
import { createHash, randomBytes } from 'node:crypto';
import { langKey, periodText, basicsCandidate } from './proposals.mjs';
import { preferenceSuggestContent, PREFERENCE_COPY } from '../src/memory/preference-suggest-copy.mjs';
import { findLifeConflicts, yearOfEpisode } from '../src/memory/engines/life-conflicts.mjs';
import { canonicalFactKey, cleanRelationValue } from '../src/memory/entity-relation.mjs';
import { EPISODE_TYPES, LIFE_DIMENSIONS } from '../src/memory/types.mjs';

/** 年份对不上的、拿不准的，加起来一次最多摆几条；日子过了的计划也是（两端现在都是 3，处理掉一条补下一条）。 */
export const CHECK_AT_ONCE = 3;
/** 一行最多带多少字：够看清是什么，全文点开再取。 */
const TEXT_MAX = 600;
/** 一批先露几条。 */
const PREVIEW = 3;

/** 搬来的清单按类分节的先后（packages/api-contract/src/memory-move.ts 的 MEMORY_MOVE_GROUP_ORDER，test/waiting-parity.test.mjs 对拍）。 */
export const MOVE_GROUP_ORDER = Object.freeze(['identity', 'preference', 'interest', 'work', 'project', 'goal', 'health', 'person', 'event', 'date', 'other', 'instruction']);
/** 不是搬家清单的，按候选种类分节；先后照这个。 */
export const KIND_GROUP_ORDER = Object.freeze(['memory', 'task', 'card', 'record', 'preference', 'reply', 'life', 'decision', 'procedure', 'merge', 'archive', 'other']);
const GROUP_OF_KIND = Object.freeze({
  memory: 'memory', task: 'task', entity_fact: 'card', entity_suggest: 'card', record_suggest: 'record', preference_suggest: 'preference',
  reply_preference_suggest: 'reply', basics_suggest: 'life', period_suggest: 'life', event_correction_suggest: 'life',
  decision_suggest: 'decision', procedure_suggest: 'procedure', organize_merge: 'merge', organize_archive: 'archive',
});

// 图鉴事实的键名：与两端 lifeView.keyLabels（packages/i18n-messages 的 mobile.json）一字不差，test/waiting-parity.test.mjs 对拍
export const FACT_KEY_LABELS = Object.freeze({
  zh: { birthday: '生日', personality: '性格', likes: '喜好', how_we_met: '怎么认识', breed: '品种', brand: '品牌', model: '型号', acquired_at: '入手时间', meaning: '对我的意义', city: '城市', period: '时期', when: '发生时间', my_role: '我的角色', impact: '影响', joined_at: '加入时间' },
  en: { birthday: 'Birthday', personality: 'Personality', likes: 'Likes', how_we_met: 'How we met', breed: 'Breed', brand: 'Brand', model: 'Model', acquired_at: 'Acquired', meaning: 'Meaning', city: 'City', period: 'Period', when: 'When', my_role: 'My role', impact: 'Impact', joined_at: 'Joined' },
  ja: { birthday: '誕生日', personality: '性格', likes: '好きなもの', how_we_met: '出会い', breed: '品種', brand: 'ブランド', model: '型番', acquired_at: '入手時期', meaning: '意味', city: '都市', period: '時期', when: '時期', my_role: '役割', impact: '影響', joined_at: '加入時期' },
});

const W = {
  zh: {
    colon: '：', comma: '，', fact: (n, f, v) => `${n}的${f}：${v}`, relation: (n, v) => `${n}是你的${v}`, card: (n) => `给「${n}」建一张卡`,
    record: (t) => `把「${t}」记成一条生活记录`, merge: (n, t) => `${n} 条说的是同一件事，合成一条：${t}`, archive: (t) => `很久没用到，不再提起：${t}`,
  },
  en: {
    colon: ': ', comma: ', ', fact: (n, f, v) => `${n}, ${f.toLowerCase()}: ${v}`, relation: (n, v) => `${n} is your ${v}`, card: (n) => `Make a card for ${n}`,
    record: (t) => `Keep “${t}” as a life record`, merge: (n, t) => `${n} memories say the same thing. Merge into one: ${t}`, archive: (t) => `Unused for a long time. Stop bringing it up: ${t}`,
  },
  ja: {
    colon: '：', comma: '、', fact: (n, f, v) => `${n}の${f}：${v}`, relation: (n, v) => `${n}はあなたの${v}`, card: (n) => `「${n}」のカードを作る`,
    record: (t) => `「${t}」を生活記録として残す`, merge: (n, t) => `${n} 件は同じことです。1 件にまとめる：${t}`, archive: (t) => `長く使っていない記憶。もう持ち出さない：${t}`,
  },
};

const ms = (v) => { const t = Date.parse(v || ''); return Number.isFinite(t) ? t : null; };
const clip = (v, max = TEXT_MAX) => { const s = String(v ?? '').replace(/\s+/g, ' ').trim(); return s.length > max ? `${s.slice(0, max - 1)}…` : s; };
const compact = (o) => Object.fromEntries(Object.entries(o).filter(([, v]) => v !== null && v !== undefined && v !== '' && !(Array.isArray(v) && !v.length)));
/** 候选里拼好的那几句用「 · 」隔开（老客户端的写法）；新的地方不用中间点，头一段后面用冒号，其余用逗号。 */
const undot = (s, w) => { const [head, ...rest] = String(s ?? '').split(' · '); return rest.length ? `${head}${w.colon}${rest.join(w.comma)}` : head; };
/** 去掉打头的那个类名（「基础事实 · 性别：女」→「性别：女」）。 */
const dropHead = (s) => String(s ?? '').split(' · ').slice(1).join(' · ') || String(s ?? '');

/** 一组说同一件事的里面，要并进留下那条的几条（旧候选只有一条 drop）。 */
const dropsOf = (o) => (o?.drops?.length ? o.drops : o?.drop ? [o.drop] : []);

/** 一条候选写成一句。`c` 是 captureToCandidate 的回值；`payload()` 取候选原行里的那份（时期、决定、偏好要的几格只在里面，别的种类用不到就不取）。 */
export function candidateText(c, payload, lang) {
  const w = W[langKey(lang)];
  const p = ['preference_suggest', 'basics_suggest', 'period_suggest', 'decision_suggest'].includes(c?.kind) ? payload?.() || {} : {};
  switch (c?.kind || 'memory') {
    case 'entity_fact': {
      const name = String(c.entity_name || '').trim(); const key = String(c.fact_key || '').trim(); const value = String(c.fact_value || '').trim();
      if (!name || !key || !value) return clip(c.content || name);
      // 关系写成「小雨是你的妻子」，不写成「小雨的关系：妻子」
      if (canonicalFactKey(key) === 'relation') return clip(w.relation(name, cleanRelationValue(value)));
      const labels = FACT_KEY_LABELS[langKey(lang)];
      return clip(w.fact(name, Object.hasOwn(labels, key) ? labels[key] : key, value));
    }
    case 'entity_suggest': return clip(c.entity_name ? w.card(c.entity_name) : c.content);
    case 'record_suggest': return clip(c.title ? w.record(c.title) : c.content);
    case 'preference_suggest': {
      const line = preferenceSuggestContent({ ...p, quote: '' }, langKey(lang));
      const head = `${PREFERENCE_COPY[langKey(lang)].kind} · `;
      return clip(line.startsWith(head) ? line.slice(head.length) : line);
    }
    case 'basics_suggest': return clip(p.field ? dropHead(basicsCandidate({ field: p.field, value: p.value, lang }).payload.content) : undot(c.content, w));
    case 'period_suggest': return clip(p.period ? dropHead(periodText(p.period, { formOnly: Boolean(p.target_id), lang })).split(' · ').join(w.comma) : undot(c.content, w));
    case 'decision_suggest': return clip(p.decision?.chosen ? [p.decision.question, p.decision.chosen].filter(Boolean).join(w.colon) : undot(c.content, w));
    case 'event_correction_suggest': return clip(undot(c.content, w));
    case 'organize_merge': {
      const o = c.organize || {};
      return clip(w.merge(dropsOf(o).length + 1, clip(o.keep?.content, 160)));
    }
    case 'organize_archive': return clip(w.archive(clip(c.organize?.episode?.content, 160)));
    default: return clip(c?.title || c?.content);
  }
}

const isMemory = (c) => !c.kind || c.kind === 'memory';
/** 能改哪一格：记忆和回复偏好改正文，待办改标题；别的不能改（收下时按字段落，改正文没有用）。记忆另能改类型、归哪几类：带着现在的值。 */
function editOf(c, payload) {
  if (c.kind === 'task') return { field: 'title', max: 120 };
  if (isMemory(c)) {
    return { field: 'content', max: 2000, type: EPISODE_TYPES.includes(c.type) ? c.type : 'important_info', dimensions: (payload?.()?.dimensions || []).filter((d) => LIFE_DIMENSIONS.includes(d)) };
  }
  return c.kind === 'reply_preference_suggest' ? { field: 'content', max: 2000 } : null;
}
const RISKS = ['instruction_like', 'promo_like', 'sensitive', 'mentions_people'];
const risksOf = (r) => RISKS.filter((k) => (Array.isArray(r?.[k]) ? r[k].length > 0 : !!r?.[k]));

/**
 * 收下以后会挂到哪几张卡上（卡的编号）；说不出回空的。照 inbox.service 收下那一刻的认法：候选上记着编号的照编号，只有名字的按名字找
 * 现有的卡（`cardOf(name)` 回编号或 null）。还没有卡、要先立一张的，现在说不出编号。
 */
function cardsOf(c, payload, cardOf) {
  const named = c.kind === 'entity_fact' || c.kind === 'entity_suggest' ? c.entity_name : isMemory(c) ? c.person_name : '';
  const kept = isMemory(c) ? payload()?.entity_ids : null;
  return [...new Set([c.entity_id || (named ? cardOf(named) : null), ...(Array.isArray(kept) ? kept : [])].filter((id) => typeof id === 'string' && id))];
}

/** 一条候选。`captureOf(id)` 是候选原行，`cardOf(name)` 是这个名字现有的那张卡的编号。 */
function rowOf(item, { captureOf, cardOf, lang }) {
  const c = item.candidate || {};
  const payload = () => captureOf(item.id)?.payload;
  const cards = cardsOf(c, payload, cardOf);
  const text = candidateText(c, payload, lang);
  // 搬家清单的证据就是那一行自己；和正文一样的不再摆一遍
  const quote = c.category ? '' : clip(c.pref_quote || c.evidence?.find((e) => e?.excerpt)?.excerpt, 200);
  return compact({
    id: item.id, kind: c.kind || 'memory', text,
    // 待办、做法另有说明的那一段；别的种类正文就是 text
    detail: c.title && c.content && c.content !== c.title && ['task', 'procedure_suggest'].includes(c.kind) ? clip(c.content, 300) : '',
    quote: quote && quote !== text && quote !== clip(c.content, 200) ? quote : '',
    at: item.created_at || null, expires_at: item.expires_at || null, due_date: c.kind === 'task' ? c.due_date : null,
    edit: editOf(c, payload), risk: risksOf(item.gate_risk),
    importance: ['core', 'high'].includes(item.importance) ? item.importance : null,
    replaces: (item.supersedes || []).map((s) => clip(s.excerpt, 160)),
    folds: c.kind === 'organize_merge' ? dropsOf(c.organize).map((d) => clip(d.content, 160)) : [],
    // 收下以后还会顺手做的：记到这个人的卡片上；这条事实挂的那张卡还没有，会先立一张
    person: isMemory(c) ? clip(c.person_name, 60) : '',
    new_card: c.kind === 'entity_fact' && !cards.length ? clip(c.entity_name, 60) : '',
    category: c.category,
    entity_ids: cards,
  });
}

const agentKey = (a) => createHash('sha1').update(String(a?.label || a?.host || a?.type || '')).digest('hex').slice(0, 10);

/** 这条归哪一批；不成批的回 null。来路的分法照 buildInboxSnapshot 的 origin，这里只再分到「哪一份」。 */
export function batchKeyOf(item) {
  switch (item.origin) {
    case 'import': return `import.${item.source_id}`;
    case 'agent': return `agent.${agentKey(item.agent)}`;
    case 'world': case 'review': case 'organize': case 'provisional': return item.origin;
    // .gmp 包里带来的偏好没有来源编号，快照里落在对话那一组；它是搬来的，不是你说的
    case 'chat': return item.candidate?.source === 'gmp_import' ? 'import.gmp' : null;
    default: return null;
  }
}

/** 收下以后能不能整批撤：已经在用的不能——撤销会把在用的那条删掉，比收下之前还少一条。 */
export const batchUndoable = (kind) => kind !== 'provisional';

function groupsOf(rows, moved) {
  const order = moved ? MOVE_GROUP_ORDER : KIND_GROUP_ORDER;
  const by = new Map(order.map((g) => [g, []]));
  for (const r of rows) {
    const g = moved ? r.category || 'other' : GROUP_OF_KIND[r.kind] || 'other';
    (by.get(g) || by.get('other')).push(r);
  }
  return [...by].filter(([, list]) => list.length).map(([id, items]) => ({ id, items }));
}

/** 一批的抬头和内容。`items` 是同一批的快照条目，新的在前。 */
function batchOf(key, items, { captureOf, cardOf, nameOf, lang }) {
  const kind = key.split('.')[0];
  const rows = items.map((it) => rowOf(it, { captureOf, cardOf, lang }));
  const moved = kind === 'import' && rows.some((r) => r.category);
  const first = items[0];
  const by = {};
  for (const id of rows.flatMap((r) => r.entity_ids || [])) by[id] = (by[id] || 0) + 1;
  const ends = items.map((it) => ms(it.expires_at)).filter((t) => t != null);
  return {
    head: compact({
      key, kind, count: rows.length,
      name: kind === 'import' ? nameOf(first.source_id) : kind === 'agent' ? first.agent?.label || null : null,
      platform: items.find((it) => it.candidate?.platform)?.candidate.platform,
      moved: moved || null,
      risky: rows.filter((r) => r.risk).length || null,
      by_entity: Object.keys(by).length ? by : null,
      at: first.created_at || null,
      // 已经在用的不过期（没确认也照用）
      expires_at: kind !== 'provisional' && ends.length ? new Date(Math.min(...ends)).toISOString() : null,
      can_undo: batchUndoable(kind),
    }),
    groups: groupsOf(rows, moved),
    rows,
  };
}

/** 收件箱那一半：听你说的、画像变更、成批的。 */
export function shapeInbox(snapshot, { captureOf = () => null, cardOf = () => null, lang = 'en' } = {}) {
  const nameOf = (sid) => (snapshot.counts?.by_source || []).find((s) => s.source_id === sid)?.name || null;
  const heard = []; const changes = []; const byBatch = new Map();
  for (const it of snapshot.items || []) {
    if (it.conflict) {
      const show = (v) => clip(Array.isArray(v) ? v.map(String).join(W[langKey(lang)].comma) : v && typeof v === 'object' ? '' : v, 200);
      changes.push(compact({ id: it.id, field: it.conflict.field, old: show(it.conflict.old_value), new: show(it.conflict.new_value), quote: clip(it.conflict.new_evidence, 200), at: it.created_at }));
      continue;
    }
    const key = batchKeyOf(it);
    // 从哪段对话、哪一轮里听来的：对话那一页好就地问，也好点回去看
    if (!key) { const c = captureOf(it.id); heard.push(compact({ ...rowOf(it, { captureOf, cardOf, lang }), from: it.origin === 'goal' ? 'goal' : 'chat', conversation_id: c?.conversation_id, turn_id: c?.turn_id })); continue; }
    if (!byBatch.has(key)) byBatch.set(key, []);
    byBatch.get(key).push(it);
  }
  const batches = [...byBatch].map(([key, items]) => batchOf(key, items, { captureOf, cardOf, nameOf, lang }));
  return { heard, changes, batches };
}

/** 整份里一批只露抬头、每类几条和头几条；点开才给全。 */
export const batchSummary = (b) => ({ ...b.head, groups: b.groups.map((g) => ({ id: g.id, count: g.items.length })), preview: b.rows.slice(0, PREVIEW) });
export const batchDetail = (b) => ({ ...b.head, groups: b.groups });

// ── 只有你答得上的 ──

/** 一段时间的最后一天（YYYY-MM-DD）：日取那一天、月取月底、年取 12-31；季节、学期只认开头的年。读不出回 null。 */
export function periodEndDay(value) {
  const m = /^(\d{4})(?:-(\d{2})(?:-(\d{2}))?)?/.exec(String(value ?? '').trim());
  if (!m) return null;
  const mo = Number(m[2] || 0); const d = Number(m[3] || 0);
  if (mo < 1 || mo > 12) return `${m[1]}-12-31`;
  if (d >= 1 && d <= 31) return `${m[1]}-${m[2]}-${m[3]}`;
  return new Date(Date.UTC(Number(m[1]), mo, 0)).toISOString().slice(0, 10);
}

/** 过了日子还没说做没做的计划。判法与 web、mobile 的 lib/memory/planDue.ts 同一个（test/waiting-parity.test.mjs 对拍），「今天」按账号时区。 */
export function isPlanDue(ep, today) {
  if (!ep || ep.plan_outcome || ep.status === 'provisional' || ep.ai_excluded === true) return false;
  if (ep.nature !== 'plan' && ep.life_event?.status !== 'upcoming') return false;
  const end = periodEndDay(ep.event_time?.value);
  return end != null && end < today;
}
/** 拿不准是不是一件大事（web LifeConflicts、mobile lib/memory/unsure.ts 的 isUnsureToAsk）。 */
export const isUnsureToAsk = (ep) => !!ep?.life_event?.unsure && ep.life_event.level === 'major' && ep.status !== 'provisional' && ep.ai_excluded !== true;

/**
 * 情节里要你答的三种。`more` 是这一次没摆出来的还有几条。
 * `episodes` 要连过了期限的一起给（两端现在按整份列表判计划和拿不准）；被新说法取代的在这里去掉，对不上的那一问再去掉过了期限的。
 */
export function shapeChecks(episodes, { dismissed = [], today, at = new Date().toISOString() } = {}) {
  const eps = (Array.isArray(episodes) ? episodes : []).filter((e) => e && e.status !== 'superseded' && !e.superseded_by);
  const side = (e) => compact({ id: e.id, text: clip(e.content_raw, 200), year: yearOfEpisode(e), event_time: e.event_time });
  const years = findLifeConflicts(eps.filter((e) => !(e.invalid_at && e.invalid_at <= at)), { dismissed }).map((c) => ({ key: c.key, event: c.kind, a: side(c.a), b: side(c.b) }));
  const unsure = eps.filter(isUnsureToAsk).map((e) => compact({
    id: e.id, text: clip(e.content_raw, 200), year: Number(/^(\d{4})/.exec(e.event_time?.value || e.created_at || '')?.[1]) || null,
    doubt: e.life_event.unsure === 'is_event' ? 'is_event' : 'kind', at: e.created_at,
    life_event: e.life_event, // 整个标注：答完再撤，要原样写得回去
  }));
  const plans = eps.filter((e) => isPlanDue(e, today))
    .sort((a, b) => String(a.event_time?.value || '').localeCompare(String(b.event_time?.value || '')))
    .map((e) => compact({ id: e.id, text: clip(e.content_raw, 200), date: String(e.event_time.value), event: e.life_event?.kind }));
  const shownYears = years.slice(0, CHECK_AT_ONCE);
  const shownUnsure = unsure.slice(0, CHECK_AT_ONCE - shownYears.length);
  const shownPlans = plans.slice(0, CHECK_AT_ONCE);
  return {
    years: shownYears, unsure: shownUnsure, plans: shownPlans,
    more: compact({ years: years.length - shownYears.length || null, unsure: unsure.length - shownUnsure.length || null, plans: plans.length - shownPlans.length || null }),
  };
}

export const shapeGuesses = (guesses) => (guesses?.enabled === false ? [] : guesses?.items || []).map((g) => compact({
  id: g.question_id, target: g.target, options: (g.options || []).map((o) => clip(o.display, 80)), basis: (g.basis || []).map((b) => clip(b, 160)),
}));

/** 已经收下、还能整批撤的：自动收下的（按来源）、复盘收下的（按那一次）、夜里合掉的（按那一晚）、你收下的那几批（按批号）。 */
export function shapeKept(snapshot, accepted = []) {
  return [
    ...(snapshot.auto_saved || []).map((x) => compact({ kind: 'auto_saved', key: x.source_id, name: x.name, count: x.count, at: x.latest_decided_at })),
    ...(snapshot.auto_saved_review || []).map((x) => compact({ kind: 'auto_review', key: x.turn_id, count: x.count, at: x.latest_at, conversation_id: x.conversation_id })),
    ...(snapshot.auto_merged || []).map((x) => compact({ kind: 'auto_merged', key: x.turn_id, count: x.count, copies: x.copies, at: x.latest_at })),
    ...accepted.map((x) => compact({ kind: 'accepted', key: x.batch_id, batch: x.batch, name: x.name, platform: x.platform, count: x.count, at: x.at })),
  ].sort((a, b) => String(b.at || '').localeCompare(String(a.at || '')));
}


/**
 * 候选原行的来路（同 buildInboxSnapshot 的 origin，test/waiting.test.mjs 拿真快照对拍）。快照只给还没处理的；
 * 收下的那几批、最近处理过的手上只有原行，按它认。
 */
export function originOfCapture(c) {
  if (c.status === 'provisional') return 'provisional';
  if (c.source_id) return 'import';
  if (c.source === 'review') return 'review';
  if (c.source === 'mcp' || c.source === 'a2a' || c.gate) return 'agent';
  return { world: 'world', organizer: 'organize', goal: 'goal' }[c.source] || 'chat';
}
const rawBatchKey = (c) => batchKeyOf({ origin: originOfCapture(c), source_id: c.source_id, agent: c.gate?.source || null, candidate: { source: c.source } });

/** 这一批叫什么：导入的看来源的名字，别的 AI 提来的看是谁，搬来的看从哪家。`rows` 是同一批的候选原行。 */
function whoseBatch(batch, rows, nameOf) {
  const [kind, ...ref] = String(batch || '').split('.');
  return { name: kind === 'import' ? nameOf(ref.join('.')) : kind === 'agent' ? rows[0].gate?.source?.label || null : null, platform: rows.find((c) => c.payload?.platform)?.payload.platform || null };
}

/** 你整批收下、还在撤销期限里的，按批号归拢。`rows` 是收下了的候选原行。 */
export function acceptedBatches(rows, { since, nameOf = () => null } = {}) {
  const by = new Map();
  for (const c of rows) if (c.decided_batch && c.status === 'confirmed' && String(c.decided_at || '') >= since) by.set(c.decided_batch, [...(by.get(c.decided_batch) || []), c]);
  return [...by].map(([id, mine]) => {
    const batch = rawBatchKey(mine[0]);
    return { batch_id: id, batch, ...whoseBatch(batch, mine, nameOf), count: mine.length, at: mine.map((c) => String(c.decided_at)).sort().at(-1) };
  });
}

/**
 * 处理过的一条还能不能放回来。系统自己放掉的（被记录取代、对方撤回）不是你处理的；正文已经清掉的没有可放回的；
 * 记忆包带来的、对话里已经分层留下的本来就在用，收下只是认了它，撤会把在用的删掉（带批号的那时还没在用）。
 */
export const canPutBack = (c) => ['confirmed', 'rejected'].includes(c?.status) && !c.rejected_reason && !c.scrubbed_at && c.kind !== 'memory_forget' && c.inbox !== false
  && !(c.source === 'gmp_import' && isMemory(c) && !c.decided_batch);

/** 一次处理的那一批，还在撤销期限里的。`rows` 是收下的、没要的候选原行；`kind` 是 dropped 的只要去掉的那几条。 */
export const ofBatch = (rows, { kind, key, since }) => rows.filter((c) => c.decided_batch === key && String(c.decided_at || '') >= since && (kind !== 'dropped' || c.status === 'rejected'));

/** 最近你处理过的：一条一条答的一条一行；整批里去掉的一批一行（`count` 几条）。整批收下的在 kept 里，不重复。 */
export function shapeHandled(rows, { since, candidateOf, nameOf = () => null, lang = 'en', limit = 50 } = {}) {
  const mine = rows.filter((c) => ['confirmed', 'rejected'].includes(c.status) && !(c.decided_batch && c.status === 'confirmed') && !c.rejected_reason && c.inbox !== false && c.kind !== 'memory_forget' && String(c.decided_at || '') >= since)
    .sort((a, b) => String(b.decided_at).localeCompare(String(a.decided_at)));
  const together = new Map();
  for (const c of mine) if (c.decided_batch) together.set(c.decided_batch, [...(together.get(c.decided_batch) || []), c]);
  return mine
    .filter((c) => !c.decided_batch || together.get(c.decided_batch)[0] === c)
    .slice(0, limit)
    .map((c) => {
      const batch = rawBatchKey(c);
      const count = together.get(c.decided_batch)?.length || 1;
      if (count > 1) return compact({ id: c.decided_batch, kind: 'batch', count, batch, ...whoseBatch(batch, together.get(c.decided_batch), nameOf), at: c.decided_at, outcome: 'dropped', can_undo: true });
      return compact({
        id: c.id, kind: c.kind || 'memory', text: candidateText(candidateOf(c), () => c.payload, lang), at: c.decided_at,
        outcome: c.status === 'confirmed' ? 'accepted' : 'dropped', batch, can_undo: canPutBack(c) || null,
      });
    })
    .filter((r) => r.text || r.count);
}

// ── 成批的：收、去掉、整批撤 ──

export const BATCH_ID = /^wb_[a-z0-9]{6,40}$/;
export const newBatchId = () => `wb_${randomBytes(9).toString('hex')}`;
/** 一次请求最多处理几条；多的回 `left`，客户端带同一个批号接着发。 */
export const DECIDE_MAX = 500;
/** 几条一段。收、撤都是一条条写盘的活，段与段之间让一让，别的请求才过得去。 */
const CHUNK = 25;
const breathe = () => new Promise((resolve) => { setImmediate(resolve); });

/** 改过的字只收这一条能改的那几格；写空了、改了不能改的，回错误码，不当没改处理。 */
function editsFor(c, raw) {
  if (raw === undefined || raw === null) return { edits: undefined };
  if (typeof raw !== 'object' || Array.isArray(raw)) return { error: 'bad_edit' };
  const can = editOf(c);
  const fields = can ? [can.field, ...(c.kind === 'task' ? ['due_date'] : isMemory(c) ? ['type', 'dimensions'] : [])] : [];
  const out = {};
  for (const [k, v] of Object.entries(raw)) {
    if (!fields.includes(k)) return { error: 'not_editable' };
    if (k === 'due_date') {
      if (v !== null && !/^\d{4}-\d{2}-\d{2}$/.test(String(v))) return { error: 'bad_edit' };
      out.due_date = v;
      continue;
    }
    if (k === 'type') {
      if (!EPISODE_TYPES.includes(v)) return { error: 'bad_edit' };
      out.type = v;
      continue;
    }
    if (k === 'dimensions') {
      // 一个都不选＝收下时照正文自动归
      if (!Array.isArray(v) || !v.every((d) => LIFE_DIMENSIONS.includes(d))) return { error: 'bad_edit' };
      out.dimensions = [...new Set(v)];
      continue;
    }
    const text = typeof v === 'string' ? v.trim() : '';
    if (!text || text.length > can.max) return { error: 'bad_edit' };
    out[k] = text;
  }
  return { edits: Object.keys(out).length ? out : undefined };
}

/**
 * 处理一批里的几条：`accept` 收，`drop` 不要，都没提到的原样留着。只认此刻在这一批里的编号——看见什么收什么，
 * 中间又来的不会被一起收掉；别处已经处理过的回 already_decided，不重复做。
 * `run(decisions, { batchId, batch, more })` 是真正的裁决（真引擎 decideInboxBatch，假实现自己的那份），回 { confirmed, rejected, failed }；
 * `more` 说后面还有几段：收完才做一次的事（画像更新）等最后一段。
 */
export async function decideInBatch({ items, accept = [], drop = [], edits = {}, batchId, canUndo, run, known = () => false, more = false }) {
  const here = new Map(items.map((it) => [it.id, it]));
  const seen = new Set(); const failed = []; const queue = [];
  const take = (id, decision) => {
    const key = String(id ?? '');
    if (!key || seen.has(key)) return;
    seen.add(key);
    const it = here.get(key);
    if (!it) { failed.push({ id: key, error: known(key) ? 'already_decided' : 'not_found' }); return; }
    const e = decision === 'approve' ? editsFor(it.candidate || {}, edits?.[key]) : {};
    if (e.error) { failed.push({ id: key, error: e.error }); return; }
    queue.push({ id: key, decision, ...(e.edits ? { edits: e.edits } : {}) });
  };
  for (const id of drop) take(id, 'reject');
  for (const id of accept) take(id, 'approve');
  const now = queue.slice(0, DECIDE_MAX);
  const batch = queue.filter((d) => d.decision === 'approve').length > 1;
  let accepted = 0; let dropped = 0;
  for (let i = 0; i < now.length; i += CHUNK) {
    await breathe();
    const r = await run(now.slice(i, i + CHUNK), { batchId: canUndo ? batchId : null, batch, more: more || i + CHUNK < queue.length });
    accepted += r.confirmed.length; dropped += r.rejected.length;
    failed.push(...r.failed.map((f) => ({ id: f.id, error: f.error })));
  }
  return { accepted, dropped, failed, left: queue.length - now.length, batch_id: canUndo && (accepted || dropped) ? batchId : null };
}

/**
 * 系统替你收下的整组撤。`undo(limit)` 撤一段、回 { undone, failed }；撤不动了就停（撤不掉的那几条不会消失，不能一直转）。
 * 撤够 `max` 条先回来，还有剩的带 `more`，照原样再叫一次接着撤。
 */
export async function undoAll(undo, { max = Infinity } = {}) {
  let undone = 0;
  for (;;) {
    await breathe();
    const r = await undo(CHUNK);
    if (r.error) return { undone, restored: 0, failed: 0, error: r.error };
    undone += r.undone.length;
    if (!r.undone.length || r.undone.length + r.failed.length < CHUNK) return { undone, restored: 0, failed: r.failed.length };
    if (undone >= max) return { undone, restored: 0, failed: r.failed.length, more: true };
  }
}

/** 后处理的先撤：同一格前后收过两次的，才退得回最开始。同一毫秒里收的一批是新的在前收的，撤就旧的在前。 */
const lastFirst = (a, b) => String(b.decided_at || '').localeCompare(String(a.decided_at || '')) || String(a.created_at || '').localeCompare(String(b.created_at || ''));

/**
 * 这几条放回去。`rows` 是候选原行，每条只试一次。试够 `max` 条先回来，没试到的编号在 `left` 里，照样再叫一次接着撤。
 */
export async function undoEach(rows, undo, { max = Infinity } = {}) {
  const ids = rows.filter(canPutBack).sort(lastFirst).map((c) => c.id);
  const sum = { undone: 0, restored: 0, failed: 0 };
  let i = 0;
  for (; i < ids.length && i < max; i += CHUNK) {
    await breathe();
    const r = await undo(ids.slice(i, i + CHUNK));
    for (const k of Object.keys(sum)) sum[k] += r[k].length;
  }
  return { ...sum, ...(i < ids.length ? { left: ids.slice(i) } : {}) };
}

/** `kept` 里系统替你收下的那几种，各按什么撤（undoCapturesBatch 的选择器）：撤了就不再记着，不退回来问。 */
export const UNDO_BY = Object.freeze({ auto_saved: 'sourceId', auto_review: 'turnId', auto_merged: 'turnId' });
/** 你自己收下的、去掉的一批：撤了退回原处。`dropped` 只放回去掉的那几条。 */
export const PUT_BACK = Object.freeze(['accepted', 'dropped']);
