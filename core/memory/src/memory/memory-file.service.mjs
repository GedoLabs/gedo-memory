// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (c) 2026 GEDO PTE. LTD.
/**
 * PCP File Service  —  INTERNAL (file adapter implementation, P0.5)
 *
 * ⚠ Do NOT import this module from business code. It is the low-level
 * file-system backend for FileMemoryStore (./store/FileMemoryStore.mjs).
 * Business code (server, services, engines, agent cron) must access memory
 * exclusively through the MemoryStore interface via `getMemoryStore()`
 * (./store/index.mjs) so the backing store can be swapped for Postgres+pgvector
 * with zero churn. Allowed direct importers: FileMemoryStore, the gmp pack
 * tooling, and the file-layer unit tests.
 *
 * Manages per-user PCP files on disk:
 *   data/memories/{user_id}/profile.json   – L1 Core Identity + L3 Semantic Long-Term
 *   data/memories/{user_id}/working.json   – L2 Working Memory
 *   data/memories/{user_id}/episodes/      – L4 raw episodes (JSONL, one file per month)
 *   data/memories/{user_id}/conflicts.json – conflict resolution log
 *
 * Supports auto-migration from v1.0 to v2.0 PCP schema.
 */

// 文件轨读写经密封垫片（lib/vault-fs.mjs，与 node:fs 同签名；不在登记表里的路径原样透传）
import fs from '../lib/vault-fs.mjs';
import { isVaultLockedError } from '../lib/vault.mjs';
import { isSealedPlaceholder } from '../lib/vault-codec.mjs';
import path from 'node:path';
import { writeFileAtomic, writeJsonAtomic } from '../lib/vault-fs.mjs';
import { randomId, nowIso } from '../lib/crypto.mjs';
import {
  PCP_VERSION,
  WORKING_MEMORY_TTL_DAYS,
  LIFE_DIMENSIONS,
  EPISODE_SOURCES,
  EPISODE_TYPES,
  normalizeEventTime,
  normalizeLifeEvent,
  normalizeEpisodeStatus,
  normalizeEvidence,
  normalizeProvenance,
  normalizeTags,
  AUTHORITY_VALUES,
  normalizeTier,
  tierOfEpisode,
  EPISODE_IMPORTANCE,
  DECAY_CLASSES,
  FICTIONAL_TAGS,
  createDefaultProfile,
  createDefaultWorkingMemory,
  createEpisode,
  normalizeAnnotations,
  validateProfile,
  validateWorkingMemory,
  migrateProfileV1ToV2,
  migrateWorkingMemoryV1ToV2,
} from './types.mjs';
import { getSlotFillStatus } from './core-slots.mjs';
import { PREFERENCE_KEYS, pickLifePreferences } from './life-preferences.mjs';
import { deriveTrust } from './trust.mjs';
import { recordChange, actorOfOrigin, loggedFlagFields } from './change-log.mjs';
import { CLOSED_ROW, isClosedOutside, closedVersionsOf } from './closed-outside.mjs';
import { PERIOD_PEOPLE_KINDS, keepHiddenPeople } from './hidden-people.mjs';
import { slotFillSet, noteSlotFills } from './slot-fills.mjs';
import { dataPath } from '../lib/data-dir.mjs';
import { EPISODE_AUDIENCES } from '../lib/persona-policy.mjs';
import { isActiveEmbeddingModel } from './embedding-providers.mjs';
import { hideRawSources, unhideRawSources } from './raw-hidden.mjs';
import { anchorPoints } from './keyword-boost.mjs';
import { detectSubkind } from './life-event.mjs';
import { findLifeConflicts, lifeConflictKey, yearOfEpisode } from './engines/life-conflicts.mjs';

const DATA_DIR = dataPath('memories');

// ── Path helpers ───────────────────────────────────────────────────

function userDir(userId) {
  return path.join(DATA_DIR, userId);
}

function profilePath(userId) {
  return path.join(userDir(userId), 'profile.json');
}

function workingPath(userId) {
  return path.join(userDir(userId), 'working.json');
}

function episodesDir(userId) {
  return path.join(userDir(userId), 'episodes');
}

function currentEpisodeFile(userId, at = null) {
  const month = (/^\d{4}-\d{2}/.test(String(at || '')) ? String(at) : new Date().toISOString()).slice(0, 7);
  return path.join(episodesDir(userId), `${month}.jsonl`);
}

function consolidationLogPath(userId) {
  return path.join(userDir(userId), 'consolidation.log');
}

function conflictsPath(userId) {
  return path.join(userDir(userId), 'conflicts.json');
}

function embeddingsPath(userId) {
  // L4 vector index sidecar. Kept OUT of episodes/*.jsonl so the hot
  // listEpisodes() read path never parses 1536-float vectors.
  return path.join(userDir(userId), 'embeddings.json');
}

// ── Directory & JSON helpers ──────────────────────────────────────

function ensureUserDir(userId) {
  const dir = userDir(userId);
  if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
  const epDir = episodesDir(userId);
  if (!fs.existsSync(epDir)) fs.mkdirSync(epDir, { recursive: true });
}

function readJson(filePath, defaultValue) {
  if (!fs.existsSync(filePath)) return defaultValue;
  try {
    return JSON.parse(fs.readFileSync(filePath, 'utf8'));
  } catch (e) {
    // 钥匙不在（lib/vault-fs.mjs）**不能**吞成缺省值：调用方拿空画像改一改再写回，就把真画像盖掉了（vault-fs 的
    // 底线 ② 也会拒绝那次写，但界面上先出现一个「空的你」同样是错的）。往上抛，请求里回 423。
    if (isVaultLockedError(e)) throw e;
    return defaultValue;
  }
}

function writeJson(filePath, data) {
  writeJsonAtomic(filePath, data);
}

// ── Auto-migration ────────────────────────────────────────────────

function needsMigration(data) {
  if (!data || !data.version) return true;
  return data.version.startsWith('1.');
}

function autoMigrateProfile(raw) {
  if (!needsMigration(raw)) return raw;
  console.log('[PCP] Auto-migrating profile from v1 to v2');
  return migrateProfileV1ToV2(raw);
}

function autoMigrateWorking(raw) {
  if (!needsMigration(raw)) return raw;
  console.log('[PCP] Auto-migrating working memory from v1 to v2');
  return migrateWorkingMemoryV1ToV2(raw);
}

// ══════════════════════════════════════════════════════════════════
//  Profile (L1 Core Identity + L3 Semantic Long-Term)
// ══════════════════════════════════════════════════════════════════

/**
 * 写画像 / 工作记忆时顺手记下哪些核心槽位第一次被填上（./slot-fills.mjs；活跃账 `profile.slot`）。
 * actor：'user' ＝ 你亲手填的（画像页、工作记忆页、建档问答）；缺省 'system'（对话、整理、导入）。
 * 槽位判定只读写前写后的两份文档，结论只落槽位 id 与时刻；跟踪失败不影响写入本身。
 */
function withSlotFills(userId, actor, write) {
  let before = null;
  try { before = slotFillSet(readJson(profilePath(userId), null) || {}, readJson(workingPath(userId), null) || {}); } catch { /* 旁证 */ }
  const out = write();
  if (before) {
    try {
      const after = slotFillSet(readJson(profilePath(userId), null) || {}, readJson(workingPath(userId), null) || {});
      noteSlotFills(userId, before, after, { actor });
    } catch { /* 旁证 */ }
  }
  return out;
}

export function getProfile(userId) {
  ensureUserDir(userId);
  const raw = readJson(profilePath(userId), null);
  if (raw) {
    const migrated = autoMigrateProfile(raw);
    if (migrated !== raw) writeJson(profilePath(userId), migrated);
    return migrated;
  }
  const profile = createDefaultProfile();
  writeJson(profilePath(userId), profile);
  return profile;
}

export function updateProfile(userId, patch, { actor = 'system', basicsGrade = 'self_written' } = {}) {
  return withSlotFills(userId, actor, () => _updateProfile(userId, patch, { basicsGrade }));
}

function _updateProfile(userId, patch, { basicsGrade = 'self_written' } = {}) {
  const profile = getProfile(userId);

  if (patch.core_identity) {
    // 基础事实（MEMORY_LIFE_REDESIGN_2026-11 §3.4）单独合并：要能清空（deepMerge 跳过 null），家里有谁是整张换。
    const { basics: basicsPatch, ...ciRest } = patch.core_identity;
    const v = validateProfile({ core_identity: ciRest, semantic_memory: profile.semantic_memory });
    if (!v.valid) throw new Error(v.error);
    deepMerge(profile.core_identity, ciRest);
    if (basicsPatch !== undefined) profile.core_identity.basics = mergeBasics(profile.core_identity.basics, basicsPatch, { grade: basicsGrade });
  }

  if (patch.semantic_memory) {
    const v = validateProfile({ core_identity: profile.core_identity, semantic_memory: patch.semantic_memory });
    if (!v.valid) throw new Error(v.error);
    if (patch.semantic_memory.dimensions) {
      for (const [dim, data] of Object.entries(patch.semantic_memory.dimensions)) {
        profile.semantic_memory.dimensions[dim] = {
          ...profile.semantic_memory.dimensions[dim],
          ...data,
        };
      }
      keepOwnSkills(profile);
    }
    if (patch.semantic_memory.cross_dimension_patterns) {
      profile.semantic_memory.cross_dimension_patterns = patch.semantic_memory.cross_dimension_patterns;
    }
    if (patch.semantic_memory.milestone_events) {
      profile.semantic_memory.milestone_events = patch.semantic_memory.milestone_events;
    }
    if (patch.semantic_memory.failure_learnings) {
      profile.semantic_memory.failure_learnings = patch.semantic_memory.failure_learnings;
    }
    if (patch.semantic_memory.relationship_map) {
      profile.semantic_memory.relationship_map = patch.semantic_memory.relationship_map;
    }
    if (patch.semantic_memory.long_term_summaries) {
      profile.semantic_memory.long_term_summaries = patch.semantic_memory.long_term_summaries;
    }
    if (patch.semantic_memory.growth_trajectory) {
      profile.semantic_memory.growth_trajectory = patch.semantic_memory.growth_trajectory;
    }
    // 「一生」块（MEMORY_LIFE_REDESIGN_2026-11 §3.3）只经 savePeriods / dismissPeriodDraft 写，这里不放行整块覆盖。
  }

  if (patch.last_consolidated !== undefined) {
    profile.last_consolidated = patch.last_consolidated;
  }

  if (patch.conflict_log) {
    profile.conflict_log = patch.conflict_log;
  }

  profile.updated_at = nowIso();
  writeJson(profilePath(userId), profile);
  return profile;
}

// ── 「会的」里你自己说过的──────────────
// semantic_memory.own_skills：[{ label, dimension, at }]，dimension 是你放它的那一面，null＝你说不算。
// 夜里整理会把某一面的 skills 整列换掉，每次写完照这份放回去；模型交回来的画像改不到它（_updateProfile 不收这个键）。
export const skillKey = (label) => String(label ?? '').trim().toLowerCase();
export function keepOwnSkills(profile) {
  const sm = profile?.semantic_memory;
  const own = Array.isArray(sm?.own_skills) ? sm.own_skills : [];
  if (!own.length || !sm.dimensions) return profile;
  const said = new Set(own.map((s) => skillKey(s.label)));
  for (const d of Object.values(sm.dimensions)) if (Array.isArray(d?.skills)) d.skills = d.skills.filter((s) => !said.has(skillKey(s)));
  for (const { label, dimension } of own) if (sm.dimensions[dimension]) (sm.dimensions[dimension].skills ??= []).push(label);
  return profile;
}

// ── 基础事实（MEMORY_LIFE_REDESIGN_2026-11 §3.4；MEMORY_UI_FIELD_SPEC_2026-11 §9.1）──────────────
// 出生、出生地、长大的地方、称呼、家里有谁。现居与现在的阶段不单存（读 location / profession，有了时期改读时期）。
// 只接这五个键；每个字段要么是干净的值、要么 null（清空）；写一次就记一次确认时间（这里只有用户自己会写）。
// 11-25 补四项（世界开发方案 G14）：性别、婚史、兄弟姐妹、父母住哪；每项另记来源等级（source[k]，见 BASICS_SOURCE_GRADES）。
export const BASICS_FIELDS = ['birth', 'birthplace', 'hometown', 'call_me', 'family', 'gender', 'marital', 'siblings', 'parents_city'];
/** 来源等级：与给世界的读口的「来源四等」同名（ops/world-reads SOURCE_GRADES）。画像里自己填的＝本人写的；从提议收下的按逐条 / 批量。 */
export const BASICS_SOURCE_GRADES = ['self_written', 'self_confirmed', 'bulk_accepted', 'auto_or_external'];
export const BASICS_GENDERS = ['female', 'male', 'nonbinary', 'undisclosed'];
export const BASICS_MARITAL = ['single', 'partnered', 'married', 'divorced', 'widowed'];
// 文字认成固定的几档（三语、只认整句完全相同，不猜）；认不出就当填错（bad_gender / bad_marital），不存一个说不清的值
const GENDER_WORDS = {
  female: ['female', 'woman', '女', '女性', '女生'],
  male: ['male', 'man', '男', '男性', '男生'],
  nonbinary: ['nonbinary', 'non-binary', '非二元', 'ノンバイナリー'],
  undisclosed: ['undisclosed', 'prefer not to say', '不透露', '不想说', '答えない', '回答しない'],
};
const MARITAL_WORDS = {
  single: ['single', '单身', '未婚', '独身'],
  partnered: ['partnered', 'in a relationship', '恋爱中', '有伴侣', '交際中', 'パートナーあり'],
  married: ['married', '已婚', '结婚了', '既婚'],
  divorced: ['divorced', '离婚', '离异', '離婚'],
  widowed: ['widowed', '丧偶', '死別'],
};
const clip = (x, n) => String(x ?? '').trim().slice(0, n);
function basicsPlace(p) {
  if (p === null) return null;
  const name = clip(typeof p === 'string' ? p : p?.name, 60);
  if (!name) return null;
  const entityId = typeof p === 'object' && p?.entity_id ? clip(p.entity_id, 80) : null;
  return entityId ? { name, entity_id: entityId } : { name };
}
function basicsBirth(b) {
  if (b === null) return null;
  const m = /^(\d{4})(?:-(\d{2}))?$/.exec(clip(typeof b === 'object' ? b?.value : b, 7));
  const year = m ? Number(m[1]) : NaN;
  if (!m || year < 1900 || year > new Date().getFullYear()) throw new Error('bad_birth');
  if (!m[2]) return { value: m[1], precision: 'year' };
  const month = Number(m[2]);
  if (month < 1 || month > 12) throw new Error('bad_birth');
  return { value: `${m[1]}-${m[2]}`, precision: 'month' };
}
function basicsEnum(v, words, err) {
  if (v === null) return null;
  const text = clip(v, 40).toLowerCase();
  if (!text) return null;
  for (const [k, list] of Object.entries(words)) {
    if (k === text || list.some((w) => w.toLowerCase() === text)) return k;
  }
  throw new Error(err);
}
function basicsFamily(list) {
  if (list === null) return [];
  if (!Array.isArray(list)) throw new Error('bad_family');
  return list.slice(0, 20).map((x) => {
    const name = clip(typeof x === 'string' ? x : x?.name, 40);
    if (!name) return null;
    const relation = clip(x?.relation, 20);
    const entityId = x?.entity_id ? clip(x.entity_id, 80) : '';
    return { name, ...(relation ? { relation } : {}), ...(entityId ? { entity_id: entityId } : {}) };
  }).filter(Boolean);
}
export function mergeBasics(prev, patch, { grade = 'self_written' } = {}) {
  const cur = prev && typeof prev === 'object' ? { ...prev } : {};
  if (!patch || typeof patch !== 'object') return cur;
  const at = nowIso();
  const confirmed = { ...(cur.confirmed_at || {}) };
  const source = { ...(cur.source || {}) };
  const g = BASICS_SOURCE_GRADES.includes(grade) ? grade : 'self_written';
  for (const k of BASICS_FIELDS) {
    if (!(k in patch)) continue;
    if (k === 'birth') cur.birth = basicsBirth(patch.birth);
    else if (k === 'birthplace' || k === 'hometown' || k === 'parents_city') cur[k] = basicsPlace(patch[k]);
    else if (k === 'call_me') cur.call_me = patch.call_me === null ? null : (clip(patch.call_me, 30) || null);
    else if (k === 'family' || k === 'siblings') cur[k] = basicsFamily(patch[k]);
    else if (k === 'gender') cur.gender = basicsEnum(patch.gender, GENDER_WORDS, 'bad_gender');
    else if (k === 'marital') cur.marital = basicsEnum(patch.marital, MARITAL_WORDS, 'bad_marital');
    confirmed[k] = at;
    source[k] = g;
  }
  cur.confirmed_at = confirmed;
  cur.source = source;
  cur.updated_at = at;
  return cur;
}

