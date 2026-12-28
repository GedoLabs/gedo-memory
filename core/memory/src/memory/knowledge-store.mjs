// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (c) 2026 GEDO PTE. LTD.
/**
 * 学习层 K0 · 知识笔记与概念。
 *
 * ## 它补的是哪一格
 *
 * Gedo 的知识线此前是「**资料柜 + 读取进度 + 由记忆反推的技能树**」：
 *   · 档案层（source-store / collection-store）＝ 原始资料 + 向量化，解决"查得到我给它的资料"；
 *   · PKM 三态 `unread/processing/distilled` ＋ 一段 `pkm_note`，解决"这份资料读到哪了"；
 *   · 认知树的叶子有个 `mastery`，但那是**证据密度公式**（`0.15 + 0.5·证据 + 0.2·近因 + …`），
 *     不是测出来的掌握度。
 *
 * 没有的是**知识本身**：提炼出来的那句话是 source 上的一个字段，不是实体——所以它没有
 * 类型、没有与别的知识的关系、没有有效期、也无从谈掌握与复习。本模块把它立成实体。
 *
 * ## 三条设计纪律
 *
 * ① **不造没有消费方的字段**。§7.4.3 的实体表里 `project_id` / `chapter` 属于
 *    LearningProject（K1），这里**不加**——EverOS 的 `foresight` 记忆写了没人读、
 *    一年后默认关闭，是本文档自己记下的教训（§0 第 3 条）。K1 落 LearningProject 时再补。
 * ② **状态机的单调性从第一天就有**。`mastery` 只升不降（`draft → review → revised →
 *    mastered`）。证据门（独立一轮 ≥80%、弱点清零、盲点不推进）需要 ReviseRecord，是 K1；
 *    但**单调性**必须现在就守住——晚一步就意味着存量数据里已经有降级过的记录，
 *    再想加约束就得先做数据修复。
 * ③ **软删 + append-only 事件**。删除默认只置 `archived`，每次写入追加一条事件
 *    （before/after 投影）。笔记删了 30 天后真删（./deleted-notes.mjs，夜里那一趟叫 purgeDeletedNotes）。
 *
 * ## 磁盘布局
 *
 * 与 source-store / collection-store 同构，随用户隔离——于是账号硬删、GMP 导出、
 * `wipeUserMemory` 三条既有路径**天然覆盖**它，不会再出现 `data/knowledge-base/`
 * 那种漏删坑。
 *
 *   data/memories/{user_id}/knowledge/
 *     notes.json     – KnowledgeNote[]
 *     concepts.json  – Concept[]
 *     events.jsonl   – append-only 事件流
 *
 * **量级红线**：notes/concepts 是整文件读写，正文上限 8000 字。单用户几百条量级没问题；
 * 上千条或引入长正文时应随 D6′ 迁 PG 文档表（与 store.json 同一条迁移路，不另起）。
 */

// 文件轨读写经密封垫片（lib/vault-fs.mjs，与 node:fs 同签名；不在登记表里的路径原样透传）
import fs from '../lib/vault-fs.mjs';
import path from 'node:path';
import crypto from 'node:crypto';
import { writeFileAtomic, writeJsonAtomic } from '../lib/vault-fs.mjs';
import { randomId, nowIso } from '../lib/crypto.mjs';
import { dataPath } from '../lib/data-dir.mjs';
import { accountTimezone, toWallClock, wallClockToUtcIso } from '../lib/timezone.mjs';
import { LIFE_DIMENSIONS } from './types.mjs';
import { sortDeleted, withoutWords, isCopyOf } from './deleted-notes.mjs';

// ── 词表 ─────────────────────────────────────────────────────────────────────

/**
 * 知识笔记的类型。**类型决定它是什么，不决定谁能改它**——后者是 K1 的事。
 * 首批七个，覆盖「读一份资料能提炼出来的东西」；不够用时加，不要用自由文本兜底
 * （Miessler 的 kb-v3 硬规则「Topic is a tag, not a type」同源：主题是标签，不是类型）。
 */
export const NOTE_TYPES = Object.freeze([
  'concept',  // 一个概念的解释
  'method',   // 做法 / 步骤 / 套路
  'fact',     // 可核查的事实
  'claim',    // 有待验证的主张（与 fact 分开：主张可能被推翻）
  'summary',  // 一段材料的概要
  'person',   // 人物
  'work',     // 作品 / 论文 / 书
]);