// ── 时期（MEMORY_LIFE_REDESIGN_2026-11 §3.3，11-24 按推荐定：放在记忆的语义层）────────────────────────
// profile.semantic_memory.life.periods 存你确认过 / 自己写的；草稿不落库，每次从碎片现算（搬家节点切住处，
// 职业节点切工作），你点「对」才存成确认的，点「不对」记进 dismissed_drafts 不再出。
// 规则：同一种 kind 不重叠——新的一段开始时，还开着的上一段自动结束在新的开始那年（G10）。
export const PERIOD_KINDS = ['residence', 'school', 'work', 'partner', 'cohabit', 'stage'];
/** 用工形式（只用在工作时期上；世界开发方案 11-26 定：跟时期一起）：正式、固定期限、派遣、自雇。和投影包 span.form 同一套值。 */
export const PERIOD_FORMS = ['regular', 'fixed_term', 'dispatch', 'self_employed'];
/**
 * 点得出是哪几个人的时期：伴侣、同住。
 * entity_ids＝这段时期里的那几张人物卡（最多 10 张）；别的种类不收，时期改成别的种类时一并去掉。
 */
export { PERIOD_PEOPLE_KINDS };
const PERIOD_PEOPLE_MAX = 10;
function periodTime(t) {
  if (t === null || t === undefined || t === '') return null;
  const m = /^(\d{4})(?:-(\d{2}))?$/.exec(clip(typeof t === 'object' ? t?.value : t, 7));
  const year = m ? Number(m[1]) : NaN;
  if (!m || year < 1900 || year > new Date().getFullYear() + 1) throw new Error('bad_period_time');
  return m[2] ? { value: `${m[1]}-${m[2]}`, precision: 'month' } : { value: m[1], precision: 'year' };
}
function normalizePeriod(input, prev = null) {
  const base = prev ? { ...prev } : {};
  if (!prev || 'kind' in input) {
    if (!PERIOD_KINDS.includes(input.kind)) throw new Error('bad_period_kind');
    base.kind = input.kind;
  }
  if (!prev || 'label' in input) {
    const label = clip(input.label, 60);
    if (!label) throw new Error('bad_period_label');
    base.label = label;
  }
  if (!prev || 'start' in input) {
    base.start = periodTime(input.start);
    if (!base.start) throw new Error('bad_period_time');
  }
  if ('end' in input || !prev) base.end = periodTime(input.end ?? null);
  if (base.end && base.end.value < base.start.value) throw new Error('bad_period_range');
  if ('place' in input) base.place = basicsPlace(input.place ?? null);
  if ('org' in input) base.org = basicsPlace(input.org ?? null);
  if ('sources' in input && Array.isArray(input.sources)) base.sources = input.sources.map(String).slice(0, 20);
  if ('entity_ids' in input) {
    const ids = Array.isArray(input.entity_ids) ? [...new Set(input.entity_ids.map((x) => clip(x, 80)).filter(Boolean))].slice(0, PERIOD_PEOPLE_MAX) : [];
    if (ids.length) base.entity_ids = ids; else delete base.entity_ids;
  }
  if (base.entity_ids && !PERIOD_PEOPLE_KINDS.includes(base.kind)) delete base.entity_ids;
  if ('employment_form' in input) {
    if (input.employment_form === null || input.employment_form === '') delete base.employment_form;
    else if (base.kind === 'work' && PERIOD_FORMS.includes(input.employment_form)) base.employment_form = input.employment_form;
    else throw new Error('bad_period_form');
  }
  return base;
}
/** 一段时期的输入归一（不落库；外来提议先拿它验值，不合规矩的抛 bad_period_*）。 */
export function normalizePeriodInput(input) { return normalizePeriod(input || {}); }
function lifeOf(profile) {
  const sm = profile.semantic_memory || (profile.semantic_memory = {});
  const life = sm.life && typeof sm.life === 'object' ? sm.life : (sm.life = {});
  if (!Array.isArray(life.periods)) life.periods = [];
  if (!Array.isArray(life.dismissed_drafts)) life.dismissed_drafts = [];
  return life;
}
/** 同 kind 不重叠：按开始排，还开着的那段结束在下一段开始那年。 */
export function closeOverlaps(periods) {
  for (const kind of PERIOD_KINDS) {
    const same = periods.filter((p) => p.kind === kind).sort((a, b) => a.start.value.localeCompare(b.start.value));
    for (let i = 0; i < same.length - 1; i++) {
      if (!same[i].end || same[i].end.value > same[i + 1].start.value) {
        same[i].end = { value: same[i + 1].start.value.slice(0, 4), precision: 'year' };
        same[i].updated_at = nowIso();
      }
    }
  }
  return periods;
}
/** 从碎片现算草稿：搬家节点（带地点）切住处，职业节点切工作。只读记忆自己的数据。 */
export function derivePeriodDrafts(episodes) {
  const yearOf = (ep) => {
    const v = ep?.event_time?.value;
    const m = typeof v === 'string' ? /^(\d{4})/.exec(v) : null;
    return m ? m[1] : null;
  };
  const marks = { residence: [], work: [] };
  for (const ep of episodes) {
    const le = ep.life_event;
    if (!le || le.status === 'upcoming') continue;
    const year = yearOf(ep);
    if (!year) continue;
    if (le.kind === 'relocation' && le.place && (le.place.city || le.place.name)) {
      // 段的名字取那句话里的写法（「上海」，不是城表里的 Shanghai——中文界面里冒出英文城名，推测的预填也跟着是英文）；
      // 切段和 id 仍按城（同一座城两种写法不切新段，已有草稿的 id 不变）
      const key = le.place.city || le.place.name;
      const name = le.place.name || le.place.city;
      marks.residence.push({ year, key, label: name, place: { name, ...(le.place.entity_id ? { entity_id: le.place.entity_id } : {}) }, src: ep.id });
    } else if (le.kind === 'career') {
      const to = le.transition?.to || le.place?.name || null;
      if (to) marks.work.push({ year, key: clip(to, 60), label: clip(to, 60), place: null, src: ep.id });
    }
  }
  const out = [];
  for (const kind of ['residence', 'work']) {
    const list = marks[kind].sort((a, b) => a.year.localeCompare(b.year));
    for (let i = 0; i < list.length; i++) {
      const m = list[i];
      if (i > 0 && list[i - 1].key === m.key) continue;   // 同一处连着两条不切新段
      const next = list.slice(i + 1).find((x) => x.key !== m.key);
      out.push({
        id: `drv_${kind}_${m.year}_${m.key}`.replace(/[^\w\u4e00-\u9fff-]+/g, '_').slice(0, 80),
        kind, label: m.label,
        start: { value: m.year, precision: 'year' },
        end: next ? { value: next.year, precision: 'year' } : null,
        ...(m.place ? { place: m.place } : {}),
        sources: [m.src], status: 'draft', authority: 'derived',
      });
    }
  }
  return out;
}
/** 列时期：确认的在前；草稿去掉被否掉的、和确认过的同 kind 同起点的。 */
export function listPeriods(userId) {
  const profile = getProfile(userId);
  const life = lifeOf(profile);
  const confirmed = life.periods.map((p) => ({ ...p, status: 'confirmed' }));
  const episodes = listEpisodes(userId, { limit: 100000, includeExcluded: false });
  const taken = new Set(confirmed.map((p) => `${p.kind}|${p.start.value.slice(0, 4)}`));
  const drafts = derivePeriodDrafts(episodes)
    .filter((d) => !life.dismissed_drafts.includes(d.id) && !taken.has(`${d.kind}|${d.start.value}`));
  // 一生分几章（Q-M-01，你的叫法）：有才带
  return { periods: [...confirmed, ...drafts], ...(life.chapters?.length ? { chapters: life.chapters } : {}) };
}
/**
 * 一生分几章（Q-M-01，聊聊里答的、或一生视图顶上改的）：你的叫法，整份换掉。
 * 一章＝{ name, from?, to? }（name 至多 24 字；from / to 是四位年份，to 为 null＝至今）；至多 8 章。回存下的几章。
 */
export function saveChapters(userId, chapters) {
  const list = (Array.isArray(chapters) ? chapters : []).map((c) => {
    const name = clip(String(c?.name ?? '').trim(), 24);
    if (!name) return null;
    const from = /^\d{4}$/.test(String(c?.from ?? '')) ? String(c.from) : null;
    const to = from && /^\d{4}$/.test(String(c?.to ?? '')) && String(c.to) >= from ? String(c.to) : null;
    return { name, ...(from ? { from, to } : {}) };
  }).filter(Boolean).slice(0, 8);
  const profile = getProfile(userId);
  const life = lifeOf(profile);
  const at = nowIso();
  life.chapters = list;
  life.chapters_at = at;
  profile.updated_at = at;
  writeJson(profilePath(userId), profile);
  return life.chapters;
}
/** 写一段（新建或改）；from_draft 带上就顺手把那条草稿记成已处理。 */
export function savePeriod(userId, input, { id = null } = {}) {
  const profile = getProfile(userId);
  const life = lifeOf(profile);
  const at = nowIso();
  let saved;
  if (id) {
    const i = life.periods.findIndex((p) => p.id === id);
    if (i < 0) return null;
    saved = { ...normalizePeriod(input, life.periods[i]), updated_at: at };
    life.periods[i] = saved;
  } else {
    saved = { id: `per_${randomId()}`, ...normalizePeriod(input), authority: 'user', created_at: at, updated_at: at };
    life.periods.push(saved);
    if (input.from_draft) life.dismissed_drafts.push(clip(input.from_draft, 80));
  }
  closeOverlaps(life.periods);
  profile.updated_at = at;
  writeJson(profilePath(userId), profile);
  return life.periods.find((p) => p.id === saved.id);
}
export function deletePeriod(userId, id) {
  const profile = getProfile(userId);
  const life = lifeOf(profile);
  if (String(id).startsWith('drv_')) {
    if (!life.dismissed_drafts.includes(id)) life.dismissed_drafts.push(clip(id, 80));
  } else {
    const before = life.periods.length;
    life.periods = life.periods.filter((p) => p.id !== id);
    if (life.periods.length === before) return false;
  }
  profile.updated_at = nowIso();
  writeJson(profilePath(userId), profile);
  return true;
}

// ── 决定（MEMORY_LIFE_REDESIGN_2026-11 §3.7；§10 第 6 件 11-24「做独立一层」）────────────────────────────
// 存在画像的 semantic_memory.life.decisions：当时在选什么、选了什么、没选的有哪些、什么时候定的、属于八维哪几维、
// 带来了哪些事（人生事件 / 时期 / 目标）、从哪来。今天散在各处的决定（类型为决定的碎片）由夜里那一趟收拢成候选进待确认，
// 收下才成为这里的一条；你也可以直接加。
export const DECISION_SOURCES = ['chat', 'world', 'user', 'goal'];
export const DECISION_LEAD_KINDS = ['episode', 'period', 'goal'];
const DECISION_ALTERNATIVES_MAX = 5;
const DECISION_LEADS_MAX = 10;

/** 归一一条决定（prev 是改之前的那条：没给的项照旧）。chosen 必填；时间照碎片的事件时间同一套归一。不合规矩抛错（路由回 400）。 */
function normalizeDecision(input = {}, prev = null) {
  const has = (k) => Object.prototype.hasOwnProperty.call(input, k);
  const text = (v, max) => clip(String(v ?? '').trim(), max);
  const out = { ...(prev || {}) };
  if (has('question') || !prev) out.question = text(input.question, 120);
  if (has('chosen') || !prev) out.chosen = text(input.chosen, 160);
  if (!out.chosen) throw new Error('chosen_required');
  if (has('alternatives') || !prev) {
    out.alternatives = [...new Set((Array.isArray(input.alternatives) ? input.alternatives : []).map((x) => text(x, 80)).filter(Boolean))]
      .filter((x) => x !== out.chosen).slice(0, DECISION_ALTERNATIVES_MAX);
  }
  if (has('decided_at') || !prev) {
    const t = typeof input.decided_at === 'string' ? { value: input.decided_at } : input.decided_at;
    out.decided_at = t ? normalizeEventTime(t) : null;
  }
  if (has('dimensions') || !prev) out.dimensions = [...new Set((Array.isArray(input.dimensions) ? input.dimensions : []).filter((d) => LIFE_DIMENSIONS.includes(d)))];
  if (has('leads_to') || !prev) {
    const seen = new Set();
    out.leads_to = (Array.isArray(input.leads_to) ? input.leads_to : [])
      .filter((x) => x && DECISION_LEAD_KINDS.includes(x.kind) && x.id)
      .map((x) => ({ kind: x.kind, id: clip(String(x.id), 80) }))
      .filter((x) => { const k = `${x.kind}:${x.id}`; if (seen.has(k)) return false; seen.add(k); return true; })
      .slice(0, DECISION_LEADS_MAX);
  }
  if (has('episode_ids') || !prev) out.episode_ids = [...new Set((Array.isArray(input.episode_ids) ? input.episode_ids : []).map((x) => clip(String(x), 80)).filter(Boolean))].slice(0, 10);
  // 回看日期（12-23，成长定位第 3 批）：到这一天回头看这个决定。给了才落键（历史行不变），空＝不回看
  if (has('review_at')) {
    const day = String(input.review_at || '');
    const t = /^\d{4}-\d{2}-\d{2}$/.test(day) ? Date.parse(`${day}T00:00:00Z`) : NaN;
    if (Number.isFinite(t) && new Date(t).toISOString().slice(0, 10) === day) out.review_at = day; else delete out.review_at;
  }
  if (!prev) out.source = DECISION_SOURCES.includes(input.source) ? input.source : 'user';
  return out;
}
export function normalizeDecisionInput(input) { return normalizeDecision(input || {}); }

/** 你的全部决定：定下的时间晚的在前（没有时间的按记下的时间）。 */
export function listDecisions(userId) {
  const life = lifeOf(getProfile(userId));
  const list = Array.isArray(life.decisions) ? life.decisions : [];
  const key = (d) => String(d.decided_at?.value || d.created_at || '');
  return { decisions: [...list].sort((a, b) => key(b).localeCompare(key(a))) };
}
/** from_finding＝{ key, kind }：从简报哪条发现记下来的（只有服务端能给，路由的请求体里带了也不收），只在新建时写。 */
export function saveDecision(userId, input, { id = null, from_finding = null } = {}) {
  const profile = getProfile(userId);
  const life = lifeOf(profile);
  if (!Array.isArray(life.decisions)) life.decisions = [];
  const at = nowIso();
  let saved;
  if (id) {
    const i = life.decisions.findIndex((d) => d.id === id);
    if (i < 0) return null;
    saved = { ...normalizeDecision(input, life.decisions[i]), updated_at: at };
    life.decisions[i] = saved;
  } else {
    saved = {
      id: `dec_${randomId()}`, ...normalizeDecision(input),
      ...(from_finding?.key ? { from_finding: { key: clip(String(from_finding.key), 200), kind: clip(String(from_finding.kind || ''), 60) } } : {}),
      created_at: at, updated_at: at,
    };
    life.decisions.push(saved);
  }
  profile.updated_at = at;
  writeJson(profilePath(userId), profile);
  return saved;
}
export function deleteDecision(userId, id) {
  const profile = getProfile(userId);
  const life = lifeOf(profile);
  const before = Array.isArray(life.decisions) ? life.decisions.length : 0;
  life.decisions = (life.decisions || []).filter((d) => d.id !== id);
  if (life.decisions.length === before) return false;
  profile.updated_at = nowIso();
  writeJson(profilePath(userId), profile);
  return true;
}

// ── 对不上的（MEMORY_LIFE_REDESIGN_2026-11 §4.2 第 2 条、§4.3；字段级设计稿 §8）─────────────────────────
// 判法在 engines/life-conflicts.mjs（给世界的读口 reads.conflicts 也用它）。两条都留着；你点「是 A 那年」就把另一条的时间
// 对齐过去，点「两件不同的事」就记下这一对、不再问。
export function detectLifeConflicts(userId) {
  const life = lifeOf(getProfile(userId));
  const dismissed = Array.isArray(life.dismissed_conflicts) ? life.dismissed_conflicts : [];
  const side = (e) => ({ id: e.id, content: e.content_raw, year: yearOfEpisode(e), event_time: e.event_time, created_at: e.created_at });
  const conflicts = findLifeConflicts(listEpisodes(userId, { limit: 100000 }), { dismissed })
    .map((c) => ({ key: c.key, kind: c.kind, similarity: c.similarity, a: side(c.a), b: side(c.b) }));
  return { conflicts };
}
/** keep: 'a' | 'b' 把另一条的时间对齐过去；'both' 两件不同的事。三种都记下这一对，不再问；null＝收回刚才的回答，这一对重新问（改过的时间由那一端自己放回去）。 */
export function resolveLifeConflict(userId, { a, b, keep } = {}) {
  if (!a || !b || !['a', 'b', 'both', null].includes(keep)) throw new Error('bad_resolution');
  const eps = listEpisodes(userId, { limit: 100000, includeExcluded: true });
  const A = eps.find((e) => e.id === a); const B = eps.find((e) => e.id === b);
  if (!A || !B) return null;
  if (keep === 'a') setEpisodeFlag(userId, B.id, { event_time: A.event_time }, { actor: 'user' });
  if (keep === 'b') setEpisodeFlag(userId, A.id, { event_time: B.event_time }, { actor: 'user' });
  const profile = getProfile(userId);
  const life = lifeOf(profile);
  if (!Array.isArray(life.dismissed_conflicts)) life.dismissed_conflicts = [];
  const k = lifeConflictKey(A.id, B.id);
  if (keep === null) life.dismissed_conflicts = life.dismissed_conflicts.filter((x) => x !== k);
  else if (!life.dismissed_conflicts.includes(k)) life.dismissed_conflicts.push(k);
  life.dismissed_conflicts = life.dismissed_conflicts.slice(-500);
  profile.updated_at = nowIso();
  writeJson(profilePath(userId), profile);
  return { ok: true, keep };
}

// ── 补时间（M2 回填，11-24 按推荐：只补元数据、自动落、标「整理的」、可撤，正文不动）────────────────────
// 规则版：没有发生时间的碎片，原话里只出现一个年份（1950–今年）就补上，精度到月或年、标「约」。
// 一批一个 run_id，改动记进变更流水（actor organize，op backfill），也记进 life.backfill_runs，撤销按它退。
function yearsInText(text) {
  const t = String(text || '');
  const thisYear = new Date().getFullYear();
  const found = new Map();
  for (const m of t.matchAll(/(?<![\d.])(19[5-9]\d|20[0-9]\d)(?:\s*年\s*(\d{1,2})\s*月|[-/.](\d{1,2})(?![\d]))?/g)) {
    const y = Number(m[1]);
    if (y > thisYear) continue;
    const mo = Number(m[2] || m[3] || 0);
    const value = mo >= 1 && mo <= 12 ? `${m[1]}-${String(mo).padStart(2, '0')}` : m[1];
    found.set(m[1], found.has(m[1]) && found.get(m[1]).length > value.length ? found.get(m[1]) : value);
  }
  return [...found.values()];
}
export function backfillEventTimes(userId, { apply = false } = {}) {
  const eps = listEpisodes(userId, { limit: 100000 }).filter((e) => !e.event_time && (e.content_raw || '').trim());
  const items = [];
  for (const ep of eps) {
    const ys = yearsInText(ep.content_raw);
    if (ys.length !== 1) continue;   // 没有或不止一个年份：不猜
    items.push({ id: ep.id, value: ys[0], precision: ys[0].length > 4 ? 'month' : 'year', content: clip(ep.content_raw, 120) });
  }
  if (!apply || !items.length) return { count: items.length, items: items.slice(0, 20), applied: false };
  const runId = `backfill_${Date.now().toString(36)}`;
  for (const it of items) {
    setEpisodeFlag(userId, it.id, { event_time: { value: it.value, precision: it.precision, label: null, approximate: true } },
      { actor: 'organize', runId, op: 'backfill' });
  }
  const profile = getProfile(userId);
  const life = lifeOf(profile);
  if (!Array.isArray(life.backfill_runs)) life.backfill_runs = [];
  life.backfill_runs.push({ run_id: runId, at: nowIso(), kind: 'event_time', items: items.map(({ id, value }) => ({ id, value })) });
  life.backfill_runs = life.backfill_runs.slice(-10);
  profile.updated_at = nowIso();
  writeJson(profilePath(userId), profile);
  return { count: items.length, items: items.slice(0, 20), applied: true, run_id: runId };
}
/**
 * 补细种类（世界开发方案 G9，11-25 定：存量用关键词回填，判不出的留空，可以整批撤回；不调模型）。
 * 只看已经是人生节点、还没有细种类的；类目不动、是谁判的（provenance）也不动。apply=false 只看会补几条。
 */
export function backfillLifeEventKinds(userId, { apply = false } = {}) {
  const eps = listEpisodes(userId, { limit: 100000 }).filter((e) => e.life_event?.kind && !e.life_event.subkind && (e.content_raw || '').trim());
  const items = [];
  for (const ep of eps) {
    const subkind = detectSubkind(ep.content_raw, ep.life_event.kind);
    if (!subkind) continue;                                                 // 认不出：不猜
    items.push({ id: ep.id, value: subkind, kind: ep.life_event.kind, content: clip(ep.content_raw, 120) });
  }
  if (!apply || !items.length) return { count: items.length, scanned: eps.length, items: items.slice(0, 20), applied: false };
  const runId = `backfill_${Date.now().toString(36)}`;
  const byId = new Map(eps.map((e) => [e.id, e]));
  for (const it of items) {
    setEpisodeFlag(userId, it.id, { life_event: { subkind: it.value, provenance: byId.get(it.id).life_event.provenance } },
      { actor: 'organize', runId, op: 'backfill' });
  }
  const profile = getProfile(userId);
  const life = lifeOf(profile);
  if (!Array.isArray(life.backfill_runs)) life.backfill_runs = [];
  life.backfill_runs.push({ run_id: runId, at: nowIso(), kind: 'life_event_subkind', items: items.map(({ id, value }) => ({ id, value })) });
  life.backfill_runs = life.backfill_runs.slice(-10);
  profile.updated_at = nowIso();
  writeJson(profilePath(userId), profile);
  return { count: items.length, scanned: eps.length, items: items.slice(0, 20), applied: true, run_id: runId };
}
/** 记一批回填（撤销按 run_id 退）：最近 10 批。夜里自动落的那几种（annotation-backfill.mjs）用它；补时间与补细种类各自内联记。 */
export function recordBackfillRun(userId, { run_id, kind, items }) {
  if (!run_id || !kind || !Array.isArray(items) || !items.length) return null;
  const profile = getProfile(userId);
  const life = lifeOf(profile);
  if (!Array.isArray(life.backfill_runs)) life.backfill_runs = [];
  const row = { run_id: String(run_id), at: nowIso(), kind: String(kind), items };
  life.backfill_runs.push(row);
  life.backfill_runs = life.backfill_runs.slice(-10);
  profile.updated_at = nowIso();
  writeJson(profilePath(userId), profile);
  return row;
}
/** 撤一批：时间还是这批填的那个，才清回去（你后来自己改过的不动）。 */
export function undoBackfill(userId, runId) {
  const profile = getProfile(userId);
  const life = lifeOf(profile);
  const runs = Array.isArray(life.backfill_runs) ? life.backfill_runs : [];
  const run = runs.find((r) => r.run_id === runId);
  if (!run) return null;
  const eps = new Map(listEpisodes(userId, { limit: 100000, includeExcluded: true }).map((e) => [e.id, e]));
  let undone = 0;
  for (const it of run.items) {
    const ep = eps.get(it.id);
    if (run.kind === 'annotations') {
      // 存量元数据回填（性质 / 主语 / 地点 / 时间）：还是这批补的那个才清；你后来自己改过的不动
      const clear = {};
      if (it.nature && ep?.nature === it.nature) clear.nature = null;
      if (it.subject && ep?.subject?.name === it.subject) clear.subject = null;
      if (it.place && ep?.place?.name === it.place) clear.place = null;
      if (it.when && ep?.event_time?.guessed === true && ep.event_time.value === it.when) clear.event_time = null;
      if (Object.keys(clear).length) {
        setEpisodeFlag(userId, it.id, clear, { actor: 'user', op: 'organize_undo', runId });
        undone++;
      }
      continue;
    }
    if (run.kind === 'life_event_subkind') {
      // 细种类还是这批填的那个才清；类目和别的照旧
      if (ep?.life_event?.subkind === it.value) {
        setEpisodeFlag(userId, it.id, { life_event: { subkind: null, provenance: ep.life_event.provenance } }, { actor: 'user', op: 'organize_undo', runId });
        undone++;
      }
      continue;
    }
    if (ep?.event_time?.value === it.value) {
      setEpisodeFlag(userId, it.id, { event_time: null }, { actor: 'user', op: 'organize_undo', runId });
      undone++;
    }
  }
  const fresh = getProfile(userId);
  const life2 = lifeOf(fresh);
  life2.backfill_runs = (life2.backfill_runs || []).filter((r) => r.run_id !== runId);
  fresh.updated_at = nowIso();
  writeJson(profilePath(userId), fresh);
  return { ok: true, undone };
}

// ── 八维每周快照（MEMORY_LIFE_REDESIGN_2026-11 §3.8，11-24 按推荐：每周一份）─────────────────────────────
// 不另存：每算一次评估本来就追加一行进 dimension-assessment/versions.jsonl（saveDimensionAssessment，INSIGHTS_REVAMP V3），
// 这里按 ISO 周归一——同一周取最后一次，旧的在前，最多 260 周。给世界与别的端读「八维怎么变过来的」。
function isoWeek(d) {
  const t = new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate()));
  const day = t.getUTCDay() || 7;
  t.setUTCDate(t.getUTCDate() + 4 - day);
  const y = t.getUTCFullYear();
  const w = Math.ceil(((t - Date.UTC(y, 0, 1)) / 86400000 + 1) / 7);
  return `${y}-W${String(w).padStart(2, '0')}`;
}
/** rows：评估历史（新的在前，getDimensionAssessmentHistory 的顺序）。 */
export function weeklyDimensionSnapshots(rows) {
  const byWeek = new Map();
  for (const r of Array.isArray(rows) ? rows : []) {
    const d = new Date(r?.generated_at);
    if (Number.isNaN(d.getTime())) continue;
    const week = isoWeek(d);
    if (byWeek.has(week)) continue;   // 新的在前：先见到的就是这一周的最后一次
    const dims = {};
    for (const [k, v] of Object.entries(r.dimensions || {})) {
      dims[k] = { score: typeof v?.score === 'number' ? v.score : null, level_key: v?.level_key || null, status: v?.status || null };
    }
    const overall = typeof r.overall?.score === 'number' ? r.overall.score : (typeof r.overall === 'number' ? r.overall : null);
    byWeek.set(week, { week, at: r.generated_at, overall, dims });
  }
  return { snapshots: [...byWeek.values()].sort((a, b) => a.week.localeCompare(b.week)).slice(-260) };
}
export function listDimensionSnapshots(userId) {
  return weeklyDimensionSnapshots(getDimensionAssessmentHistory(userId, { limit: 5000 }));
}

export function replaceProfile(userId, newProfile, { actor = 'system' } = {}) {
  const v = validateProfile(newProfile);
  if (!v.valid) throw new Error(v.error);
  newProfile.version = PCP_VERSION;
  newProfile.updated_at = nowIso();
  ensureUserDir(userId);
  return withSlotFills(userId, actor, () => {
    writeJson(profilePath(userId), newProfile);
    return newProfile;
  });
}

/**
 * 生活偏好（G18，受控词表那几项，见 ./life-preferences.mjs）。设计给它的家是
 * `core_identity.preferences` —— 与旧的两个自由文本字段同住一个对象；读出来只有词表那几项。
 */
export function getLifePreferences(userId) {
  return pickLifePreferences(getProfile(userId).core_identity?.preferences);
}

/**
 * **整份替换**生活偏好：词表那几项以入参为准（入参里没有的 = 删掉），同一对象上的
 * 其他键（旧的两个自由文本字段）原样保留。返回实际落下的那份。
 *
 * 不走 updateProfile：它的 deepMerge 跳过 null、也删不掉键 —— 撤销一条新增的偏好要删键；
 * 覆盖一条偏好时，新条目的 `source_record_id: null` 会被跳过，旧出处就留在了新条目上。
 */
export function saveLifePreferences(userId, preferences, { actor = 'system' } = {}) {
  return withSlotFills(userId, actor, () => _saveLifePreferences(userId, preferences));
}

function _saveLifePreferences(userId, preferences) {
  const profile = getProfile(userId);
  const ci = (profile.core_identity ||= {});
  const current = ci.preferences && typeof ci.preferences === 'object' && !Array.isArray(ci.preferences)
    ? ci.preferences : {};
  const others = Object.fromEntries(Object.entries(current).filter(([k]) => !PREFERENCE_KEYS.includes(k)));
  const life = pickLifePreferences(preferences);
  ci.preferences = { ...others, ...life };
  profile.updated_at = nowIso();
  writeJson(profilePath(userId), profile);
  return life;
}

// ══════════════════════════════════════════════════════════════════
//  Working Memory (L2)
// ══════════════════════════════════════════════════════════════════

export function getWorkingMemory(userId) {
  ensureUserDir(userId);
  const raw = readJson(workingPath(userId), null);
  if (raw) {
    const migrated = autoMigrateWorking(raw);
    if (migrated !== raw) writeJson(workingPath(userId), migrated);
    pruneExpiredItems(migrated);
    return migrated;
  }
  const wm = createDefaultWorkingMemory();
  writeJson(workingPath(userId), wm);
  return wm;
}

export function updateWorkingMemory(userId, patch, { actor = 'system' } = {}) {
  // 工作记忆里只有这两块碰得到核心槽位（context.challenges / preferences.habits）；每轮对话都写的
  // 连续性、情绪走向那几块不必为槽位多读两遍文件
  if (!patch || !('current_context' in patch || 'habits' in patch)) return _updateWorkingMemory(userId, patch);
  return withSlotFills(userId, actor, () => _updateWorkingMemory(userId, patch));
}

function _updateWorkingMemory(userId, patch) {
  const wm = getWorkingMemory(userId);

  // Goal management
  if (patch.active_goals) {
    wm.active_goals = patch.active_goals;
  }
  if (patch.add_goal) {
    const goal = {
      id: patch.add_goal.id || `goal_${randomId()}`,
      title: patch.add_goal.title,
      phase: patch.add_goal.phase || 'planning',
      progress: patch.add_goal.progress || 0,
      created_at: nowIso(),
    };
    wm.active_goals.push(goal);
  }
  if (patch.update_goal) {
    const idx = wm.active_goals.findIndex(g => g.id === patch.update_goal.id);
    if (idx >= 0) {
      Object.assign(wm.active_goals[idx], patch.update_goal);
    }
  }
  if (patch.remove_goal) {
    wm.active_goals = wm.active_goals.filter(g => g.id !== patch.remove_goal);
  }

  // Current context
  if (patch.current_context) {
    wm.current_context = { ...wm.current_context, ...patch.current_context };
  }

  // Legacy compatibility
  if (patch.active_focus !== undefined) {
    wm.current_context.focus_domain = patch.active_focus;
  }
  if (patch.emotional_trend !== undefined) {
    wm.current_context.emotional_state = patch.emotional_trend;
  }

  // Decisions
  if (patch.recent_decisions) {
    const newDecisions = Array.isArray(patch.recent_decisions) ? patch.recent_decisions : [patch.recent_decisions];
    for (const d of newDecisions) {
      wm.recent_decisions.push({
        decision: d.decision,
        rationale: d.rationale || '',
        ts: d.ts || d.date || nowIso(),
      });
    }
    wm.recent_decisions = wm.recent_decisions.slice(-15);
  }

  // Habits
  if (patch.habits) {
    wm.habits = { ...wm.habits, ...patch.habits };
  }

  // Pending items
  if (patch.pending_items) {
    if (Array.isArray(patch.pending_items)) wm.pending_items = patch.pending_items;
  }
  if (patch.add_pending_item) {
    wm.pending_items.push(patch.add_pending_item);
  }
  if (patch.remove_pending_item) {
    wm.pending_items = wm.pending_items.filter(item => item !== patch.remove_pending_item);
  }

  // Conversation continuity
  if (patch.conversation_continuity) {
    wm.conversation_continuity = { ...wm.conversation_continuity, ...patch.conversation_continuity };
  }

  wm.updated_at = nowIso();
  writeJson(workingPath(userId), wm);
  return wm;
}

function pruneExpiredItems(wm) {
  const cutoff = new Date();
  cutoff.setDate(cutoff.getDate() - WORKING_MEMORY_TTL_DAYS);
  const cutoffStr = cutoff.toISOString();

  wm.recent_decisions = (wm.recent_decisions || []).filter(d => {
    const ts = d.ts || d.date || '';
    return ts >= cutoffStr;
  });
}

// ══════════════════════════════════════════════════════════════════
//  Episodic Memory (L4 raw episodes)
// ══════════════════════════════════════════════════════════════════