/**
 * 掌握度状态机，**只升不降**（luneth90/lifeos 的 learning-lifecycle-contract-v1，§7.3.2）。
 *
 * K0 只守单调性；K1 加证据门：首轮批改无论分数只到 `revised`，`mastered` 需用户显式
 * 复核 + 独立一轮 ≥80% + 此前弱点全部通过，盲点自评永不推进状态。
 */
export const MASTERY_STATES = Object.freeze(['draft', 'review', 'revised', 'mastered']);

/** 概念的生长状态（Miessler kb-v3 的 seedling → budding → evergreen，§7.2.4）。 */
export const CONCEPT_STATES = Object.freeze(['seedling', 'budding', 'evergreen']);

/**
 * 条目间的**类型化**关系。关系必须有类型：无类型的「相关」等于没说，
 * 而 `contradicts` 是矛盾检测的唯一抓手（K2 的 `note_ripple` 策略靠它）。
 */
export const RELATIONS = Object.freeze([
  'supports',      // 支持
  'contradicts',   // 与之矛盾
  'extends',       // 在其之上展开
  'part-of',       // 是其一部分
  'derived-from',  // 由其推出
]);

/** 生命周期状态：软删只置 archived，正文与事件都留着。 */
export const ENTITY_STATUSES = Object.freeze(['active', 'archived']);

export const EVENT_TYPES = Object.freeze([
  'created', 'updated', 'mastery_changed', 'related_changed', 'archived', 'restored', 'migrated',
]);

/** 正文上限。见文件头「量级红线」。 */
export const MAX_BODY_CHARS = 8000;
/** 卡片片段上限：卡片永远不携带完整正文（渐进披露的硬边界）。 */
export const SNIPPET_CHARS = 120;
const MAX_TITLE_CHARS = 200;
const MAX_RELATED = 12;

// ── 磁盘 ─────────────────────────────────────────────────────────────────────

function knowledgeDir(userId) {
  return path.join(dataPath('memories'), userId, 'knowledge');
}
const notesFile = (userId) => path.join(knowledgeDir(userId), 'notes.json');
const conceptsFile = (userId) => path.join(knowledgeDir(userId), 'concepts.json');
const eventsFile = (userId) => path.join(knowledgeDir(userId), 'events.jsonl');

function readArray(file) {
  try {
    const arr = JSON.parse(fs.readFileSync(file, 'utf8'));
    return Array.isArray(arr) ? arr : [];
  } catch {
    return [];
  }
}

function writeArray(file, list) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  writeJsonAtomic(file, list);
}

/**
 * 追加一条事件。**只存前后投影，不存正文全文**——事件流是"发生过什么"的账本，
 * 不是第二份内容库；把正文抄进去会让 events.jsonl 随编辑次数线性膨胀，
 * 也让「删掉一条知识」变成要在两个地方删。
 */
function appendEvent(userId, { entity, entityId, event, before = null, after = null, actor = 'user', correlationId = null, contentHash = null, writtenBy = null }) {
  const row = {
    id: randomId(),
    at: nowIso(),
    actor,
    entity,
    entity_id: entityId,
    event,
    before,
    after,
    ...(correlationId ? { correlation_id: correlationId } : {}),
    // 新建时带正文的 md5（非正文的派生值）：主产品活跃账按它给「知识笔记新增」去重，夜里不必再读 notes.json
    ...(contentHash ? { content_hash: contentHash } : {}),
    // 这一次的正文是智伴读了外面的内容写的（对话里替他存的）。actor 说的是谁动的手，照旧是他
    ...(writtenBy === 'gedo' ? { written_by: 'gedo' } : {}),
  };
  const file = eventsFile(userId);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.appendFileSync(file, `${JSON.stringify(row)}\n`, 'utf8');
  return row;
}

/**
 * 笔记事件的**元数据投影**（主产品活跃账 `note.added`，AVATAR_WORLD_PRD §10.14.2）：
 * 只留 at / actor / entity_id / event / content_hash，前后投影（含标题）一律不出这个函数。
 * 旧的在前。
 */
export function listNoteEventMeta(userId) {
  let lines;
  try {
    lines = fs.readFileSync(eventsFile(userId), 'utf8').split('\n').filter(Boolean);
  } catch {
    return [];
  }
  const out = [];
  for (const line of lines) {
    try {
      const row = JSON.parse(line);
      if (row.entity !== 'note') continue;
      out.push({
        at: row.at, actor: row.actor, entity_id: row.entity_id, event: row.event,
        ...(row.content_hash ? { content_hash: row.content_hash } : {}),
      });
    } catch { /* 半行跳过 */ }
  }
  return out;
}

/** @param {string} userId @param {{limit?: number, entityId?: string}} [opts] */
export function listEvents(userId, { limit = 200, entityId = null } = {}) {
  let lines;
  try {
    lines = fs.readFileSync(eventsFile(userId), 'utf8').split('\n').filter(Boolean);
  } catch {
    return [];
  }
  const out = [];
  // 从尾部往回读：事件流只增不改，最近的永远在末尾。
  for (let i = lines.length - 1; i >= 0 && out.length < limit; i--) {
    try {
      const row = JSON.parse(lines[i]);
      if (entityId && row.entity_id !== entityId) continue;
      out.push(row);
    } catch { /* 半行 / 损坏行跳过，不让一行坏数据带走整条历史 */ }
  }
  return out;
}

// ── 归一化 ───────────────────────────────────────────────────────────────────

const clampStr = (v, max) => String(v ?? '').slice(0, max);

function normalizeRelated(input, selfId) {
  if (!Array.isArray(input)) return [];
  const out = [];
  const seen = new Set();
  for (const r of input) {
    const id = String(r?.id || '').trim();
    const relation = String(r?.relation || '').trim();
    // 自引用与未知关系一律丢：前者是无意义的边，后者会让 contradicts 检测出现
    // 一个谁都不认识的关系名。
    if (!id || id === selfId || !RELATIONS.includes(relation)) continue;
    const key = `${id}::${relation}`;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push({ id, relation });
    if (out.length >= MAX_RELATED) break;
  }
  return out;
}

function normalizeDimension(d) {
  const key = String(d || '');
  return LIFE_DIMENSIONS.includes(key) ? key : null;
}

/** ISO 日期串；解析不了就当没给（不猜，见 event-time 的同款纪律）。 */
function normalizeDate(v) {
  if (!v) return null;
  const t = new Date(v);
  return Number.isNaN(t.getTime()) ? null : t.toISOString();
}

const DAY_ONLY_RE = /^\d{4}-\d{2}-\d{2}$/;
/** 早先只给日期的有效期存成了 UTC 零点。客户端手选的恒为本地 23:59:59（秒数 59），不会撞上这个结尾。 */
const LEGACY_DAY_RE = /^(\d{4}-\d{2}-\d{2})T00:00:00\.000Z$/;

/**
 * 有效期的一端。只给日期（对话里模型这么传）说的是账号那里的那一天：起＝当天 00:00:00，止＝当天 23:59:59
 * （与客户端手选的存法一致）。带时刻的照旧。
 * @param {'00:00:00'|'23:59:59'} clock
 */
function normalizeValidity(v, clock, timezone) {
  const day = String(v ?? '').trim();
  const iso = normalizeDate(DAY_ONLY_RE.test(day) ? day : v);
  if (!iso || !DAY_ONLY_RE.test(day)) return iso;
  return wallClockToUtcIso(`${iso.slice(0, 10)}T${clock}`, accountTimezone({ timezone }));
}

function hashBody(body) {
  return crypto.createHash('md5').update(String(body || ''), 'utf8').digest('hex');
}

// ── KnowledgeNote ────────────────────────────────────────────────────────────

/**
 * @param {string} userId
 * @param {object} fields
 * @param {string} fields.title
 * @param {string} [fields.body]
 * @param {string} [fields.type]         NOTE_TYPES 之一，缺省 'summary'
 * @param {string[]} [fields.source_refs] 来源 id（回链档案层）
 * @param {Array<{id:string,relation:string}>} [fields.related]
 * @param {string} [fields.dimension]
 * @param {string} [fields.valid_from]   只给日期＝账号时区那天的开始
 * @param {string} [fields.valid_until]  只给日期＝账号时区那天的结束
 * @param {object} [opts]
 * @param {string} [opts.actor='user']
 * @param {string} [opts.event='created']
 * @param {string} [opts.timezone]       账号时区（settings.timezone），缺省 UTC
 * @param {'gedo'} [opts.writtenBy]      正文是智伴读了外面的内容写的；只记在账上，笔记行上没有。fields 里写了不认
 */