export function addEpisode(userId, {
  type, contentRaw, tags, source, sourceId,
  contentStruct, reminderDate, confidence, impactScore, aiExcluded,
  entityIds, dimensions, eventTime, lifeEvent,
  validAt, invalidAt, expiredAt, provenance,
  // 信任面 V1：writeOrigin = **写入路径**，
  // authority / provenance 由 trust.mjs 据此派生，写入方不自报结论。
  // 刻意不叫 origin —— 本文件里 origin 已经是「来源过滤」（chat/manual/import，
  // 见 matchesOrigin），同名两义是留给下一个人的坑。
  writeOrigin, status, authority, evidence, supersedes, supersededBy,
  // 分级存储（记忆模块优化方案 2026-10 §4.3）：全部可选，不传不落键
  tier, salience, importance, decayClass, confidenceExplicit, citedCount, lastCitedAt, coldAt,
  // v2 B5：captureMemory 预生成 id 以便 item 侧先写回链，legacyItemId 写入 episode.legacy_item_id
  id: presetId, legacyItemId,
  // 变更流水（O5）：缺省按 writeOrigin 推 actor；整理批次合并时由调用方给 { actor, runId }
  changeMeta,
  // 只给存量回填与 .gmp 导入用：保留原来记下的时刻（缺省＝此刻）
  createdAt,
  // 抽取 v2 的标注（性质 / 主语 / 地点），types.mjs createEpisode 钳形状
  annotations,
}) {
  ensureUserDir(userId);
  const id = presetId || randomId();
  // 显式值优先于派生值：回填脚本按存量证据定权威，不该被一句 writeOrigin 盖掉。
  const derived = writeOrigin ? deriveTrust(writeOrigin) : null;
  if (derived && !derived.known) {
    console.warn('[PCP] addEpisode: 未登记的写入路径 writeOrigin=', writeOrigin,
      '—— 落 auto_saved/extracted，请去 memory/trust.mjs 登记这条路');
  }
  const episode = createEpisode({
    id,
    legacyItemId,
    userId,
    type,
    contentRaw,
    tags,
    source,
    sourceId,
    status,
    authority: authority ?? derived?.authority,
    evidence,
    supersedes,
    supersededBy,
    contentStruct,
    reminderDate,
    confidence,
    impactScore,
    aiExcluded,
    entityIds,
    dimensions,
    eventTime,
    lifeEvent,
    validAt,
    invalidAt,
    expiredAt,
    provenance: provenance ?? derived?.provenance,
    tier, salience, importance, decayClass, confidenceExplicit, citedCount, lastCitedAt, coldAt,
    createdAt,
    annotations,
  });

  // 按记下时间落月份文件：读取按文件名（月份）从新到旧扫、凑够条数就停，旧时刻的碎片落进本月文件会把真正的新条目挤出去
  const filePath = currentEpisodeFile(userId, episode.created_at);
  fs.appendFileSync(filePath, JSON.stringify(episode) + '\n', 'utf8');
  recordChange(userId, {
    op: 'create', episodeId: episode.id,
    actor: changeMeta?.actor || actorOfOrigin(writeOrigin),
    origin: writeOrigin, supersedes: episode.supersedes, runId: changeMeta?.runId, filed: changeMeta?.filed,
    // 活跃账（AVATAR_WORLD_PRD §10.14.3）夜里只读流水：指纹与三个枚举在这里记下，不记正文
    fingerprint: episode.fingerprint, authority: episode.authority, status: episode.status,
    fictional: episode.source === 'world' || (episode.tags || []).some((t) => FICTIONAL_TAGS.includes(t)),
  });
  return episode;
}

/**
 * 来源归属口径（IA v2 定案，web/mobile 固定项与此保持一致）：
 *   chat   = 与智伴的对话（chat / auto_extract 且无 source_id）
 *   manual = 手动记录（text / voice / image）
 *   import = 来源库导入（source_id 非空，或 source === 'import'）
 */
function matchesOrigin(ep, origin) {
  const src = ep.source || 'text';
  if (origin === 'import') return !!ep.source_id || src === 'import';
  if (origin === 'chat') return !ep.source_id && (src === 'chat' || src === 'auto_extract');
  if (origin === 'manual') return !ep.source_id && (src === 'text' || src === 'voice' || src === 'image');
  return true;
}

/**
 * @param {object} [opts]
 * @param {boolean} [opts.includeExcluded=false] – when false (the default used
 *   by every AI-retrieval path) episodes flagged `ai_excluded` are omitted, so
 *   user-muted memories never reach the model. The owner's own memory browser
 *   passes `includeExcluded: true` to still see (and manage) them.
 * @param {string} [opts.sourceId] – only episodes produced by this import source.
 * @param {'chat'|'manual'|'import'} [opts.origin] – fixed-item filter (来源库固定项).
 */
/**
 * 分级存储（§4.3 / §4.4）两个新选项，**不传 = 输出逐字节照旧**：
 *   tiers     只要这些层（'core' | 'active' | 'cold'）；历史行没有 tier 字段 → 读作 active
 *   statuses  只要这些状态；比的是**投影后**的状态（到期的算 expired），所以 ['active'] 能同时挡掉
 *             provisional / superseded / expired —— 分身与外部 AI 的读口用它
 *
 * lifeOnly    只要带人生节点的和计划（「等你确认」、过了日子的预告用）；不传照旧。上万条记忆里这样的只有几十条，
 *             所以先看那一行的原文里有没有，有才解析：整份解析一遍要占主线程一百毫秒上下
 */
/** 落盘的每一行都是 JSON.stringify 写的，键后面不带空格。 */
const LIFE_ROW = Object.freeze(['"life_event":{', '"nature":"plan"']);
export function listEpisodes(userId, { type, since, limit = 100, includeExcluded = false, dimension, sourceId, origin, includeSuperseded = false, tiers, statuses, lifeOnly = false, closedOnly = false } = {}) {
  const epDir = episodesDir(userId);
  if (!fs.existsSync(epDir)) return [];

  const files = fs.readdirSync(epDir)
    .filter(f => f.endsWith('.jsonl'))
    .sort()
    .reverse();

  const results = [];
  // 到期判定的基准时刻取一次：每行都调一次 nowIso() 既慢，也会让同一次调用里
  // 前后两行用不同的「现在」比较（边界那一条到底算不算过期就成了运气）。
  const now = nowIso();

  for (const file of files) {
    const lines = fs.readFileSync(path.join(epDir, file), 'utf8')
      .split('\n')
      .filter(l => l.trim());

    for (const line of lines) {
      if (lifeOnly && !LIFE_ROW.some((mark) => line.includes(mark))) continue;
      if (closedOnly && !line.includes(CLOSED_ROW)) continue; // 只要对外面的 AI 关上的：一条都没关的账号，读一遍文件就完，不解析
      try {
        const ep = JSON.parse(line);
        if (lifeOnly && !ep.life_event && ep.nature !== 'plan') continue;
        if (closedOnly && !isClosedOutside(ep)) continue;
        if (type && ep.type !== type) continue;
        if (since && ep.created_at < since) continue;
        if (!includeExcluded && ep.ai_excluded) continue;
        // 读出口自愈：存量里有 tags 是一整串字符串的行（模型调 capture_memory 时交的，
        // 见 normalizeTags）。这里是浏览 / 检索 / 导出共用的那道腰 —— 钳在这里，
        // 已经装出去的 App 不用等 OTA 也不会再被一行脏数据崩掉。落盘的那份由
        // scripts/backfill-episode-tags.mjs 修；这一行在回填之后就是空转的一次 isArray。
        if (!Array.isArray(ep.tags)) ep.tags = normalizeTags(ep.tags);
        // 已退场的默认不参与检索（信任面 V2 §4.3 / V4 §9）：它们没被删，只是不再
        // 主动被提起。「失效不删除」——详情页与时间轴仍要看得到「你曾经说过住北京」，
        // 所以浏览面（includeSuperseded）与 AI 检索面在这一点上是分开的。
        //
        // 两种退场，判据不同：
        //   superseded 被更新的说法推翻（status 上有标记，取代时写的）；
        //   expired    到了当初标注的期限 `invalid_at`——**按读取时刻算**，
        //              不靠定时任务。懒判的理由：一条到期记忆的正确行为不该
        //              取决于某个 job 昨晚跑没跑成。
        if (!includeSuperseded && ep.status === 'superseded') continue;
        const expired = !!(ep.invalid_at && ep.invalid_at <= now);
        if (!includeSuperseded && expired) continue;
        //   转冷     近况层（state）过了 `cold_at` 读作冷藏层——**不排除**（10-22 拍板「到期转冷藏」）：
        //            「后天出发去多伦多」半年后仍是那天发生过的事，只是不该再常驻；查东西时照样取得到。
        //            与 expired 一样按读取时刻投影，落盘的 tier 不动（用户收下 / 用则确认时清掉 cold_at）。
        if (ep.cold_at && ep.cold_at <= now && tierOfEpisode(ep) !== 'cold') ep.tier = 'cold';
        if (dimension && !(Array.isArray(ep.dimensions) && ep.dimensions.includes(dimension))) continue;
        if (sourceId && ep.source_id !== sourceId) continue;
        if (origin && !matchesOrigin(ep, origin)) continue;
        if (Array.isArray(tiers) && !tiers.includes(tierOfEpisode(ep))) continue;
        if (Array.isArray(statuses)) {
          const projected = expired && ep.status !== 'superseded' ? 'expired' : normalizeEpisodeStatus(ep.status);
          if (!statuses.includes(projected)) continue;
        }
        // 浏览面看到一条过期记忆时，徽标要说「已过期」。status 是投影不是存量：
        // 到期与否取决于「现在几点」，落盘的值过一天就是错的，所以在这里算。
        results.push(expired && ep.status !== 'superseded' ? { ...ep, status: 'expired' } : ep);
      } catch { /* skip malformed lines */ }
    }

    if (results.length >= limit) break;
  }

  results.sort((a, b) => (b.created_at || '').localeCompare(a.created_at || ''));
  return results.slice(0, limit);
}

/**
 * 只数条数，不构造对象（§4.3 Step 3 / M3）。
 *
 * 计费闸与额度面板要的从来只是一个数字，却在走 `listEpisodes(…, {limit: 100000})
 * .length` —— 为了得到 `3721` 这个数，先把三千多个 episode 全量 JSON.parse 成
 * 对象、推进数组、再按时间排序，然后只读它的 length。写路径上每次配额校验都做
 * 一遍。
 *
 * 这里逐行数：不 parse 整行、不建数组、不排序。只有需要按字段过滤时才 parse
 * （无过滤条件时连 parse 都省掉，直接数非空行）。
 *
 * @param {string} userId
 * @param {{type?:string, since?:string, includeExcluded?:boolean, dimension?:string, sourceId?:string, origin?:string}} [opts]
 * @returns {number}
 */
export function countEpisodes(userId, { type, since, includeExcluded = false, dimension, sourceId, origin } = {}) {
  const epDir = episodesDir(userId);
  if (!fs.existsSync(epDir)) return 0;
  const needsParse = Boolean(type || since || !includeExcluded || dimension || sourceId || origin);

  let n = 0;
  for (const file of fs.readdirSync(epDir)) {
    if (!file.endsWith('.jsonl')) continue;
    let raw;
    try { raw = fs.readFileSync(path.join(epDir, file), 'utf8'); } catch { continue; }
    for (const line of raw.split('\n')) {
      if (!line.trim()) continue;
      if (!needsParse) { n += 1; continue; }
      let ep;
      try { ep = JSON.parse(line); } catch { continue; }   // 与 listEpisodes 同：坏行跳过
      if (type && ep.type !== type) continue;
      if (since && ep.created_at < since) continue;
      if (!includeExcluded && ep.ai_excluded) continue;
      if (dimension && !(Array.isArray(ep.dimensions) && ep.dimensions.includes(dimension))) continue;
      if (sourceId && ep.source_id !== sourceId) continue;
      if (origin && !matchesOrigin(ep, origin)) continue;
      n += 1;
    }
  }
  return n;
}

// ── 关键词召回的分词（A1，EVEROS B9）───────────────────────────────────────
// 改造前这里是**整句子串匹配**：`content_raw.includes(整句 query)`。
// 一句「我上周跑步的成绩怎么样」不可能是任何一条碎片的子串，所以自然语言问句
// 几乎一条都命中不了 —— MEMORY_ARCHITECTURE §8.2 为此立过碑。后果是三路召回里
// 实际只有向量路在工作，嵌入服务一停，关键词路等于零。
//
// 中文没有词边界，而引入分词器是一笔新依赖；**字符二元组**（bigram）是无依赖
// 的标准做法，召回略宽但正是这一路该干的事（精排交给 TSS 与向量分）。
// 英文 / 数字按词切，日文与中文同走 bigram（假名与汉字混排也成立）。

/** 只由停用字组成的 bigram 不进索引 —— 「我在」「的了」这种匹配上了也说明不了什么。 */
const PARTICLES = new Set('的地得'.split(''));
const STOP_CHARS = new Set('的了着过和与及就都也很太还再又在是我你他她它这那有没不请吗呢啊吧把被给让对从向到'.split(''));

/** 文本 → 检索 token 集合（ASCII 按词，CJK 按二元组）。 */
export function tokenizeForSearch(text) {
  const out = new Set();
  const src = String(text || '').toLowerCase();
  // ASCII 词（含数字）：northwind / iphone / 16
  for (const w of src.match(/[a-z0-9]+/g) || []) if (w.length >= 2) out.add(w);
  // CJK 连续段 → 二元组；整段长度为 1 时退化成单字
  for (const run of src.match(/[\u3040-\u30ff\u3400-\u9fff]+/g) || []) {
    if (run.length === 1) { if (!STOP_CHARS.has(run)) out.add(run); continue; }
    for (let i = 0; i + 1 < run.length; i++) {
      const bg = run.slice(i, i + 2);
      if (STOP_CHARS.has(bg[0]) && STOP_CHARS.has(bg[1])) continue;
      if (PARTICLES.has(bg[0]) || PARTICLES.has(bg[1])) continue;
      out.add(bg);
    }
  }
  return out;
}

/**
 * 关键词召回：查询与正文共用同一套切分，命中即 OR 累加（EverOS B9 的
 * 「隐式 AND 会被一个 IDF≈0 的 token 毒成零命中」是同一条理由）。
 *
 * 三档信号，从强到弱：整句子串（原行为，保留且给最高权重）> 标签命中 > 正文 token。
 * 不做 IDF：语料是单用户的几百条，统计量不足以让 IDF 稳定，反而会让罕见错字
 * 权重爆表。精排本来就在下游（TSS + 向量分），这一路只负责**别漏**。
 *
 * ⚠ 未做倒排索引（方案 A1-2）：当前每次只扫最近 500 条（`pool` 可放大），线性打分足够快，
 * 而倒排要额外维护写入时的增量更新与失效，是一笔与收益不匹配的复杂度。
 * 等这一层真的成为热点再说。
 */
/**
 * 这一条为什么被关键词路捞到：查询与正文**共有的那几段原文**（不是二元组——「去冰」这种切片不给人看）。
 * CJK 段取查询里在正文中也出现的最长子串（≥2 字、不全是停用字），ASCII 取共有的词；整句命中就给整句。
 * 最多 3 段，长的在前。只在 `withMatch` 时算（回忆行要用，别的调用方不付这笔钱）。
 */
export function keywordHitTerms(query, content, tags = []) {
  const q = String(query || '').toLowerCase().trim();
  const doc = `${String(content || '').toLowerCase()} ${(tags || []).map((t) => String(t).toLowerCase()).join(' ')}`;
  if (!q) return [];
  if (doc.includes(q)) return [q.slice(0, 24)];
  const out = new Set();
  for (const w of q.match(/[a-z0-9]+/g) || []) {
    if (w.length >= 2 && new RegExp(`(^|[^a-z0-9])${w}([^a-z0-9]|$)`).test(doc)) out.add(w);
  }
  for (const run of q.match(/[\u3040-\u30ff\u3400-\u9fff]+/g) || []) {
    let i = 0;
    while (i < run.length - 1) {
      let j = i + 1;
      while (j < run.length && doc.includes(run.slice(i, j + 1))) j += 1;
      const span = run.slice(i, j);
      if (span.length >= 2 && doc.includes(span) && ![...span].every((c) => STOP_CHARS.has(c) || PARTICLES.has(c))) {
        out.add(span.slice(0, 16));
        i = j;
      } else {
        i += 1;
      }
    }
  }
  return [...out].sort((a, b) => b.length - a.length).slice(0, 3);
}

/**
 * @param {object} [opts]
 * @param {number} [opts.pool=500] 扫多少条最近的记忆（ASSESSMENT P3）。缺省 500 与此前一致；
 *   `recallEpisodes` 按自己的 limit 放大它（top_k=100 时 500 条的池撑不住——更早的事关键词路根本看不见）。
 */
export function searchEpisodes(userId, query, { limit = 50, includeExcluded = false, withMatch = false, pool = 500, anchors = null, boost = null } = {}) {
  if (!query || !query.trim()) {
    return listEpisodes(userId, { limit, includeExcluded });
  }

  const q = query.toLowerCase().trim();
  const qTokens = tokenizeForSearch(q);
  const scan = Math.max(1, Math.floor(Number(pool)) || 500);
  const all = listEpisodes(userId, { limit: scan, includeExcluded });
  if (!qTokens.size) {
    // 查询里一个可用 token 都没有（纯标点 / 纯停用字）→ 退回原来的子串行为
    return all.filter(ep => (ep.content_raw || '').toLowerCase().includes(q)).slice(0, limit);
  }

  const scored = [];
  for (const ep of all) {
    const content = String(ep.content_raw || '').toLowerCase();
    const tags = (ep.tags || []).map(t => String(t).toLowerCase());
    let score = 0;

    if (content.includes(q)) score += 10;                       // 整句命中：最强信号
    for (const t of tags) {
      if (t === q || q.includes(t) || t.includes(q)) score += 4; // 标签是人手标的，比正文可信
    }
    const docTokens = tokenizeForSearch(content + ' ' + tags.join(' '));
    let hit = 0;
    for (const tok of qTokens) if (docTokens.has(tok)) hit += 1;
    if (hit) score += hit / qTokens.size * 3;                    // 覆盖率而非绝对命中数
    // 专名与引号加权（keyword-boost.mjs，MEMORY_KEYWORD_BOOST 开着时 recall 才传 anchors）
    if (anchors && boost) score += anchorPoints(anchors, content + ' ' + tags.join(' '), boost).points;

    if (score > 0) scored.push({ ep, score });
  }

  return scored
    .sort((a, b) => b.score - a.score)
    .slice(0, limit)
    // withMatch：给回忆行带上「命中了哪几段字」——拷贝一份再挂，别把字段写进缓存里的原件
    .map(x => (withMatch
      ? { ...x.ep, _kw: { terms: keywordHitTerms(q, x.ep.content_raw, x.ep.tags) } }
      : x.ep));
}