export function createNote(userId, fields = {}, opts = {}) {
  const id = `kn_${randomId()}`;
  const body = clampStr(fields.body, MAX_BODY_CHARS);
  const note = {
    id,
    title: clampStr(fields.title, MAX_TITLE_CHARS) || '(未命名)',
    body,
    content_hash: hashBody(body),
    type: NOTE_TYPES.includes(fields.type) ? fields.type : 'summary',
    // 新笔记一律 draft。掌握度不能由创建者自称——这正是 K1 证据门要守的东西。
    mastery: 'draft',
    status: 'active',
    source_refs: Array.isArray(fields.source_refs) ? fields.source_refs.filter(Boolean).map(String).slice(0, 20) : [],
    related: normalizeRelated(fields.related, id),
    dimension: normalizeDimension(fields.dimension),
    valid_from: normalizeValidity(fields.valid_from, '00:00:00', opts.timezone),
    valid_until: normalizeValidity(fields.valid_until, '23:59:59', opts.timezone),
    last_reviewed: null,
    created_at: nowIso(),
    updated_at: nowIso(),
  };
  const list = readArray(notesFile(userId));
  list.push(note);
  writeArray(notesFile(userId), list);
  appendEvent(userId, {
    entity: 'note', entityId: id, event: opts.event || 'created',
    after: { title: note.title, type: note.type, mastery: note.mastery },
    actor: opts.actor || 'user',
    contentHash: note.content_hash,
    writtenBy: opts.writtenBy,
  });
  return note;
}

export function listNotes(userId, { status = 'active', type = null, mastery = null, limit = 500 } = {}) {
  return readArray(notesFile(userId))
    .filter((n) => (status ? n.status === status : true))
    .filter((n) => (type ? n.type === type : true))
    .filter((n) => (mastery ? n.mastery === mastery : true))
    .sort((a, b) => String(b.updated_at).localeCompare(String(a.updated_at)))
    .slice(0, limit);
}

export function getNote(userId, id) {
  return readArray(notesFile(userId)).find((n) => n.id === id) || null;
}

/**
 * 局部更新。白名单字段，纯加法语义。`opts.timezone`、`opts.writtenBy` 同 `createNote`；后一样正文真的变了才记。
 *
 * `mastery` 的降级在这里被**拒绝**（返回 null 之外的方式：抛错），而不是静默忽略——
 * 静默忽略会让调用方以为改成功了，下次照改。
 * @throws {Error} 掌握度降级时
 */
export function updateNote(userId, id, patch = {}, opts = {}) {
  const list = readArray(notesFile(userId));
  const note = list.find((n) => n.id === id);
  if (!note) return null;
  const before = { title: note.title, type: note.type, mastery: note.mastery };
  const bodyBefore = note.body;
  let masteryChanged = false;

  if (patch.title !== undefined) note.title = clampStr(patch.title, MAX_TITLE_CHARS) || note.title;
  if (patch.body !== undefined) {
    note.body = clampStr(patch.body, MAX_BODY_CHARS);
    // 正文变了 hash 就变——K1 的「笔记改过就重出题」靠它，所以必须与正文同一次写入。
    note.content_hash = hashBody(note.body);
  }
  if (patch.type !== undefined && NOTE_TYPES.includes(patch.type)) note.type = patch.type;
  if (patch.dimension !== undefined) note.dimension = normalizeDimension(patch.dimension);
  if (patch.valid_from !== undefined) note.valid_from = normalizeValidity(patch.valid_from, '00:00:00', opts.timezone);
  if (patch.valid_until !== undefined) note.valid_until = normalizeValidity(patch.valid_until, '23:59:59', opts.timezone);
  if (patch.last_reviewed !== undefined) note.last_reviewed = normalizeDate(patch.last_reviewed);
  if (patch.source_refs !== undefined && Array.isArray(patch.source_refs)) {
    note.source_refs = patch.source_refs.filter(Boolean).map(String).slice(0, 20);
  }
  if (patch.related !== undefined) note.related = normalizeRelated(patch.related, id);
  if (patch.mastery !== undefined && patch.mastery !== note.mastery) {
    const from = MASTERY_STATES.indexOf(note.mastery);
    const to = MASTERY_STATES.indexOf(patch.mastery);
    if (to < 0) throw new Error(`updateNote: unknown mastery '${patch.mastery}'`);
    if (to < from) {
      throw new Error(
        `updateNote: mastery must not go backwards (${note.mastery} → ${patch.mastery}) —— `
        + '掌握度只升不降（EVEROS_ANALYSIS §7.4.3 K0）',
      );
    }
    note.mastery = patch.mastery;
    masteryChanged = true;
  }
  note.updated_at = nowIso();
  writeArray(notesFile(userId), list);
  appendEvent(userId, {
    entity: 'note', entityId: id,
    event: masteryChanged ? 'mastery_changed' : 'updated',
    before, after: { title: note.title, type: note.type, mastery: note.mastery },
    actor: opts.actor || 'user',
    writtenBy: note.body === bodyBefore ? null : opts.writtenBy,
  });
  return note;
}

/** 软删（置 archived，记下 deleted_at）。正文与事件都留着，30 天内找得回来；到期真删见 purgeDeletedNotes。 */
export function archiveNote(userId, id, opts = {}) {
  return _setStatus(userId, notesFile(userId), 'note', id, 'archived', opts);
}
export function restoreNote(userId, id, opts = {}) {
  return _setStatus(userId, notesFile(userId), 'note', id, 'active', opts);
}

function _setStatus(userId, file, entity, id, status, opts) {
  const list = readArray(file);
  const row = list.find((r) => r.id === id);
  if (!row) return null;
  if (row.status === status) return row;
  const before = { status: row.status };
  row.status = status;
  row.updated_at = nowIso();
  if (entity === 'note') { if (status === 'archived') row.deleted_at = row.updated_at; else delete row.deleted_at; }
  writeArray(file, list);
  appendEvent(userId, {
    entity, entityId: id,
    event: status === 'archived' ? 'archived' : 'restored',
    before, after: { status },
    actor: opts.actor || 'user',
  });
  return row;
}

/**
 * 删掉满 30 天的笔记真删，抄出去的副本一起（规矩在 ./deleted-notes.mjs）。夜里那一趟给每个人叫一次，不调模型。
 * 先清副本、再清账、最后才删笔记这一行：中间断了，笔记还在，下一晚接着来。读不出来（上着锁）的当没有，不写。
 * @param {{ now?: number, sourceStore?: object, mindmapService?: object }} deps 依赖注入，同下面两个迁移
 * @returns {{ deleted: number, stamped: boolean }}
 */
export function purgeDeletedNotes(userId, { now = Date.now(), sourceStore = null, mindmapService = null } = {}) {
  const { list, gone, stamped } = sortDeleted(readArray(notesFile(userId)), now);
  if (gone.length) {
    const ids = new Set(gone.map((n) => n.id));
    let rows = [];
    // 坏行原样留着，不因为清这几条把别的行弄丢
    try {
      rows = fs.readFileSync(eventsFile(userId), 'utf8').split('\n').filter(Boolean)
        .map((line) => { try { return JSON.parse(line); } catch { return { broken: line }; } });
    } catch { /* 没有账 */ }
    for (const note of gone) if (note.origin_mindmap_id) mindmapService?.remove(userId, note.origin_mindmap_id);
    for (const s of sourceStore?.listSources(userId) || []) {
      const meta = sourceStore.getSource(userId, s.id) || s;
      const note = gone.find((n) => n.id === meta.pkm_note_note_id);
      if (!note) continue;
      const moved = rows.filter((r) => r.entity_id === note.id && r.content_hash).map((r) => r.content_hash);
      const same = isCopyOf(meta.pkm_note, [...moved, note.content_hash], hashBody);
      sourceStore.updateSource(userId, s.id, { pkm_note_note_id: null, ...(same ? { pkm_note: '' } : {}) });
    }
    const bare = withoutWords(rows, ids);
    if (bare) writeFileAtomic(eventsFile(userId), `${bare.map((r) => (r.broken !== undefined ? r.broken : JSON.stringify(r))).join('\n')}\n`);
  }
  if (gone.length || stamped) writeArray(notesFile(userId), list);
  return { deleted: gone.length, stamped };
}