export function getUnconsolidatedEpisodes(userId, { limit = 100 } = {}) {
  const all = listEpisodes(userId, { limit: 500 });
  // 分级存储（§4.5）：按分级保留的未确认件与冷藏层不折进画像——画像是「确定的你」，
  // 它们要么还没被确认、要么分量低。开关关着时与此前一样（导入的 provisional 照旧参与）。
  const tiered = String(process.env.MEMORY_TIERED_WRITE || '').trim().toLowerCase();
  if (['on', '1', 'true', 'yes'].includes(tiered)) {
    return all.filter(ep => !ep.consolidated && ep.status !== 'provisional' && ep.tier !== 'cold').slice(0, limit);
  }
  return all.filter(ep => !ep.consolidated).slice(0, limit);
}

/**
 * @param {string[]} episodeIds 这一轮看过的
 * @param {{ keptOut?: string[] }} [opts] 其中没写进画像的（写的时候对外面的 AI 关着）。记一笔 not_in_profile：画像里没有它，
 *   给外面的那份画像就不用为它少给；这会儿又打开了的不标，下一晚接着写进去。
 */
export function markEpisodesConsolidated(userId, episodeIds, { keptOut = [] } = {}) {
  const epDir = episodesDir(userId);
  if (!fs.existsSync(epDir)) return;
  const idSet = new Set(episodeIds);
  const outSet = new Set(keptOut);

  const files = fs.readdirSync(epDir).filter(f => f.endsWith('.jsonl'));

  for (const file of files) {
    const filePath = path.join(epDir, file);
    const lines = fs.readFileSync(filePath, 'utf8').split('\n').filter(l => l.trim());
    let modified = false;
    const updated = lines.map(line => {
      try {
        const ep = JSON.parse(line);
        if (idSet.has(ep.id) && !ep.consolidated) {
          if (outSet.has(ep.id)) {
            if (!isClosedOutside(ep)) return line;
            ep.not_in_profile = true;
          }
          ep.consolidated = true;
          modified = true;
          return JSON.stringify(ep);
        }
        return line;
      } catch {
        return line;
      }
    });
    if (modified) {
      writeFileAtomic(filePath, updated.join('\n') + '\n');
    }
  }
}

/**
 * Increment usage_count for an episode (for TSS access_freq).
 *
 * P0-C2（架构文档 H11）：批量化。原实现每次检索命中都全读+重写+fsync 命中的
 * 月文件（一轮最多 5 次），把纯读操作变成写放大直接叠进 chat TTFB。现在改为
 * 进程内累积、5 分钟批量落盘（每个月文件至多一读一写）。usage_count 只喂 TSS
 * 的 access_freq 排序权重——崩溃丢掉最近几分钟的计数无伤大雅。
 */
const USAGE_FLUSH_MS = 5 * 60_000;
const _pendingUsage = new Map(); // userId -> Map<episodeId, delta>
let _usageFlushTimer = null;

/**
 * 「回复里引用了这条」（分级存储 §4.5，用则确认的信号）：与 usage 同一个批量写盘——usage 是「注入过」，
 * cited 是「模型真的拿它回答了」（正文里的 [M#]）。写 cited_count / last_cited_at。
 */
const _pendingCites = new Map(); // userId -> Map<episodeId, delta>
export function incrementEpisodeCitation(userId, episodeId) {
  if (!userId || !episodeId) return;
  let m = _pendingCites.get(userId);
  if (!m) { m = new Map(); _pendingCites.set(userId, m); }
  m.set(episodeId, (m.get(episodeId) || 0) + 1);
  if (!_usageFlushTimer) {
    _usageFlushTimer = setTimeout(() => {
      _usageFlushTimer = null;
      try { flushEpisodeUsage(); } catch (e) { console.warn('[PCP] usage flush failed:', e?.message); }
    }, USAGE_FLUSH_MS);
    _usageFlushTimer.unref?.();
  }
}

export function incrementEpisodeUsage(userId, episodeId) {
  let m = _pendingUsage.get(userId);
  if (!m) { m = new Map(); _pendingUsage.set(userId, m); }
  m.set(episodeId, (m.get(episodeId) || 0) + 1);
  if (!_usageFlushTimer) {
    _usageFlushTimer = setTimeout(() => {
      _usageFlushTimer = null;
      try { flushEpisodeUsage(); } catch (e) { console.warn('[PCP] usage flush failed:', e?.message); }
    }, USAGE_FLUSH_MS);
    _usageFlushTimer.unref?.();
  }
}

/** 把累积的 usage 增量写回月度文件。优雅停机时也会被调用（best-effort）。 */
export function flushEpisodeUsage() {
  // 引用计数（分级存储 §4.5）搭同一趟写盘：先把只有引用、没有 usage 的人也排进来
  for (const userId of _pendingCites.keys()) if (!_pendingUsage.has(userId)) _pendingUsage.set(userId, new Map());
  for (const [userId, deltas] of [..._pendingUsage]) {
    _pendingUsage.delete(userId);
    const cites = _pendingCites.get(userId) || new Map();
    _pendingCites.delete(userId);
    const epDir = episodesDir(userId);
    if (!fs.existsSync(epDir)) continue;
    const remaining = new Map(deltas);
    const citesLeft = new Map(cites);
    const files = fs.readdirSync(epDir).filter(f => f.endsWith('.jsonl'));
    for (const file of files) {
      if (!remaining.size && !citesLeft.size) break;
      const filePath = path.join(epDir, file);
      let modified = false;
      const lines = fs.readFileSync(filePath, 'utf8').split('\n').filter(l => l.trim());
      const updated = lines.map(line => {
        try {
          const ep = JSON.parse(line);
          const d = remaining.get(ep.id);
          const c = citesLeft.get(ep.id);
          if (d || c) {
            if (d) {
              ep.usage_count = (ep.usage_count || 0) + d;
              // 信任面 V1：usage_count 只数次数，答不出「多久没提起」——而记忆卡上
              // 要显示的正是后者，沉睡复核（stale）判的也是它。同一次写盘顺带记下，
              // 不额外开一趟 IO。
              ep.last_accessed_at = new Date().toISOString();
              remaining.delete(ep.id);
            }
            if (c) {
              ep.cited_count = (ep.cited_count || 0) + c;
              ep.last_cited_at = new Date().toISOString();
              citesLeft.delete(ep.id);
            }
            modified = true;
            return JSON.stringify(ep);
          }
          return line;
        } catch {
          return line;
        }
      });
      if (modified) writeFileAtomic(filePath, updated.join('\n') + '\n');
    }
  }
}

/** 取代者接着关：已经关着的不动，也不多记一笔流水。 */
function closeOutside(userId, episodeId) {
  const next = currentEpisodes(userId, [episodeId])?.get(episodeId);
  if (!isClosedOutside(next)) setEpisodeFlag(userId, next?.id || episodeId, { outside_ai_excluded: true }, { actor: 'system' });
}

/**
 * Patch whitelisted privacy fields on a single episode (currently `ai_excluded`).
 * Rewrites the containing monthly file in place. Returns the updated episode, or
 * null if not found.
 */
export function setEpisodeFlag(userId, episodeId, patch = {}, changeMeta = {}) {
  const epDir = episodesDir(userId);
  if (!fs.existsSync(epDir)) return null;

  const files = fs.readdirSync(epDir).filter(f => f.endsWith('.jsonl'));
  for (const file of files) {
    const filePath = path.join(epDir, file);
    const lines = fs.readFileSync(filePath, 'utf8').split('\n').filter(l => l.trim());
    let found = null;
    const updated = lines.map(line => {
      try {
        const ep = JSON.parse(line);
        if (ep.id === episodeId) {
          if ('ai_excluded' in patch) ep.ai_excluded = !!patch.ai_excluded;
          // 只对外面的 AI 关上（closed-outside.mjs）：智伴照样能用。关着才有这个键
          if ('outside_ai_excluded' in patch) {
            if (patch.outside_ai_excluded === true) ep.outside_ai_excluded = true;
            else {
              delete ep.outside_ai_excluded;
              if (ep.not_in_profile) { delete ep.not_in_profile; ep.consolidated = false; } // 关着的时候画像没写它：下一晚补上
            }
          }
          if ('impact_score' in patch && typeof patch.impact_score === 'number' && !Number.isNaN(patch.impact_score)) {
            ep.impact_score = Math.max(0, Math.min(1, patch.impact_score)); // 降权/恢复
          }
          if ('confirmed' in patch) ep.confirmed = !!patch.confirmed;
          // 确认的方式与时间（G11；待确认里转正 provisional 时写）：只收 single / batch 与能解析的时间
          if (patch.confirmed_via === 'single' || patch.confirmed_via === 'batch') ep.confirmed_via = patch.confirmed_via;
          if (typeof patch.confirmed_at === 'string' && Number.isFinite(Date.parse(patch.confirmed_at))) ep.confirmed_at = patch.confirmed_at;
          // 撤销用（更正一条情节收下以后又撤销，§4.5）：null 清回没确认过
          if (patch.confirmed_via === null) delete ep.confirmed_via;
          if (patch.confirmed_at === null) delete ep.confirmed_at;
          // 分身可用范围：inherit＝跟随维度（不留字段），never＝永不对外
          if ('persona_audience' in patch && EPISODE_AUDIENCES.includes(patch.persona_audience)) {
            if (patch.persona_audience === 'inherit') delete ep.persona_audience;
            else ep.persona_audience = patch.persona_audience;
          }
          if ('entity_ids' in patch && Array.isArray(patch.entity_ids)) {
            ep.entity_ids = patch.entity_ids.map(String); // 图鉴卡关联（手动改链）
          }
          if ('add_entity_ids' in patch && Array.isArray(patch.add_entity_ids)) {
            const cur = new Set(Array.isArray(ep.entity_ids) ? ep.entity_ids : []);
            for (const eid of patch.add_entity_ids) cur.add(String(eid));
            ep.entity_ids = [...cur]; // 建卡回链（合并，不清空既有关联）
          }
          if ('dimensions' in patch && Array.isArray(patch.dimensions)) {
            ep.dimensions = patch.dimensions.filter((d) => LIFE_DIMENSIONS.includes(d)); // 维度改归属
          }
          if ('plan_outcome' in patch) {
            // 计划闭合（MEMORY_LIFE_REDESIGN_2026-11 §3.5 / §4.2 第 4 条）：过了日子的计划，做了 / 没做；null 撤回
            // 11-26：挂着的人生节点跟着走——做了＝从「将要」变成「已经发生」（分量照旧，你可以再改）；
            // 撤回或改成没做＝是因为这一句才变的，就放回「将要」（plan_flipped 记着是不是这一句变的，你自己改过的不动）
            const le = ep.life_event && typeof ep.life_event === 'object' ? ep.life_event : null;
            const unflip = () => {
              if (ep.plan_flipped && le?.status === 'happened') ep.life_event = { ...le, status: 'upcoming' };
              delete ep.plan_flipped;
            };
            if (patch.plan_outcome === null) {
              delete ep.plan_outcome;
              unflip();
            } else if (['done', 'missed'].includes(patch.plan_outcome)) {
              ep.plan_outcome = patch.plan_outcome;
              if (patch.plan_outcome === 'done' && le?.status === 'upcoming') {
                ep.life_event = { ...le, status: 'happened' };
                ep.plan_flipped = true;
              } else if (patch.plan_outcome === 'missed') {
                unflip();
              }
            }
          }
          if ('type' in patch && EPISODE_TYPES.includes(patch.type)) {
            ep.type = patch.type; // 性质（类型）就地改（MEMORY_UI_FIELD_SPEC_2026-11 §3.2）：不造新版本
          }
          // 去重 B2：复述命中——次数 + 最后一次提起 + 这一轮原话追加进证据（标 restated），正文不动
          if ('restated' in patch && patch.restated && typeof patch.restated === 'object') {
            ep.seen_count = (Number(ep.seen_count) || 0) + 1;
            ep.last_seen_at = typeof patch.restated.at === 'string' ? patch.restated.at : nowIso();
            const extra = Array.isArray(patch.restated.evidence) ? patch.restated.evidence : [];
            if (extra.length) ep.evidence = normalizeEvidence([...(Array.isArray(ep.evidence) ? ep.evidence : []), ...extra]);
          }
          // 抽取 v2 的三样标注（性质 / 地点 / 主语）：null 清除；合法值覆盖；不合法的不动
          for (const key of ['nature', 'place', 'subject']) {
            if (!(key in patch)) continue;
            if (patch[key] === null) { delete ep[key]; continue; }
            const norm = normalizeAnnotations({ [key]: patch[key] })[key];
            if (norm) ep[key] = norm;
          }
          // 存量元数据回填（annotation-backfill.mjs）判过的记号：判过、一样都没补上的也落，免得每晚再交给模型一次
          if (typeof patch.annotated_at === 'string' && Number.isFinite(Date.parse(patch.annotated_at))) ep.annotated_at = patch.annotated_at;
          if ('event_time' in patch) {
            // 事件发生时间（时间轴）：null 清除回退 created_at；否则归一化存储
            // 你自己写的时间不再是推测（客户端会把读到的整个对象原样写回来，那个记号要在这里拿掉）
            ep.event_time = patch.event_time === null ? null : normalizeEventTime(changeMeta?.actor === 'user' ? { ...patch.event_time, guessed: false } : patch.event_time);
          }
          if ('life_event' in patch) {
            // 人生节点标注：null 清除；否则**合并**到已有标注上再归一。
            //
            // 合并而不是整体替换：编辑面只给「类目」与「等级」两个开关，而
            // transition / place 是抽取时算出来的事实。整体替换的话，用户点一下
            // 「迁徙」就会把「无EP → EP获批」和「🇸🇬 新加坡」一起抹掉 —— 卡面
            // 当场少两行，而且没有任何报错（这个缺陷在走查里真出现过一次）。
            // 手动改动一律标 user：判定链里用户压过机器，回填脚本据此跳过（§4）。
            ep.life_event = patch.life_event === null
              ? null
              : normalizeLifeEvent({
                ...(ep.life_event || {}),
                ...patch.life_event,
                provenance: patch.life_event?.provenance || 'user',
              });
            // 你自己改过人生节点：以后撤回「做了」也不再替你改回去（计划闭合那一格只管它自己变的）
            if ((patch.life_event?.provenance || 'user') === 'user') delete ep.plan_flipped;
          }
          if ('source_id' in patch) {
            ep.source_id = patch.source_id ? String(patch.source_id) : null; // 来源回链（导入确认/存量回填）
          }
          if ('source' in patch && EPISODE_SOURCES.includes(patch.source)) {
            ep.source = patch.source; // 存量脏值修正（回填脚本用），仅接受白名单值
          }
          if ('tags' in patch) ep.tags = normalizeTags(patch.tags); // 存量形状修正（回填脚本用）；路由层不放行这个键
          // 这一行反正要重写：顺手把脏形状修了。否则 PATCH 的回包（不经 listEpisodes
          // 的读出口自愈）会把字符串 tags 原样交回客户端，前端替换进列表后照崩。
          else if (!Array.isArray(ep.tags)) ep.tags = normalizeTags(ep.tags);
          // ── 信任面字段───────────────────
          // authority 只接受白名单值，且**只有回填脚本与内部流程**该传它：
          // 路由层不把它放进 patch 白名单，客户端无从自报权威。
          if ('authority' in patch && AUTHORITY_VALUES.includes(patch.authority)) {
            ep.authority = patch.authority;
          }
          if ('status' in patch) ep.status = normalizeEpisodeStatus(patch.status);
          if ('evidence' in patch) ep.evidence = normalizeEvidence(patch.evidence);
          if ('supersedes' in patch && Array.isArray(patch.supersedes)) {
            ep.supersedes = patch.supersedes.map(String).slice(0, 16);
          }
          if ('superseded_by' in patch) {
            ep.superseded_by = patch.superseded_by ? String(patch.superseded_by) : null;
          }
          if ('expired_at' in patch) ep.expired_at = patch.expired_at || null;
          // ── 分级存储（§4.3 / §4.5）：层与显著度是系统投影，夜间重算可直写；路由层不放行这些键 ──
          if ('tier' in patch) {
            const t = normalizeTier(patch.tier);
            if (t) ep.tier = t; else delete ep.tier; // 非法 / null = 回到「缺字段读作 active」
          }
          if ('salience' in patch) {
            const s = Number(patch.salience);
            if (Number.isFinite(s)) ep.salience = Math.max(0, Math.min(1, s)); else delete ep.salience;
          }
          if ('importance' in patch) {
            if (EPISODE_IMPORTANCE.includes(patch.importance)) ep.importance = patch.importance; else delete ep.importance;
          }
          if ('decay_class' in patch) {
            if (DECAY_CLASSES.includes(patch.decay_class)) ep.decay_class = patch.decay_class; else delete ep.decay_class;
          }
          if ('confidence_explicit' in patch && typeof patch.confidence_explicit === 'boolean') {
            ep.confidence_explicit = patch.confidence_explicit;
          }
          if ('cited_count' in patch && Number.isInteger(patch.cited_count) && patch.cited_count >= 0) {
            ep.cited_count = patch.cited_count;
          }
          if ('last_cited_at' in patch) ep.last_cited_at = patch.last_cited_at || null;
          if ('cold_at' in patch) {
            const at = patch.cold_at ? new Date(patch.cold_at) : null;
            if (at && !Number.isNaN(at.getTime())) ep.cold_at = at.toISOString(); else delete ep.cold_at; // null = 不再转冷
          }
          // 回链用：只加不删（记录互链 `record:<id>`、槽位 `slot:<id>` 这类系统标签）
          if ('add_tags' in patch && Array.isArray(patch.add_tags)) {
            ep.tags = normalizeTags([...(Array.isArray(ep.tags) ? ep.tags : []), ...patch.add_tags.map(String)]);
          }
          // 脱钩用（记录互链 §4.2：记录删了 / 撤销收下，清掉 `record:<id>`）。只给内部流程，路由层不放行。
          if ('remove_tags' in patch && Array.isArray(patch.remove_tags)) {
            const drop = new Set(patch.remove_tags.map(String));
            ep.tags = normalizeTags((Array.isArray(ep.tags) ? ep.tags : []).filter((t) => !drop.has(String(t))));
          }
          // content_struct 浅合并（记录互链的 record / record_draft）：值为 null 的键就写 null——
          // 「链过、已脱钩」与「从没链过」要分得开。只给内部流程，路由层不放行。
          if ('content_struct_merge' in patch && patch.content_struct_merge && typeof patch.content_struct_merge === 'object' && !Array.isArray(patch.content_struct_merge)) {
            ep.content_struct = { ...(ep.content_struct && typeof ep.content_struct === 'object' ? ep.content_struct : {}), ...patch.content_struct_merge };
          }
          // 成立期（R2）：整理批次「归档」写 invalid_at＝现在（读出口按它判过期，AI 不再提起，
          // 记忆页仍看得到），撤销时写回原值。路由层不放行这两个键。
          if ('invalid_at' in patch) ep.invalid_at = patch.invalid_at || null;
          if ('valid_at' in patch) ep.valid_at = patch.valid_at || null;
          if ('provenance' in patch) ep.provenance = normalizeProvenance(patch.provenance);
          if ('fingerprint' in patch) ep.fingerprint = patch.fingerprint || null;
          if ('content_raw' in patch && typeof patch.content_raw === 'string') {
            // 正文改写只走「生成新版本」那条路（V2 §6.3）；这里留口是给回填脚本
            // 补 fingerprint 用的，正文本身不该在这里被就地改。
            ep.content_raw = patch.content_raw;
          }
          // 撤销用（1.0「说一句就改」）：这几格原样放回改之前的样子，本来没有的键去掉——不归一、不合并、不标成你写的。
          // 只给内部流程，路由层不放行
          if (patch.put_back) {
            for (const [k, v] of Object.entries(patch.put_back)) {
              if (v === undefined) delete ep[k]; else ep[k] = v;
            }
          }
          // 任何一次 patch 都刷新 updated_at —— 没有它就分不清「一直没动过」和
          // 「昨天刚改过」，而记忆卡与沉睡复核都要看这个。
          ep.updated_at = new Date().toISOString();
          found = ep;
          return JSON.stringify(ep);
        }
        return line;
      } catch {
        return line;
      }
    });
    if (found) {
      writeFileAtomic(filePath, updated.join('\n') + '\n');
      // 原文层的遗忘规则（raw-hidden.mjs）：标 AI 不可见 → 它出自的原话也从原文检索里退场；改回可见 → 回来
      if ('ai_excluded' in patch) {
        try {
          if (found.ai_excluded) hideRawSources(userId, found, 'ai_excluded');
          else unhideRawSources(userId, episodeId, { onlyReason: 'ai_excluded' });
        } catch (e) { console.warn('[PCP] raw hidden ledger failed:', e?.message || e); }
        if (found.ai_excluded) dropFromReads(userId, found);
      }
      // 变更流水（O5）：只记给人看的键；被新版本取代单独记成 supersede
      const fields = loggedFlagFields(patch.put_back || patch);
      if (Object.keys(fields).length) {
        const superseding = patch.status === 'superseded';
        recordChange(userId, {
          // 调用方可以点名这次改动是什么（整理批次的 archive / organize_undo）
          op: changeMeta.op || (superseding ? 'supersede' : 'flag'), episodeId,
          actor: changeMeta.actor, runId: changeMeta.runId,
          ...(superseding ? { supersededBy: patch.superseded_by } : { fields }),
        });
      }
      // 对外面的 AI 关上的是这件事，不是这一版说法：被新的说法取代，新的那条接着关；打开了，旧的几版一起打开
      if (patch.status === 'superseded' && patch.superseded_by && isClosedOutside(found)) closeOutside(userId, String(patch.superseded_by));
      if ('outside_ai_excluded' in patch && !isClosedOutside(found)) {
        for (const old of closedVersionsOf(listEpisodes(userId, { limit: 1_000_000, includeExcluded: true, includeSuperseded: true }), episodeId)) {
          setEpisodeFlag(userId, old.id, { outside_ai_excluded: false }, changeMeta);
        }
      }
      return found;
    }
  }
  return null;
}

/**
 * 共享标签：批量写 `context` / `sensitive` / `tagged_at`。一趟扫过所有月度文件。
 *
 * **不动 updated_at**：打标不是内容改动——沉睡复核与记忆卡拿 updated_at 判断「最近改过」，存量回填要是顺手刷新了它，
 * 所有记忆一夜之间都成了「刚改过」。也不走 setEpisodeFlag：那条路每一次都刷新 updated_at（它就是为了这个）。
 * @param {string} userId
 * @param {{ id: string, context?: string|null, sensitive?: string[], tagged_at?: string }[]} updates
 * @returns {number} 写上的条数
 */
export function setEpisodeShareTags(userId, updates = []) {
  const byId = new Map((updates || []).filter((u) => u && u.id).map((u) => [String(u.id), u]));
  if (!byId.size) return 0;
  const epDir = episodesDir(userId);
  if (!fs.existsSync(epDir)) return 0;
  let changed = 0;
  for (const file of fs.readdirSync(epDir).filter((f) => f.endsWith('.jsonl'))) {
    const filePath = path.join(epDir, file);
    const lines = fs.readFileSync(filePath, 'utf8').split('\n').filter((l) => l.trim());
    let touched = false;
    const out = lines.map((line) => {
      try {
        const ep = JSON.parse(line);
        const u = byId.get(ep.id);
        if (!u) return line;
        ep.context = u.context === 'life' || u.context === 'work' ? u.context : null;
        ep.sensitive = Array.isArray(u.sensitive) ? u.sensitive.map(String).slice(0, 8) : ['maybe'];
        ep.tagged_at = u.tagged_at || new Date().toISOString();
        touched = true;
        changed += 1;
        return JSON.stringify(ep);
      } catch {
        return line;
      }
    });
    if (touched) writeFileAtomic(filePath, out.join('\n') + '\n');
  }
  return changed;
}

/**
 * 找原因的证据（世界开发方案 G10；判法在 engines/reason-evidence.mjs，判的那一趟在 reason-sweep.mjs）：
 * 批量写 reasons / reasons_at。同共享标签：**不动 updated_at**；判过、一条都不沾也落（空数组）。
 * updates: [{ id, reasons: [{ id, stance, said? }], reasons_at }]。返回写了几条。
 */
export function setEpisodeReasons(userId, updates = []) {
  const byId = new Map((updates || []).filter((u) => u && u.id).map((u) => [String(u.id), u]));
  if (!byId.size) return 0;
  const epDir = episodesDir(userId);
  if (!fs.existsSync(epDir)) return 0;
  let changed = 0;
  for (const file of fs.readdirSync(epDir).filter((f) => f.endsWith('.jsonl'))) {
    const filePath = path.join(epDir, file);
    const lines = fs.readFileSync(filePath, 'utf8').split('\n').filter((l) => l.trim());
    let touched = false;
    const out = lines.map((line) => {
      try {
        const ep = JSON.parse(line);
        const u = byId.get(ep.id);
        if (!u) return line;
        ep.reasons = (Array.isArray(u.reasons) ? u.reasons : []).slice(0, 3)
          .filter((r) => r && typeof r.id === 'string' && (r.stance === 'for' || r.stance === 'against'))
          .map((r) => ({ id: r.id, stance: r.stance, ...(r.said === true ? { said: true } : {}) }));
        ep.reasons_at = typeof u.reasons_at === 'string' && Number.isFinite(Date.parse(u.reasons_at)) ? u.reasons_at : new Date().toISOString();
        touched = true;
        changed += 1;
        return JSON.stringify(ep);
      } catch {
        return line;
      }
    });
    if (touched) writeFileAtomic(filePath, out.join('\n') + '\n');
  }
  return changed;
}

/** 实体合并：时期上点名的那张卡（G16，伴侣、同住）一并改指过去（去重）。返回改了几段。 */
export function replaceEntityIdInPeriods(userId, fromId, toId) {
  if (!fromId || !toId || fromId === toId) return 0;
  const profile = getProfile(userId);
  const life = lifeOf(profile);
  let changed = 0;
  for (const p of life.periods) {
    if (Array.isArray(p.entity_ids) && p.entity_ids.includes(fromId)) {
      p.entity_ids = [...new Set(p.entity_ids.map((id) => (id === fromId ? toId : id)))];
      changed += 1;
    }
  }
  if (changed) {
    profile.updated_at = nowIso();
    writeJson(profilePath(userId), profile);
  }
  return changed;
}

/**
 * 实体合并的碎片回链重写：episodes.entity_ids 里的 fromId 全部改写为 toId
 * （去重）。逐月度文件重写，返回改写的行数。
 */
export function replaceEntityIdInEpisodes(userId, fromId, toId) {
  const epDir = episodesDir(userId);
  if (!fs.existsSync(epDir) || !fromId || !toId || fromId === toId) return 0;

  let changed = 0;
  const files = fs.readdirSync(epDir).filter(f => f.endsWith('.jsonl'));
  for (const file of files) {
    const filePath = path.join(epDir, file);
    const lines = fs.readFileSync(filePath, 'utf8').split('\n').filter(l => l.trim());
    let modified = false;
    const updated = lines.map(line => {
      try {
        const ep = JSON.parse(line);
        if (Array.isArray(ep.entity_ids) && ep.entity_ids.includes(fromId)) {
          ep.entity_ids = [...new Set(ep.entity_ids.map(id => (id === fromId ? toId : id)))];
          modified = true;
          changed += 1;
          return JSON.stringify(ep);
        }
        return line;
      } catch {
        return line;
      }
    });
    if (modified) writeFileAtomic(filePath, updated.join('\n') + '\n');
  }
  return changed;
}

/**
 * Hard-delete a single episode by id. Rewrites the containing file without the
 * line. Returns true if a row was removed.
 */
/**
 * 删一条 episode 并返回被删的记录（v2 B5：captureMemory 的级联删据 legacy_item_id 删旧层 item）。
 * @returns {object|null} 被删记录；未命中 null
 */
export function removeEpisode(userId, episodeId, changeMeta = {}) {
  const epDir = episodesDir(userId);
  if (!fs.existsSync(epDir)) return null;

  const files = fs.readdirSync(epDir).filter(f => f.endsWith('.jsonl'));
  for (const file of files) {
    const filePath = path.join(epDir, file);
    const lines = fs.readFileSync(filePath, 'utf8').split('\n').filter(l => l.trim());
    const kept = [];
    let removed = false;
    let removedEpisode = null;
    for (const line of lines) {
      try {
        const parsed = JSON.parse(line);
        if (parsed.id === episodeId) { removed = true; removedEpisode = parsed; continue; }
      } catch { /* keep malformed lines */ }
      kept.push(line);
    }
    if (removed) {
      writeFileAtomic(filePath, kept.length ? kept.join('\n') + '\n' : '');
      removeEpisodeEmbedding(userId, episodeId);
      // 删除 / 遗忘 / 撤销收下：它出自的原话也从原文检索里退场（raw-hidden.mjs；不会再被「改回可见」撤掉）
      try { hideRawSources(userId, removedEpisode, 'deleted'); } catch (e) { console.warn('[PCP] raw hidden ledger failed:', e?.message || e); }
      dropFromReads(userId, removedEpisode);
      // 变更流水（O5）：只留指纹前 8 位，正文不进流水（与护照页「删了的」同一口径）
      recordChange(userId, {
        op: 'delete', episodeId, actor: changeMeta.actor, runId: changeMeta.runId,
        fingerprint: removedEpisode?.fingerprint,
      });
      // 只删了这一版、它又关着：它取代过的旧说法接着关（撤销收下的更正会把旧说法放回来；整条一起删的随后就没了）
      if (isClosedOutside(removedEpisode)) {
        for (const old of listEpisodes(userId, { limit: 1_000_000, includeExcluded: true, includeSuperseded: true })) {
          if (old.superseded_by === episodeId) closeOutside(userId, old.id);
        }
      }
      return removedEpisode;
    }
  }
  return null;
}

/**
 * 这些 id 里哪些还在 episodes/*.jsonl 里——不看状态：退场 / 过期 / 静音的都算「在」，只有硬删了的才不在。
 * 向量写入的存在性复核用（HybridMemoryStore：删除那一刻还在路上的嵌入落地时 episode 已经没了），
 * 也给孤儿盘点脚本用。只认 id、不建对象：每行都是 createEpisode 写的、id 打头，取前缀即可，
 * 对不上的行才整行 parse。新月份的文件先扫，刚写下的那条通常第一个文件就找齐了。
 * @param {string} userId
 * @param {Iterable<string>} ids
 * @returns {Set<string>}
 */
export function existingEpisodeIds(userId, ids) {
  const want = new Set([...(ids || [])].filter(Boolean).map(String));
  const found = new Set();
  scanEpisodeLines(userId, want, (id) => found.add(id));
  return found;
}

/** 逐行找 episodes/*.jsonl 里这几条，新月份的文件先扫，找齐就停；找到一条叫一次 onHit(id, 那一行)。 */
function scanEpisodeLines(userId, want, onHit) {
  const left = new Set(want);
  if (!left.size) return;
  const epDir = episodesDir(userId);
  if (!fs.existsSync(epDir)) return;
  const files = fs.readdirSync(epDir).filter(f => f.endsWith('.jsonl')).sort().reverse();
  const HEAD = '{"id":"';
  for (const file of files) {
    for (const line of fs.readFileSync(path.join(epDir, file), 'utf8').split('\n')) {
      if (!line) continue;
      let id = null;
      if (line.startsWith(HEAD)) {
        const end = line.indexOf('"', HEAD.length);
        // 带反斜杠＝id 里有转义字符，前缀切不准，交给整行 parse（UUID 不会走到这里）
        if (end > HEAD.length) id = line.slice(HEAD.length, end);
        if (id !== null && id.includes('\\')) id = null;
      }
      if (id === null) {
        try { id = JSON.parse(line)?.id ?? null; } catch { continue; }
      }
      if (id !== null && left.delete(id)) {
        onHit(id, line);
        if (!left.size) return;
      }
    }
  }
}

/** 就这一条，退场了的也给；没有回 null。 */
export function episodeById(userId, id) {
  let ep = null;
  scanEpisodeLines(userId, id ? [String(id)] : [], (_id, line) => { ep = JSON.parse(line); });
  return ep;
}

/**
 * 夜里整理画像读了哪几条，快照里记着编号（profile-guard.mjs 的 read）。这一条忘掉了、标了「不让 AI 提起」，
 * 连它以前的几版一起从那份记录里去掉。
 */
function dropFromReads(userId, ep) {
  try {
    const file = path.join(userDir(userId), 'profile-snapshots.jsonl');
    if (!fs.existsSync(file)) return;
    const ids = [ep.id];
    for (const id of ids) ids.push(...((id === ep.id ? ep : episodeById(userId, id))?.supersedes || []).filter((x) => !ids.includes(x)));
    const lines = fs.readFileSync(file, 'utf8').split('\n').filter(Boolean);
    if (!lines.some((line) => ids.some((id) => line.includes(id)))) return;
    const rows = lines.map((line) => JSON.parse(line)).map((row) => (row.read ? { ...row, read: row.read.filter((id) => !ids.includes(id)) } : row));
    fs.writeFileSync(file, `${rows.map((row) => JSON.stringify(row)).join('\n')}\n`, 'utf8');
  } catch (e) { console.warn('[PCP] read log failed:', e?.message || e); }
}

/** 改正链最多走几跳（同 supersede.mjs 找当前版）。 */
const MAX_VERSION_HOPS = 32;