// ── Concept（原子 wiki：无掌握状态，可互链）──────────────────────────────────

export function createConcept(userId, fields = {}, opts = {}) {
  const id = `kc_${randomId()}`;
  const concept = {
    id,
    title: clampStr(fields.title, MAX_TITLE_CHARS) || '(未命名)',
    aliases: Array.isArray(fields.aliases) ? fields.aliases.map((a) => clampStr(a, 80)).filter(Boolean).slice(0, 10) : [],
    definition: clampStr(fields.definition, MAX_BODY_CHARS),
    // 新概念一律 seedling；长成 evergreen 是被引用出来的，不是自称的。
    status_growth: 'seedling',
    status: 'active',
    related: normalizeRelated(fields.related, id),
    dimension: normalizeDimension(fields.dimension),
    created_at: nowIso(),
    updated_at: nowIso(),
  };
  const list = readArray(conceptsFile(userId));
  list.push(concept);
  writeArray(conceptsFile(userId), list);
  appendEvent(userId, {
    entity: 'concept', entityId: id, event: 'created',
    after: { title: concept.title, status_growth: concept.status_growth },
    actor: opts.actor || 'user',
  });
  return concept;
}

export function listConcepts(userId, { status = 'active', limit = 500 } = {}) {
  return readArray(conceptsFile(userId))
    .filter((c) => (status ? c.status === status : true))
    .sort((a, b) => String(b.updated_at).localeCompare(String(a.updated_at)))
    .slice(0, limit);
}

export function getConcept(userId, id) {
  return readArray(conceptsFile(userId)).find((c) => c.id === id) || null;
}

export function updateConcept(userId, id, patch = {}, opts = {}) {
  const list = readArray(conceptsFile(userId));
  const c = list.find((r) => r.id === id);
  if (!c) return null;
  const before = { title: c.title, status_growth: c.status_growth };
  if (patch.title !== undefined) c.title = clampStr(patch.title, MAX_TITLE_CHARS) || c.title;
  if (patch.definition !== undefined) c.definition = clampStr(patch.definition, MAX_BODY_CHARS);
  if (patch.aliases !== undefined && Array.isArray(patch.aliases)) {
    c.aliases = patch.aliases.map((a) => clampStr(a, 80)).filter(Boolean).slice(0, 10);
  }
  if (patch.related !== undefined) c.related = normalizeRelated(patch.related, id);
  if (patch.dimension !== undefined) c.dimension = normalizeDimension(patch.dimension);
  if (patch.status_growth !== undefined && CONCEPT_STATES.includes(patch.status_growth)) {
    c.status_growth = patch.status_growth;
  }
  c.updated_at = nowIso();
  writeArray(conceptsFile(userId), list);
  appendEvent(userId, {
    entity: 'concept', entityId: id, event: 'updated',
    before, after: { title: c.title, status_growth: c.status_growth },
    actor: opts.actor || 'user',
  });
  return c;
}

export function archiveConcept(userId, id, opts = {}) {
  return _setStatus(userId, conceptsFile(userId), 'concept', id, 'archived', opts);
}

/**
 * 这条笔记过没过有效期。旧数据里只给日期的那种（结尾是 UTC 零点）按日历日算：账号时区（`timezone`，缺省 UTC）过了那天才算。
 */
export function noteExpired(note, { now = Date.now(), timezone } = {}) {
  if (!note?.valid_until) return false;
  const day = LEGACY_DAY_RE.exec(note.valid_until)?.[1];
  return day ? day < toWallClock(accountTimezone({ timezone }), now).slice(0, 10) : new Date(note.valid_until).getTime() < now;
}

// ── 卡片式检索（渐进披露）────────────────────────────────────────────────────

/**
 * 检索**只返回卡片**：id / 类型 / 状态 / 来源 / 时间 / 分数 / 片段——**不含正文**。
 *
 * 这是 Miessler Cortex 的 `search` 契约（§7.2.4）与 §7.3.4 C26 可解释检索的合并形态。
 * 理由不是省流量，是**省上下文**：把十条知识的正文塞进 prompt 会把预算吃光（正是
 * C23 的诊断在报的那件事），而模型需要的只是"有哪些、要不要展开"。正文用
 * `getNote` / `getConcept` 按需取。
 *
 * 打分是确定性的（标题 / 别名 / 关系命中加权），零 LLM、零嵌入——探针集能跑。
 * 过期条目（`valid_until` 已过，见 noteExpired）默认排除：C25 的 `staleHitRate` 要求它必须为 0。
 *
 * @returns {{ cards: Array<object>, total: number }}
 */