/**
 * 这些 id 现在各是哪一条：改正过的顺着 superseded_by 走到现在那一版。删掉的（连同现在那一版删掉的）不在里面。
 * 对话里「记下了」那一行刷新以后用它换成现在的样子：只为几条，不把整个人的记忆读一遍。
 * @param {string} userId
 * @param {Iterable<string>} ids
 * @returns {Map<string, object>|null} 给的 id → 现在那一条；锁着、读出来是占位的时候是 null
 */
export function currentEpisodes(userId, ids) {
  const asked = [...new Set([...(ids || [])].filter(Boolean).map(String))];
  const rows = new Map();   // 找过的 id → 那一行；找过、没有的是 null
  /** 沿着找到的行往后走：走到头，或者走到还没找过的那一条。转圈的停在圈里。 */
  const latest = (id) => {
    const seen = new Set();
    let cur = id;
    while (rows.get(cur)?.superseded_by && !seen.has(cur)) { seen.add(cur); cur = String(rows.get(cur).superseded_by); }
    return cur;
  };
  for (let hop = 0; hop <= MAX_VERSION_HOPS; hop += 1) {
    const want = new Set(asked.map(latest).filter((id) => !rows.has(id)));
    if (!want.size) break;
    for (const id of want) rows.set(id, null);
    scanEpisodeLines(userId, want, (id, line) => { try { rows.set(id, JSON.parse(line)); } catch { /* 坏行当没有 */ } });
  }
  const now = new Map(asked.map((id) => [id, rows.get(latest(id))]).filter(([, ep]) => ep && !ep.superseded_by));
  return [...now.values()].some((ep) => isSealedPlaceholder(ep.content_raw)) ? null : now;
}

/** 布尔契约保持不变（既有调用方与 privacy 测试都钉着它）。 */
export function deleteEpisode(userId, episodeId, changeMeta = {}) {
  return !!removeEpisode(userId, episodeId, changeMeta);
}

/**
 * Hard-delete a user's entire on-disk memory footprint (profile.json,
 * working.json, episodes/, conflicts.json, consolidation.log). Idempotent —
 * a no-op if the directory is already gone.
 */
export function wipeUserMemory(userId) {
  const dir = userDir(userId);
  if (fs.existsSync(dir)) {
    fs.rmSync(dir, { recursive: true, force: true });
    return true;
  }
  return false;
}

// ══════════════════════════════════════════════════════════════════
//  Episode Embeddings (L4 vector index — file sidecar)  [P1]
//
//  Stored in embeddings.json as { model, dim, vectors: { [episodeId]: [] } }.
//  Vector generation (LLM call) lives in ../embedding.mjs; this layer only
//  persists and brute-force cosine-scans them — the file analog of pgvector.
//  For a single internal user this is a few hundred vectors → trivially fast.
// ══════════════════════════════════════════════════════════════════

function cosineSimilarity(a, b) {
  let dot = 0, na = 0, nb = 0;
  for (let i = 0; i < a.length; i++) {
    dot += a[i] * b[i];
    na += a[i] * a[i];
    nb += b[i] * b[i];
  }
  if (na === 0 || nb === 0) return 0;
  return dot / (Math.sqrt(na) * Math.sqrt(nb));
}

// ── 向量矩阵缓存（Phase 2 / §4.3 Step 1，架构文档 H10）────────────────────────
//
// searchEpisodesByVector 原先每次检索都 `JSON.parse(embeddings.json)`。那个文件
// 是**美化过的 JSON 浮点数**：5000 条 × 1024 维 ≈ 几十 MB 文本，同步 parse 一次
// 就是几百毫秒，而且整段阻塞事件循环——聊天每一轮都要走一次。**慢的是 parse，
// 不是几千条的余弦本身**（余弦是几毫秒的事）。
//
// 所以缓存的不是文件内容，是**解析并打平后的矩阵**：
//   flat    Float32Array   所有向量首尾相接（一段连续内存，不是几千个 JS 数组）
//   offsets 每行在 flat 里的起点          dims 每行维度（混维时的守卫依据）
//   norms   每行的模长，建表时算好        ids   行号 → episodeId
// 检索时每行只做一次点积，除以 (queryNorm × norms[i])——把原来每行重复计算的
// 两个模长也一起省掉了。
//
// 失效走两道，缺一不可：
//   · **写侧显式 delete**（save/saveBatch/remove/prune 各一行）。只靠 mtime 不行：
//     覆盖一条同维向量时文件大小不变，而 mtime 的毫秒精度在同一毫秒内的连写下
//     可能纹丝不动 —— 那会静默读到旧向量，是最难查的一类。
//   · **mtime+size 校验**（与 store.mjs 请求级缓存同一条纪律），负责跨进程：
//     另一个进程写同一个卷时，本进程的显式失效管不着，靠这道看见。
// 上限 LRU 200 用户，防内存无界。
const MATRIX_CACHE_MAX = Number(process.env.EMBED_MATRIX_CACHE_MAX || 200);
/** @type {Map<string, {mtimeMs:number,size:number,ids:string[],flat:Float32Array,offsets:Int32Array,dims:Int32Array,norms:Float64Array}>} */
const _matrixCache = new Map();

function buildMatrix(data) {
  const ids = [];
  const rows = [];
  const models = [];
  let total = 0;
  for (const [id, rec] of Object.entries(data?.vectors || {})) {
    const v = Array.isArray(rec) ? rec : rec?.v;          // 兼容 legacy 裸数组记录
    if (!Array.isArray(v) || v.length === 0) continue;
    ids.push(id);
    rows.push({ v, dim: Array.isArray(rec) ? v.length : (rec?.dim ?? v.length) });
    models.push((Array.isArray(rec) ? null : rec?.model) || data?.model || null);
    total += v.length;
  }
  const flat = new Float32Array(total);
  const offsets = new Int32Array(rows.length);
  const dims = new Int32Array(rows.length);
  const norms = new Float64Array(rows.length);
  let at = 0;
  for (let i = 0; i < rows.length; i++) {
    const { v, dim } = rows[i];
    offsets[i] = at;
    dims[i] = dim;
    let sq = 0;
    for (let k = 0; k < v.length; k++) { flat[at + k] = v[k]; sq += v[k] * v[k]; }
    norms[i] = Math.sqrt(sq);
    at += v.length;
  }
  return { ids, flat, offsets, dims, norms, models };
}

/** 取用户的向量矩阵（mtime+size 命中即复用），无向量时返回 null。 */
function getMatrix(userId) {
  const p = embeddingsPath(userId);
  let st;
  try { st = fs.statSync(p); } catch { _matrixCache.delete(userId); return null; }
  const hit = _matrixCache.get(userId);
  if (hit && hit.mtimeMs === st.mtimeMs && hit.size === st.size) {
    _matrixCache.delete(userId); _matrixCache.set(userId, hit);   // LRU 触碰
    return hit;
  }
  const data = readJson(p, null);
  if (!data?.vectors) { _matrixCache.delete(userId); return null; }
  const built = { mtimeMs: st.mtimeMs, size: st.size, ...buildMatrix(data) };
  // 与 store.mjs 同款 TOCTOU 守卫：parse 期间被改过就不缓存这一份
  try {
    const after = fs.statSync(p);
    if (after.mtimeMs !== st.mtimeMs || after.size !== st.size) return built;
  } catch { return built; }
  _matrixCache.set(userId, built);
  while (_matrixCache.size > MATRIX_CACHE_MAX) {
    _matrixCache.delete(_matrixCache.keys().next().value);        // 最久未用先出
  }
  return built;
}

/** 测试/运维用：丢弃向量矩阵缓存（不传 userId 则全清）。 */
export function invalidateEmbeddingMatrix(userId) {
  if (userId) _matrixCache.delete(userId);
  else _matrixCache.clear();
}

/**
 * Persist one episode's embedding vector + metadata.
 * Record: { v, provider, model, dim, created_at, source_hash }.
 * @returns {boolean}
 */
export function saveEpisodeEmbedding(userId, episodeId, vector, meta = {}) {
  if (!episodeId || !Array.isArray(vector) || vector.length === 0) return false;
  ensureUserDir(userId);
  const p = embeddingsPath(userId);
  const dim = meta.dim || vector.length;
  const data = readJson(p, { provider: meta.provider || null, model: meta.model || null, dim, vectors: {} });
  if (!data.vectors) data.vectors = {};
  data.vectors[episodeId] = {
    v: vector,
    provider: meta.provider || null,
    model: meta.model || null,
    dim,
    created_at: meta.created_at || nowIso(),
    source_hash: meta.source_hash || null,
  };
  if (meta.provider) data.provider = meta.provider;
  if (meta.model) data.model = meta.model;
  data.dim = dim;
  data.updated_at = nowIso();
  writeJson(p, data);
  _matrixCache.delete(userId);   // 同进程写后立刻可见，不等 mtime 兜底（见下方注释）
  return true;
}

/**
 * P0-C6（架构文档 H13）：批量持久化向量——一读多改一写。
 * 夜间回填对单用户最多 200 条逐条走 saveEpisodeEmbedding 时，embeddings.json
 * 被全量重写 200 次（写放大 O(budget×N)）；批量版把整个 budget 收敛为 1 次重写。
 * @param {string} userId
 * @param {Array<{episodeId: string, vector: number[], meta?: object}>} entries
 * @returns {number} 实际写入条数
 */
export function saveEpisodeEmbeddingsBatch(userId, entries) {
  const valid = (entries || []).filter((e) => e?.episodeId && Array.isArray(e.vector) && e.vector.length > 0);
  if (!valid.length) return 0;
  ensureUserDir(userId);
  const p = embeddingsPath(userId);
  const first = valid[0];
  const data = readJson(p, {
    provider: first.meta?.provider || null,
    model: first.meta?.model || null,
    dim: first.meta?.dim || first.vector.length,
    vectors: {},
  });
  if (!data.vectors) data.vectors = {};
  for (const { episodeId, vector, meta = {} } of valid) {
    const dim = meta.dim || vector.length;
    data.vectors[episodeId] = {
      v: vector,
      provider: meta.provider || null,
      model: meta.model || null,
      dim,
      created_at: meta.created_at || nowIso(),
      source_hash: meta.source_hash || null,
    };
    if (meta.provider) data.provider = meta.provider;
    if (meta.model) data.model = meta.model;
    data.dim = dim;
  }
  data.updated_at = nowIso();
  writeJson(p, data);
  _matrixCache.delete(userId);
  return valid.length;
}

/** Remove an episode's embedding (called on hard delete). */
export function removeEpisodeEmbedding(userId, episodeId) {
  const p = embeddingsPath(userId);
  const data = readJson(p, null);
  if (!data?.vectors || !(episodeId in data.vectors)) return false;
  delete data.vectors[episodeId];
  writeJson(p, data);
  _matrixCache.delete(userId);
  return true;
}

/**
 * 向量索引清单（闲时对账 E1/E2 用）：episodeId → 该向量的维度。
 * 不返回向量本体——对账只需要「有没有」和「维度对不对」，读全量 1024 浮点没必要。
 * 别的模型产出的向量不算「有」（同维也不能比），对账会把它们当缺失重嵌。
 * 兼容 legacy 裸数组记录。
 * @returns {Map<string, number>}
 */
export function listEmbeddedEpisodeIds(userId) {
  const out = new Map();
  const mx = getMatrix(userId);          // 走同一份矩阵缓存：对账不再单独 parse 一遍
  if (!mx) return out;
  for (let i = 0; i < mx.ids.length; i++) {
    if (isActiveEmbeddingModel(mx.models[i])) out.set(mx.ids[i], mx.dims[i]);
  }
  return out;
}

/**
 * 清除孤儿向量（E2）：episode 已删但向量还留在 embeddings.json 里的条目。
 * embeddings 旁路与 jsonl 无级联，只清一侧会缓慢膨胀。
 * @param {string} userId
 * @param {Set<string>} keepIds 仍然存在的 episode id 集合
 * @returns {number} 清除条数
 */
export function pruneOrphanEmbeddings(userId, keepIds) {
  const p = embeddingsPath(userId);
  const data = readJson(p, null);
  if (!data?.vectors) return 0;
  let removed = 0;
  for (const id of Object.keys(data.vectors)) {
    if (!keepIds.has(id)) { delete data.vectors[id]; removed++; }
  }
  if (removed) { data.updated_at = nowIso(); writeJson(p, data); _matrixCache.delete(userId); }
  return removed;
}

/**
 * Cosine-rank episodes by similarity to a query vector. Returns full episode
 * objects (joined from the JSONL) with an added `vector_score` (0–1), highest
 * first. Orphan vectors (episode deleted) are skipped at the join.
 *
 * @param {string} userId
 * @param {number[]} queryVector
 * @param {object} [opts] {topK=20, includeExcluded=false}
 * @returns {Array<object & {vector_score:number}>}
 */
export function searchEpisodesByVector(userId, queryVector, { topK = 20, includeExcluded = false } = {}) {
  if (!Array.isArray(queryVector) || queryVector.length === 0) return [];
  const mx = getMatrix(userId);
  if (!mx || !mx.ids.length) return [];

  const qDim = queryVector.length;
  let qsq = 0;
  for (let k = 0; k < qDim; k++) qsq += queryVector[k] * queryVector[k];
  const qNorm = Math.sqrt(qsq);
  if (qNorm === 0) return [];

  const { ids, flat, offsets, dims, norms, models } = mx;
  const scored = [];
  for (let i = 0; i < ids.length; i++) {
    // Dim + model guard — never mix embedding spaces. Only score vectors whose
    // dim matches the query AND that came from the active model (bge-m3 and
    // qwen3-embedding:0.6b are both 1024); the rest wait for a re-embed.
    if (dims[i] !== qDim || norms[i] === 0 || !isActiveEmbeddingModel(models[i])) continue;
    const off = offsets[i];
    let dot = 0;
    for (let k = 0; k < qDim; k++) dot += queryVector[k] * flat[off + k];
    scored.push({ id: ids[i], vector_score: dot / (qNorm * norms[i]) });
  }
  scored.sort((a, b) => b.vector_score - a.vector_score);

  const epMap = new Map(
    listEpisodes(userId, { limit: 100000, includeExcluded }).map(e => [e.id, e]),
  );
  const out = [];
  for (const { id, vector_score } of scored) {
    const ep = epMap.get(id);
    if (ep) out.push({ ...ep, vector_score });
    if (out.length >= topK) break;
  }
  return out;
}

/**
 * 给定 episode 与查询的余弦（ASSESSMENT P4a）。`recallEpisodes` 用它给**只被关键词路捞到**的候选补上
 * TSS 的语义项——此前它们一律算 0，而查询向量与它们的向量都在手上（注释自己都写了「那是不知道，不是不相似」）。
 * 没有向量、维度不对、不是当前模型产出的，不出现在结果里。
 *
 * @param {string} userId
 * @param {number[]} queryVector
 * @param {string[]} ids
 * @returns {Map<string, number>}
 */
export function scoreEpisodesByVector(userId, queryVector, ids) {
  const out = new Map();
  if (!Array.isArray(queryVector) || !queryVector.length || !ids?.length) return out;
  const mx = getMatrix(userId);
  if (!mx || !mx.ids.length) return out;
  let qsq = 0;
  for (let k = 0; k < queryVector.length; k++) qsq += queryVector[k] * queryVector[k];
  const qNorm = Math.sqrt(qsq);
  if (qNorm === 0) return out;
  // 行号索引挂在缓存的矩阵上，同一份矩阵只建一次
  if (!mx.rowOf) mx.rowOf = new Map(mx.ids.map((id, i) => [id, i]));
  const { flat, offsets, dims, norms, models } = mx;
  for (const id of ids) {
    const i = mx.rowOf.get(id);
    if (i === undefined) continue;
    if (dims[i] !== queryVector.length || norms[i] === 0 || !isActiveEmbeddingModel(models[i])) continue;
    const off = offsets[i];
    let dot = 0;
    for (let k = 0; k < queryVector.length; k++) dot += queryVector[k] * flat[off + k];
    out.set(id, dot / (qNorm * norms[i]));
  }
  return out;
}

/**
 * 导出一个用户的全部向量记录（v2 D-2 回填 / 对账脚本用）：[{ episodeId, vector, meta }]。
 * 这是 embeddings.json 唯一的「整表读出向量本体」出口——脚本不要自己去 parse 那个文件。
 */
export function exportEmbeddings(userId) {
  const data = readJson(embeddingsPath(userId), null);
  if (!data?.vectors) return [];
  const out = [];
  for (const [episodeId, rec] of Object.entries(data.vectors)) {
    const v = Array.isArray(rec) ? rec : rec?.v;
    if (!Array.isArray(v) || !v.length) continue;
    const meta = Array.isArray(rec)
      ? { provider: data.provider || null, model: data.model || null, dim: v.length, source_hash: null, created_at: null }
      : { provider: rec.provider ?? data.provider ?? null, model: rec.model ?? data.model ?? null, dim: rec.dim ?? v.length, source_hash: rec.source_hash ?? null, created_at: rec.created_at ?? null };
    out.push({ episodeId, vector: v, meta });
  }
  return out;
}