export function searchKnowledge(userId, query, { limit = 10, includeExpired = false, now = Date.now(), timezone } = {}) {
  const q = String(query || '').trim().toLowerCase();
  const notes = listNotes(userId, { limit: 2000 });
  const concepts = listConcepts(userId, { limit: 2000 });
  const terms = q ? q.split(/\s+/).filter(Boolean) : [];

  const score = (hay, weights) => {
    if (!terms.length) return 0;
    let s = 0;
    for (const t of terms) {
      for (const [text, w] of weights) {
        if (text && String(text).toLowerCase().includes(t)) s += w;
      }
    }
    return s;
  };

  /**
   * 片段有**两种语义**，由卡片上的 `match` 字段区分，别把它们混为一谈：
   *   · `match: 'body'` → 这是**证据**：窗口以命中词为中心，必然含命中词（C26 的要求）；
   *   · `match: 'title'` → 命中在标题上，正文里没有那个词，这时片段只是**预览**
   *     （正文开头），不是证据。硬造一个"含命中词"的片段等于伪造证据。
   * 无论哪种都受 SNIPPET_CHARS 上限——卡片永远不携带完整正文。
   */
  const snippet = (text) => {
    const s = String(text || '');
    if (!terms.length) return s.slice(0, SNIPPET_CHARS);
    const at = s.toLowerCase().indexOf(terms[0]);
    if (at < 0) return s.slice(0, SNIPPET_CHARS);
    const from = Math.max(0, at - 40);
    return s.slice(from, from + SNIPPET_CHARS);
  };

  const cards = [];
  for (const n of notes) {
    if (!includeExpired && noteExpired(n, { now, timezone })) continue;
    const s = score(null, [[n.title, 10], [n.body, 2], [n.type, 1]]);
    if (terms.length && s === 0) continue;
    cards.push({
      id: n.id, kind: 'note', title: n.title, type: n.type, mastery: n.mastery,
      dimension: n.dimension, source_refs: n.source_refs, related_count: n.related.length,
      valid_until: n.valid_until, last_reviewed: n.last_reviewed, updated_at: n.updated_at,
      score: s, snippet: snippet(n.body),
      // 排名解释（C26）：探针失败时能看出是标题没命中还是正文命中——
      // 少了它，「召回不对」只能靠猜。
      match: n.title.toLowerCase().includes(terms[0] || '') ? 'title' : 'body',
    });
  }
  for (const c of concepts) {
    const s = score(null, [[c.title, 10], [c.aliases.join(' '), 8], [c.definition, 2]]);
    if (terms.length && s === 0) continue;
    cards.push({
      id: c.id, kind: 'concept', title: c.title, aliases: c.aliases,
      status_growth: c.status_growth, dimension: c.dimension,
      related_count: c.related.length, updated_at: c.updated_at,
      score: s, snippet: snippet(c.definition),
      match: c.title.toLowerCase().includes(terms[0] || '') ? 'title' : 'definition',
    });
  }

  cards.sort((a, b) => (b.score - a.score) || String(b.updated_at).localeCompare(String(a.updated_at)));
  return { cards: cards.slice(0, limit), total: cards.length };
}

// ── 迁移：pkm_note → KnowledgeNote ───────────────────────────────────────────

/**
 * 把 source 上的 `pkm_note` 提炼笔记升为实体。
 *
 * **不删原字段**：现有 UI 仍在读 `meta.pkm_note`，删掉等于当场砸掉一个在用的界面。
 * 幂等锚是 source meta 上新增的 `pkm_note_note_id` 指针——重复跑不会造第二条。
 * 这是"加法扩展"，与 全程的迁移纪律一致。
 *
 * @param {string} userId
 * @param {{listSources: Function, getSource: Function, updateSource: Function}} sourceStore
 *        依赖注入而不是直接 import：memory/ 内部两个 store 互相 import 会绕出一个
 *        循环（source-store ← collection-store ← …），也让这个函数无法单测。
 * @returns {{ migrated: number, skipped: number, noteIds: string[] }}
 */