/** 有记忆目录的用户 id 清单（脚本枚举用；目录名即 userId）。 */
export function listMemoryUserIds() {
  if (!fs.existsSync(DATA_DIR)) return [];
  return fs.readdirSync(DATA_DIR, { withFileTypes: true }).filter((d) => d.isDirectory()).map((d) => d.name);
}

/** Episodes that have no stored embedding yet (for backfill). */
export function getEpisodesMissingEmbedding(userId, { limit = 1000 } = {}) {
  const have = new Set(listEmbeddedEpisodeIds(userId).keys());
  return listEpisodes(userId, { limit: 100000, includeExcluded: true })
    .filter(e => !have.has(e.id))
    .slice(0, limit);
}

// ══════════════════════════════════════════════════════════════════
//  Conflict Log
// ══════════════════════════════════════════════════════════════════

export function getConflicts(userId) {
  return readJson(conflictsPath(userId), []);
}

export function addConflict(userId, conflict) {
  ensureUserDir(userId);
  const conflicts = getConflicts(userId);
  conflicts.push({
    id: randomId(),
    field: conflict.field,
    old_value: conflict.old_value,
    new_value: conflict.new_value,
    old_evidence: conflict.old_evidence || null,
    new_evidence: conflict.new_evidence || null,
    detected_at: nowIso(),
    resolved: false,
    resolution: null,
    resolved_at: null,
  });
  writeJson(conflictsPath(userId), conflicts);
  return conflicts;
}

export function resolveConflict(userId, conflictId, resolution) {
  const conflicts = getConflicts(userId);
  const idx = conflicts.findIndex(c => c.id === conflictId);
  if (idx >= 0) {
    conflicts[idx].resolved = true;
    conflicts[idx].resolution = resolution;
    conflicts[idx].resolved_at = nowIso();
    writeJson(conflictsPath(userId), conflicts);
  }
  return conflicts;
}

/**
 * 把用户确认采用的值写入画像对应字段（dot-path，如 `core_identity.name`、
 * `semantic_memory.dimensions.health.summary`）。仅支持 core_identity /
 * semantic_memory 两个顶层分支；交由 updateProfile 做深合并 + 校验。
 * 变更里的整张名单（重要的人……）是模型照着它看得见的那几位写的：hidden（./hidden-people.mjs）认得出的那几位原样留着。
 */
export function applyConflictResolution(userId, field, value, { hidden = () => false } = {}) {
  if (!field || typeof field !== 'string') return null;
  const parts = field.split('.').filter(Boolean);
  if (parts.length < 2) return null;
  if (parts[0] !== 'core_identity' && parts[0] !== 'semantic_memory') return null;

  const patch = {};
  let cur = patch;
  for (let i = 0; i < parts.length - 1; i++) {
    cur[parts[i]] = {};
    cur = cur[parts[i]];
  }
  cur[parts[parts.length - 1]] = value;
  return updateProfile(userId, keepHiddenPeople(patch, getProfile(userId), hidden));
}

// ══════════════════════════════════════════════════════════════════
//  Consolidation Log
// ══════════════════════════════════════════════════════════════════

export function appendConsolidationLog(userId, entry) {
  ensureUserDir(userId);
  const logEntry = {
    timestamp: nowIso(),
    level: entry.level || 'session',
    episodes_processed: entry.episodesProcessed || 0,
    profile_updated: entry.profileUpdated || false,
    working_pruned: entry.workingPruned || false,
    conflicts_detected: entry.conflictsDetected || 0,
    summary: entry.summary || '',
  };
  fs.appendFileSync(
    consolidationLogPath(userId),
    JSON.stringify(logEntry) + '\n',
    'utf8',
  );
}

export function getConsolidationLogs(userId, { limit = 20 } = {}) {
  const logFile = consolidationLogPath(userId);
  if (!fs.existsSync(logFile)) return [];
  const lines = fs.readFileSync(logFile, 'utf8').split('\n').filter(l => l.trim());
  return lines
    .map(l => { try { return JSON.parse(l); } catch { return null; } })
    .filter(Boolean)
    .reverse()
    .slice(0, limit)
    // 行里写的是 `timestamp`，双端（诊断卡 / 画像页，web 两处 + App 三处）读的都是 `at || created_at`——
    // 「最近一次整理」因此永远显示「还没整理过」。出口补一个 `at`，已发出去的 App 不必 OTA。
    .map(e => (e.at ? e : { ...e, at: e.timestamp || e.created_at || null }));
}

// ══════════════════════════════════════════════════════════════════
//  Identity Versions (L4 dynamic identity model — append-only) [P3]
//
//  Each computed identity snapshot is appended as one JSONL line; the current
//  identity is the latest version. History is kept so the UI can show how the
//  model evolved and *why* (each version carries a `changes` list).
// ══════════════════════════════════════════════════════════════════

function identityDir(userId) { return path.join(userDir(userId), 'identity'); }
function identityVersionsPath(userId) { return path.join(identityDir(userId), 'versions.jsonl'); }

export function appendIdentityVersion(userId, version) {
  const dir = identityDir(userId);
  if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
  fs.appendFileSync(identityVersionsPath(userId), JSON.stringify(version) + '\n', 'utf8');
  return version;
}

export function getIdentityVersions(userId, { limit = 50 } = {}) {
  const p = identityVersionsPath(userId);
  if (!fs.existsSync(p)) return [];
  return fs.readFileSync(p, 'utf8').split('\n').filter(l => l.trim())
    .map(l => { try { return JSON.parse(l); } catch { return null; } })
    .filter(Boolean)
    .reverse()
    .slice(0, limit);
}

export function getLatestIdentity(userId) {
  return getIdentityVersions(userId, { limit: 1 })[0] || null;
}

// ══════════════════════════════════════════════════════════════════
//  Narrative Reports (L5 trajectory — latest per window) [P4]
//
//  One file per window (7 / 30 / 90 days), overwritten with the latest report.
// ══════════════════════════════════════════════════════════════════

function narrativeDir(userId) { return path.join(userDir(userId), 'narrative'); }
function narrativePath(userId, windowDays) { return path.join(narrativeDir(userId), `${windowDays}.json`); }

export function saveNarrative(userId, windowDays, report) {
  const dir = narrativeDir(userId);
  if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
  writeJson(narrativePath(userId, windowDays), report);
  return report;
}

export function getNarrative(userId, windowDays) {
  return readJson(narrativePath(userId, windowDays), null);
}

// ── Autobiography (全生命周期自传 — narrative/autobiography.json, 覆写) ──
function autobiographyPath(userId) { return path.join(narrativeDir(userId), 'autobiography.json'); }

export function saveAutobiography(userId, doc) {
  const dir = narrativeDir(userId);
  if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
  writeJson(autobiographyPath(userId), doc);
  return doc;
}

export function getAutobiography(userId) {
  return readJson(autobiographyPath(userId), null);
}

// ── Knowledge tree / 思维树 (mind-tree.json, 覆写；PHASE_2026-08 §3 v3) ──
function mindTreePath(userId) { return path.join(userDir(userId), 'mind-tree.json'); }

export function saveMindTree(userId, tree) {
  ensureUserDir(userId);
  writeJson(mindTreePath(userId), tree);
  return tree;
}

export function getMindTree(userId) {
  return readJson(mindTreePath(userId), null);
}

// ══════════════════════════════════════════════════════════════════
//  Dimension Assessment (生命之花八维 AI 评估 — latest 覆写)
//
//  One latest.json per user (narrative-style overwrite); cross-run change
//  narration lives inside the artifact's changes[].
// ══════════════════════════════════════════════════════════════════

function dimensionAssessmentDir(userId) { return path.join(userDir(userId), 'dimension-assessment'); }
function dimensionAssessmentPath(userId) { return path.join(dimensionAssessmentDir(userId), 'latest.json'); }

function dimensionAssessmentHistoryPath(userId) { return path.join(dimensionAssessmentDir(userId), 'versions.jsonl'); }

/**
 * 八维评估：`latest.json` 覆写（narrative 模式，页面读当前值），**并追加一行到 versions.jsonl**
 * 此前只覆写不留历史，于是落地页承诺的「八个维度的
 * 时间趋势」画不出来 —— 周 cron 每周刷新一次，历史从上线那周开始积累。
 * 只留够画趋势用的字段（generated_at / version / overall / 每维 score · status · level_key），
 * 不把解读文本与信号统计整份存一遍。
 */
export function saveDimensionAssessment(userId, assessment) {
  const dir = dimensionAssessmentDir(userId);
  if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
  writeJson(dimensionAssessmentPath(userId), assessment);
  try {
    const dimensions = {};
    for (const [k, v] of Object.entries(assessment?.dimensions || {})) {
      dimensions[k] = { score: v?.score ?? null, status: v?.status || 'insufficient', level_key: v?.level_key || null };
    }
    const snapshot = {
      generated_at: assessment?.generated_at || nowIso(),
      version: assessment?.version ?? null,
      trigger: assessment?.trigger || null,
      overall: assessment?.overall || null,
      dimensions,
    };
    fs.appendFileSync(dimensionAssessmentHistoryPath(userId), JSON.stringify(snapshot) + '\n', 'utf8');
  } catch (e) {
    console.warn('[memory-file] dimension history append failed:', e?.message || e);
  }
  return assessment;
}

export function getDimensionAssessment(userId) {
  return readJson(dimensionAssessmentPath(userId), null);
}

/** 八维评估历史快照（最新在前）。没有文件就是空数组 —— 老账号在 V3 之前只有 latest。 */
export function getDimensionAssessmentHistory(userId, { limit = 50 } = {}) {
  const p = dimensionAssessmentHistoryPath(userId);
  if (!fs.existsSync(p)) return [];
  return fs.readFileSync(p, 'utf8').split('\n').filter(l => l.trim())
    .map(l => { try { return JSON.parse(l); } catch { return null; } })
    .filter(Boolean)
    .reverse()
    .slice(0, limit);
}

// ══════════════════════════════════════════════════════════════════
//  Self-Insight Assessments (自我认知报告 — append-only versions + draft)
//
//  Final reports are appended to assessment/versions.jsonl (same shape of
//  history as identity versions). A pending clarify-draft lives in a single
//  overwritable draft.json (narrative-style) and is deleted on finalize.
// ══════════════════════════════════════════════════════════════════

function assessmentDir(userId) { return path.join(userDir(userId), 'assessment'); }
function assessmentVersionsPath(userId) { return path.join(assessmentDir(userId), 'versions.jsonl'); }
function assessmentDraftPath(userId) { return path.join(assessmentDir(userId), 'draft.json'); }

export function appendAssessmentVersion(userId, version) {
  const dir = assessmentDir(userId);
  if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
  fs.appendFileSync(assessmentVersionsPath(userId), JSON.stringify(version) + '\n', 'utf8');
  return version;
}

export function getAssessmentVersions(userId, { limit = 50 } = {}) {
  const p = assessmentVersionsPath(userId);
  if (!fs.existsSync(p)) return [];
  return fs.readFileSync(p, 'utf8').split('\n').filter(l => l.trim())
    .map(l => { try { return JSON.parse(l); } catch { return null; } })
    .filter(Boolean)
    .reverse()
    .slice(0, limit);
}

export function getLatestAssessment(userId) {
  return getAssessmentVersions(userId, { limit: 1 })[0] || null;
}

export function getAssessmentDraft(userId) {
  return readJson(assessmentDraftPath(userId), null);
}

export function saveAssessmentDraft(userId, draft) {
  const dir = assessmentDir(userId);
  if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
  writeJson(assessmentDraftPath(userId), draft);
  return draft;
}

export function clearAssessmentDraft(userId) {
  fs.rmSync(assessmentDraftPath(userId), { force: true });
}

// ══════════════════════════════════════════════════════════════════
//  Stats
// ══════════════════════════════════════════════════════════════════

export function getMemoryStats(userId, lang = 'en') {
  const profile = getProfile(userId);
  const working = getWorkingMemory(userId);
  const episodes = listEpisodes(userId, { limit: 10000 });

  const filledDimensions = Object.entries(profile.semantic_memory.dimensions)
    .filter(([, d]) => d.summary || d.skills?.length > 0)
    .map(([dim]) => dim);

  const byType = {};
  for (const ep of episodes) {
    byType[ep.type] = (byType[ep.type] || 0) + 1;
  }

  const unconsolidated = episodes.filter(ep => !ep.consolidated).length;
  const pcpSize = estimatePCPSize(profile, working);

  const bySource = {};
  for (const ep of episodes) {
    const src = ep.source || 'text';
    bySource[src] = (bySource[src] || 0) + 1;
  }

  // 生命之花：各维度碎片计数 + 近30天活跃（花瓣饱满度的活跃分量）。
  const byDimension = {};
  const recent30dByDimension = {};
  const cutoff30d = new Date(Date.now() - 30 * 24 * 60 * 60 * 1000).toISOString();
  for (const ep of episodes) {
    for (const dim of (Array.isArray(ep.dimensions) ? ep.dimensions : [])) {
      byDimension[dim] = (byDimension[dim] || 0) + 1;
      if ((ep.created_at || '') >= cutoff30d) {
        recent30dByDimension[dim] = (recent30dByDimension[dim] || 0) + 1;
      }
    }
  }

  return {
    pcp_version: profile.version || '1.0',
    pcp_size_kb: pcpSize,
    total_episodes: episodes.length,
    unconsolidated_episodes: unconsolidated,
    episodes_by_type: byType,
    episodes_by_source: bySource,
    episodes_by_dimension: byDimension,
    recent30d_by_dimension: recent30dByDimension,
    // 通用核心记忆模板完成度（画像完成度）；episodes 提供 filled_via 溯源
    // 槽位 label/hint 随账号语言本地化（zh 保留中文，其余英文），避免中文漏进英文画像卡
    core_slots: getSlotFillStatus(profile, working, episodes, lang),
    profile_filled: {
      has_name: !!profile.core_identity.name,
      has_profession: !!profile.core_identity.profession,
      has_big5: !!profile.core_identity.personality?.big5,
      has_cognition: !!profile.core_identity.cognition?.learning_style,
      traits_count: (profile.core_identity.traits || []).length,
      values_count: (profile.core_identity.values?.top_priorities || []).length,
      relationships_count: (profile.core_identity.key_relationships || []).length,
      expertise_domains: (profile.core_identity.expertise?.domains || []).length,
      filled_dimensions: filledDimensions,
      cross_patterns_count: (profile.semantic_memory.cross_dimension_patterns || []).length,
      milestones_count: (profile.semantic_memory.milestone_events || []).length,
      failure_learnings_count: (profile.semantic_memory.failure_learnings || []).length,
      relationship_map_count: (profile.semantic_memory.relationship_map || []).length,
    },
    working_memory: {
      active_goals_count: (working.active_goals || []).length,
      focus_domain: working.current_context?.focus_domain,
      pending_items_count: (working.pending_items || []).length,
      recent_decisions_count: (working.recent_decisions || []).length,
      emotional_state: working.current_context?.emotional_state,
    },
    conflicts: {
      total: (profile.conflict_log || []).length,
      unresolved: (profile.conflict_log || []).filter(c => !c.resolved).length,
    },
    last_consolidated: profile.last_consolidated,
  };
}

function estimatePCPSize(profile, working) {
  const profileStr = JSON.stringify(profile);
  const workingStr = JSON.stringify(working);
  return Math.round((profileStr.length + workingStr.length) / 1024 * 10) / 10;
}

// ══════════════════════════════════════════════════════════════════
//  Deep merge utility
// ══════════════════════════════════════════════════════════════════

function deepMerge(target, source) {
  for (const key of Object.keys(source)) {
    if (source[key] === null || source[key] === undefined) continue;
    if (
      typeof source[key] === 'object' &&
      !Array.isArray(source[key]) &&
      typeof target[key] === 'object' &&
      !Array.isArray(target[key]) &&
      target[key] !== null
    ) {
      deepMerge(target[key], source[key]);
    } else {
      target[key] = source[key];
    }
  }
}

export default {
  getProfile,
  updateProfile,
  replaceProfile,
  getLifePreferences,
  saveLifePreferences,
  getWorkingMemory,
  updateWorkingMemory,
  addEpisode,
  listEpisodes,
  searchEpisodes,
  getUnconsolidatedEpisodes,
  markEpisodesConsolidated,
  incrementEpisodeUsage,
  incrementEpisodeCitation,
  setEpisodeFlag,
  deleteEpisode,
  saveEpisodeEmbedding,
  removeEpisodeEmbedding,
  searchEpisodesByVector,
  getEpisodesMissingEmbedding,
  wipeUserMemory,
  getConflicts,
  addConflict,
  resolveConflict,
  applyConflictResolution,
  appendConsolidationLog,
  getConsolidationLogs,
  appendIdentityVersion,
  getIdentityVersions,
  getLatestIdentity,
  saveNarrative,
  getNarrative,
  saveAutobiography,
  getAutobiography,
  saveMindTree,
  getMindTree,
  saveDimensionAssessment,
  getDimensionAssessment,
  appendAssessmentVersion,
  getAssessmentVersions,
  getLatestAssessment,
  getAssessmentDraft,
  saveAssessmentDraft,
  clearAssessmentDraft,
  getMemoryStats,
};