export function migratePkmNotes(userId, sourceStore) {
  const out = { migrated: 0, skipped: 0, noteIds: [] };
  let sources = [];
  try {
    sources = sourceStore.listSources(userId) || [];
  } catch {
    return out;
  }
  for (const s of sources) {
    const meta = sourceStore.getSource(userId, s.id) || s;
    const noteText = String(meta?.pkm_note || '').trim();
    if (!noteText) continue;
    if (meta.pkm_note_note_id && getNote(userId, meta.pkm_note_note_id)) { out.skipped += 1; continue; }
    const note = createNote(userId, {
      // 标题取来源名——提炼笔记本来就没有标题字段，硬编一个不如用它的出处。
      title: meta.title || meta.name || '提炼笔记',
      body: noteText,
      type: 'summary',
      source_refs: [s.id],
      dimension: Array.isArray(meta.dimensions) ? meta.dimensions[0] : null,
    }, { event: 'migrated', actor: 'system' });
    try {
      sourceStore.updateSource(userId, s.id, { pkm_note_note_id: note.id });
    } catch { /* 指针写失败只会让下次重跑再造一条，不该阻断整批迁移 */ }
    out.migrated += 1;
    out.noteIds.push(note.id);
  }
  return out;
}

/**
 * 把旧的 AI 综述（`data/memories/{uid}/mindmaps/*.md`）升为 `summary` 笔记。
 *
 * ⟨09-07 D3⟩ 综述收编为笔记之后，那 20 条历史不能就地蒸发——它们是用户花过次数
 * 生成的东西。迁移一次性、幂等（锚是笔记标题 + `origin_mindmap_id`），迁完不删
 * .md 文件：与 `migratePkmNotes` 同一条纪律，删除是另一个决定。
 *
 * @param {string} userId
 * @param {{ list: Function }} mindmapService 依赖注入（避免 memory/ 内互相 import 绕环）
 * @returns {{ migrated: number, skipped: number, noteIds: string[] }}
 */
export function migrateMindmaps(userId, mindmapService) {
  const out = { migrated: 0, skipped: 0, noteIds: [] };
  let records = [];
  try {
    records = mindmapService.list(userId) || [];
  } catch {
    return out;
  }
  const existing = readArray(notesFile(userId));
  const done = new Set(existing.map((n) => n.origin_mindmap_id).filter(Boolean));
  for (const rec of records) {
    if (!rec?.id || done.has(rec.id)) { out.skipped += 1; continue; }
    const bodyText = String(rec.content || '').trim();
    if (!bodyText) { out.skipped += 1; continue; }
    const note = createNote(userId, {
      title: String(rec.title || '').trim() || 'AI summary',
      body: bodyText,
      type: 'summary',
    }, { event: 'migrated', actor: 'system' });
    // 幂等锚：写在笔记上而不是 .md 上——.md 是要退役的那一侧。
    const list = readArray(notesFile(userId));
    const row = list.find((n) => n.id === note.id);
    if (row) {
      row.origin_mindmap_id = rec.id;
      if (rec.created_at) { row.created_at = rec.created_at; row.updated_at = rec.created_at; }
      writeArray(notesFile(userId), list);
    }
    out.migrated += 1;
    out.noteIds.push(note.id);
  }
  return out;
}

/** 今天生成过几条系统综述（每日护栏的计数源，D3 起综述落笔记不落 .md）。 */
export function countSummariesToday(userId, now = new Date()) {
  const today = now.toISOString().slice(0, 10);
  return readArray(notesFile(userId))
    .filter((n) => n.type === 'summary' && String(n.created_at || '').slice(0, 10) === today)
    .length;
}

/** 统计（设置页 / 配额展示用）。 */
export function knowledgeUsage(userId) {
  const notes = readArray(notesFile(userId));
  const concepts = readArray(conceptsFile(userId));
  const byMastery = Object.fromEntries(MASTERY_STATES.map((m) => [m, 0]));
  for (const n of notes) if (n.status === 'active' && byMastery[n.mastery] !== undefined) byMastery[n.mastery] += 1;
  return {
    notes: notes.filter((n) => n.status === 'active').length,
    concepts: concepts.filter((c) => c.status === 'active').length,
    by_mastery: byMastery,
  };
}
