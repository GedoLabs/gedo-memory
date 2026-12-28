// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (c) 2026 GEDO PTE. LTD.
/**
 * PCP (Persistent Cognitive Profile) Type Definitions & Constants
 *
 * Three-layer PCP file model (on disk, 5–50 KB):
 *   L1 Core Identity     – stable personality, values, cognition, expertise
 *   L2 Working Memory    – active goals, context, recent decisions, habits
 *   L3 Episodic Archive  – compressed summaries, milestones, failure learnings
 *
 * Five-layer runtime memory stack:
 *   L0 In-Context Flash  – live conversation window (ephemeral)
 *   L1 Core Identity     – from PCP file
 *   L2 Working Memory    – from PCP file
 *   L3 Semantic Long-Term – from PCP file
 *   L4 Vector Index      – external DB (pgvector)
 */

// ── PCP file version (semver) ─────────────────────────────────────
export const PCP_VERSION = '2.0.0';

// ── Life-wheel dimensions ─────────────────────────────────────────
// 定义下沉到 lib/constants.mjs（v2 B5：lib/store 不再反向依赖本模块）；这里 re-export 保持既有 import 路径。
import { LIFE_DIMENSIONS } from '../lib/constants.mjs';
import { createHmac } from 'node:crypto';
import { deriveTokenSecret } from '../lib/crypto.mjs';
export { LIFE_DIMENSIONS };

// ── Personality enums ─────────────────────────────────────────────
export const LEARNING_STYLES = ['visual', 'verbal', 'kinesthetic'];
export const REASONING_MODES = ['systematic', 'intuitive', 'mixed'];
export const COMMUNICATION_TONES = ['direct', 'nurturing', 'analytical'];

// ── Episode types ─────────────────────────────────────────────────
export const EPISODE_TYPES = [
  'important_info',
  'personal_trait',
  'key_event',
  'date_reminder',
  'milestone',
  'failure_learning',
  'decision',
  'relationship_event',
];

// ── Episode sources ───────────────────────────────────────────────
// 'import' = 来源中心导入候选确认落库（此类 episode 同时带 source_id 回链）。
export const EPISODE_SOURCES = [
  'text', 'chat', 'auto_extract', 'voice',
  'image', 'reflection', 'system', 'consolidation', 'import',
  // 会话级复盘：读整段对话抽出来的，
  // 与单轮的 auto_extract 分开记 —— 回忆行与收件箱要能让用户一眼分清
  // 「这是刚才那句话抽的」还是「这是昨晚复盘那段对话抽的」。
  'review',
];

// ── Event-time precisions (life timeline) ─────────────────────────
// An episode's `event_time` captures *when the event happened* (as opposed
// to `created_at`, which is *when it was recorded*). Precision allows fuzzy
// life-history entries ("2015 夏天", "大学时期") on the timeline view.
// 八档（MEMORY_LIFE_REDESIGN_2026-11 §3.2，G12 已拍）：季节、学期都按半年处理。它们的 value 写那一段开始的那个月
//（「2015 年夏天」→ 2015-06，「大二上学期」→ 2013-09），排序与月同一套；说法本身留在 label 里。
export const EVENT_TIME_PRECISIONS = ['day', 'month', 'season', 'term', 'quarter', 'year', 'decade', 'era'];

// Infer a precision from an ISO-ish value string when one isn't supplied.
function inferEventTimePrecision(value) {
  if (typeof value !== 'string') return 'era';
  const v = value.trim();
  if (/^\d{4}-\d{2}-\d{2}/.test(v)) return 'day';
  if (/^\d{4}-Q[1-4]$/i.test(v)) return 'quarter';
  if (/^\d{4}-\d{2}$/.test(v)) return 'month';
  if (/^\d{4}s$/.test(v) || /^\d{3}0s$/.test(v)) return 'decade';
  if (/^\d{4}$/.test(v)) return 'year';
  return 'era';
}

// Normalize an event_time payload. Returns null when there's nothing usable
// (so legacy rows and empty input stay null → timeline falls back to created_at).
export function normalizeEventTime(input) {
  if (!input || typeof input !== 'object') return null;
  const value = typeof input.value === 'string' ? input.value.trim() : '';
  const label = typeof input.label === 'string' ? input.label.trim().slice(0, 200) : '';
  if (!value && !label) return null;
  const precision = EVENT_TIME_PRECISIONS.includes(input.precision)
    ? input.precision
    : (value ? inferEventTimePrecision(value) : 'era');
  const end = normalizeEventTimeEnd(input.end, value);
  return {
    value: value || null,
    precision,
    label: label || null,
    // Anything coarser than a full day is inherently approximate unless the
    // caller explicitly says otherwise.
    approximate: input.approximate === undefined ? precision !== 'day' : Boolean(input.approximate),
    // 终点（§3.2，「2010 到 2015 年在深圳」）：只在给了、且不早于起点时落键——历史行与没有终点的输出逐字节不变。
    ...(end ? { end } : {}),
    // 整理时从正文里推的（12-22，when-phrase.mjs），你没点过头：世界标「推测」。你自己改时间时拿掉（memory-file.service setEpisodeFlag）。
    ...(input.guessed === true && value ? { guessed: true } : {}),
  };
}

/** 终点：{ value, precision }；value 要是日期形状（YYYY / YYYY-MM / YYYY-MM-DD）且不早于起点，否则不要。 */
function normalizeEventTimeEnd(input, start) {
  if (!input || typeof input !== 'object') return null;
  const value = typeof input.value === 'string' ? input.value.trim() : '';
  if (!/^\d{4}(-\d{2}(-\d{2})?)?$/.test(value)) return null;
  if (start && /^\d{4}/.test(start) && value < start.slice(0, value.length)) return null;
  const precision = EVENT_TIME_PRECISIONS.includes(input.precision) ? input.precision : inferEventTimePrecision(value);
  return { value, precision };
}

// ── 碎片的性质、主语、地点（抽取 v2，MEMORY_LIFE_REDESIGN_2026-11 §3.2）──────────────
// 性质和 type 正交：只有事件和状态上时间轴；观点进画像；讲产品本身的话（product）与模拟产物（sim）隔开。
// 三样都只在给了合法值时落键：历史行、v2 关着时的写入逐字节不变；读的一侧缺省按 type 推（web natureOf）。
export const EPISODE_NATURES = ['event', 'state', 'plan', 'view', 'product', 'sim'];

/**
 * 主语是别人时你在不在场（世界开发方案 G9、世界总纲 §2.4.1）：present＝你在场或是当事的一方（算你的事，上你的时间轴）；
 * hearsay＝只是听说（挂在那个人的卡上）；unsure＝原话看不出来（拿不准，进待核对）。没有这一项的存量行，读的一侧当拿不准。
 */
export const SUBJECT_ROLES = ['present', 'hearsay', 'unsure'];

/** 主语：这件事的主角不是你时，是谁（名字 + 能对上的人物卡 + 你在不在场）。是你自己就不落键。 */
function normalizeSubject(input) {
  if (!input || typeof input !== 'object') return null;
  const name = typeof input.name === 'string' ? input.name.trim().slice(0, 60) : '';
  if (!name) return null;
  return {
    name, entity_id: input.entity_id ? String(input.entity_id) : null,
    ...(SUBJECT_ROLES.includes(input.role) ? { role: input.role } : {}),
  };
}

/** 地点：形状同 life_event.place（城与国家由调用方查表补；这里只钳形状）。by: 'you'＝你自己改的或点头的（12-22）；没有这一项＝整理的。 */
function normalizeEpisodePlace(input) {
  if (!input || typeof input !== 'object') return null;
  const name = typeof input.name === 'string' ? input.name.trim().slice(0, 120) : '';
  if (!name) return null;
  const city = typeof input.city === 'string' && input.city.trim() ? input.city.trim().slice(0, 120) : null;
  const countryRaw = typeof input.country === 'string' ? input.country.trim().toUpperCase() : '';
  return { name, city, country: /^[A-Z]{2}$/.test(countryRaw) ? countryRaw : null, entity_id: input.entity_id ? String(input.entity_id) : null, ...(input.by === 'you' ? { by: 'you' } : {}) };
}

/**
 * 确认的方式（MEMORY_LIFE_REDESIGN §1「来源分四等」、世界开发方案 G11「确认状态要真」）：在待确认里逐条收下＝single，
 * 一次收下好几条＝batch。权威档照旧都是 user_confirmed（那张枚举牵动 PG 约束与导出格式，不加值），四等由这一项分开。
 */
export const CONFIRM_VIA = ['single', 'batch'];

/** 落键用：{ nature?, subject?, place?, confirmed_via?, confirmed_at? }，非法的整项不要。 */
export function normalizeAnnotations(input) {
  if (!input || typeof input !== 'object') return {};
  const out = {};
  if (EPISODE_NATURES.includes(input.nature)) out.nature = input.nature;
  if (CONFIRM_VIA.includes(input.confirmed_via)) out.confirmed_via = input.confirmed_via;
  if (typeof input.confirmed_at === 'string' && Number.isFinite(Date.parse(input.confirmed_at))) out.confirmed_at = input.confirmed_at;
  const subject = normalizeSubject(input.subject);
  if (subject) out.subject = subject;
  const place = normalizeEpisodePlace(input.place);
  if (place) out.place = place;
  return out;
}

/** 候选的 payload → 碎片的标注（各条物化路径共用：直落、provisional、待确认收下）。 */
export function episodeAnnotations(payload) {
  if (!payload || typeof payload !== 'object') return {};
  return normalizeAnnotations({ nature: payload.nature, subject: payload.subject, place: payload.place });
}

// ── Life events  ────
// 「里程碑」不是一种 type，是碎片上的一层**判定标注**。type 表回答「这是什么
// 性质的信息」，life_event 回答「这是不是人生节点、哪一类、多大」——两者正交，
// 所以这里新开字段而不是往 EPISODE_TYPES 里塞值（塞值会牵动 GMP 枚举、PG
// CHECK、认知树 CAPABILITY_TYPES 与双端四处集合，且仍然解不开正交问题）。
export const LIFE_EVENT_KINDS = [
  'relocation',    // 迁徙：移民、搬家、签证/准证/永居/国籍
  'education',     // 学业：入学、毕业、学位
  'career',        // 职业：入职、离职、升职、转行、创业、退休
  'family',        // 家庭：结婚、离婚、生子、亲人离世
  'health',        // 健康：重大诊断、手术、慢病确诊
  'finance',       // 财务：买房、融资、清债、重大损失
  'journey',       // 旅程：长期驻外、旅行、出差
  'achievement',   // 成就：出版、获奖、发布、比赛
  'relationship',  // 关系：认识伴侣、重要的人离开
  'turning',       // 转向：重大决定、价值观转向
];

/**
 * 细种类（世界开发方案 G9，11-25 定：入库时判，模型顺带判、关键词兜底、判不出留空）。
 * 十个类目回答「哪一类」，细种类回答「具体是哪一件事」——入职和升职都是职业，回放里画法、分量都不一样。
 * 值 → 它可以挂在哪几个类目下（类目和细种类对不上的细种类不要，类目照留）。
 * 词表和 Gedo 世界的事件种类表用同一套键（世界那边四十多个，这里只收算得上人生节点的这些）；
 * 加一个值两边都要加 的测试钉着这里的每一个世界都认得。
 */
export const LIFE_EVENT_SUBKINDS = Object.freeze({
  move_local: ['relocation'],              // 搬家（同城）
  move_city: ['relocation'],               // 换城、移民
  school_start: ['education'],             // 入学
  graduation: ['education'],               // 毕业
  exam: ['education', 'achievement'],      // 考试或认证
  course_done: ['education', 'achievement'], // 学完一样东西
  job_start: ['career'],                   // 入职
  job_change: ['career'],                  // 换工作
  promotion: ['career', 'achievement'],    // 升职或涨薪
  job_end: ['career'],                     // 失业或离职
  startup: ['career', 'turning'],          // 创业
  stage_change: ['career', 'turning'],     // 阶段的变化（退休、全职在家、回去读书）
  marriage: ['family', 'relationship'],    // 结婚
  separation: ['family', 'relationship'],  // 分手或离婚
  childbirth: ['family'],                  // 生孩子（含怀孕）
  bereavement: ['family', 'relationship'], // 亲人去世
  household_change: ['family'],            // 家里的人变了
  partnership: ['relationship', 'family'], // 在一起、订婚
  meeting: ['relationship'],               // 相识
  farewell: ['relationship'],              // 告别或断了联系
  hospital_stay: ['health'],               // 住院或手术
  illness: ['health'],                     // 生病（一次）
  home_purchase: ['finance', 'relocation'], // 买房（含卖房）
  big_money: ['finance'],                  // 大笔的开销或收到一笔钱
  lending: ['finance'],                    // 借钱给人或向人借
  trip: ['journey'],                       // 旅行
  business_trip: ['journey', 'career'],    // 出差
  visit_family: ['journey', 'family'],     // 探亲、回老家
  goal_reached: ['achievement'],           // 目标达成
  decision: ['turning'],                   // 决定
});

export const LIFE_EVENT_LEVELS = ['major', 'minor'];
export const LIFE_EVENT_STATUSES = ['happened', 'upcoming'];
// 判定链优先级：user > record > extracted > rule（§4）。
export const LIFE_EVENT_PROVENANCES = ['user', 'record', 'extracted', 'rule'];
/**
 * 拿不准（世界开发方案 G9；总纲 §2.4「判不准的标『拿不准』」）：模型判这条人生节点时把握不住的是哪一样。
 *   is_event  算不算一件事（可能只是感觉、状态或打算，或者主角不是你）
 *   kind      是一件事，种类拿不准（换工作和搬家同时发生、出差还是旅行）
 * 只有模型抽的（provenance extracted）才带；你自己标过（user）就不再算拿不准——你的判断压过机器。
 */
export const LIFE_EVENT_UNSURE = ['is_event', 'kind'];

/**
 * 虚构内容的标签（平行人生）。带其一的碎片永远不是人生节点 —— §4 硬否决①。
 * 判据放在 createEpisode（唯一见得到 tags 与 lifeEvent 的地方），而不是各写入
 * 站点：平行人生认领曾有两个入口（sim-bridge / 已退役的「初见」引导），今天剩
 * sim-bridge，走的是 addEpisode 而非 captureMemory，规则写在上游谁都绕不过去。
 */
// parallel_world：Gedo 分身世界经回程口带回、你收下的洞察（方案 §17.2 第 4 面「虚构不回流」）——
// 它是你的东西了，但不成人生节点，也不再进世界的快照。
export const FICTIONAL_TAGS = ['sim', 'parallel_life', 'parallel_world'];

/**
 * 归一 life_event。**非法 kind → 整体 null**（不是「落个缺省类目」）：
 * 类目决定图标与聚类，猜错的类目比没有类目更糟；而 level/status/provenance
 * 的脏值有安全的缺省（minor / happened / extracted），钳到缺省即可。
 *
 * 两条硬规则在这里兜底，任何调用方都绕不过（§4 硬否决）：
 *   · status='upcoming' 一律不得是 major —— 预告是时态不是分量
 *   · provenance='rule' 一律不得是 major —— 规则兜底没有判断力
 * 硬否决的第一条（sim 标签）在写入侧做，因为这里看不到 tags。
 */
export function normalizeLifeEvent(input) {
  if (!input || typeof input !== 'object') return null;
  const kind = LIFE_EVENT_KINDS.includes(input.kind) ? input.kind : null;
  if (!kind) return null;

  let level = LIFE_EVENT_LEVELS.includes(input.level) ? input.level : 'minor';
  const status = LIFE_EVENT_STATUSES.includes(input.status) ? input.status : 'happened';
  const provenance = LIFE_EVENT_PROVENANCES.includes(input.provenance) ? input.provenance : 'extracted';
  if (status === 'upcoming') level = 'minor';
  if (provenance === 'rule') level = 'minor';

  const conf = Number(input.confidence);
  const confidence = Number.isFinite(conf) ? Math.max(0, Math.min(1, conf)) : 1.0;
  // 机器判 major 但置信不足 → 降节点（§2.4）。用户标注不吃这条。
  if (level === 'major' && provenance !== 'user' && confidence < 0.7) level = 'minor';

  const t = input.transition;
  const trFrom = t && typeof t.from === 'string' ? t.from.trim().slice(0, 60) : '';
  const trTo = t && typeof t.to === 'string' ? t.to.trim().slice(0, 60) : '';
  const transition = (trFrom || trTo) ? { from: trFrom || null, to: trTo || null } : null;

  const pl = input.place;
  const plName = pl && typeof pl.name === 'string' ? pl.name.trim().slice(0, 120) : '';
  const plCity = pl && typeof pl.city === 'string' ? pl.city.trim().slice(0, 120) : '';
  // ISO-3166 alpha-2，大写两字母；读不懂一律 null（前端据它出国旗，脏值会画出鬼东西）。
  const plCountryRaw = pl && typeof pl.country === 'string' ? pl.country.trim().toUpperCase() : '';
  const plCountry = /^[A-Z]{2}$/.test(plCountryRaw) ? plCountryRaw : null;
  const place = plName || plCity
    ? {
      name: plName || plCity,
      city: plCity || null,
      country: plCountry,
      entity_id: pl.entity_id ? String(pl.entity_id) : null,
    }
    : null;

  // 细种类：认得、而且和类目对得上才留；没有就不落这个键（存量行本来就没有，形状照旧）
  const subkind = typeof input.subkind === 'string' && LIFE_EVENT_SUBKINDS[input.subkind]?.includes(kind) ? input.subkind : null;

  // 拿不准（G9）：只有模型抽的才带，你标过的不算
  const unsure = provenance === 'extracted' && LIFE_EVENT_UNSURE.includes(input.unsure) ? input.unsure : null;

  return { kind, level, status, transition, place, confidence, provenance, ...(subkind ? { subkind } : {}), ...(unsure ? { unsure } : {}) };
}

// ── Intent types (for retrieval gate) ─────────────────────────────
export const INTENT_TYPES = [
  'goal_planning',
  'task_check',
  'reflection',
  'emotional',
  'casual',
  // 「什么信号都没匹配上」的兜底（A1′）。此前它与 casual 合用一个名字，而 casual
  // 的门控关掉全部情节召回 —— 于是「我现在在哪家公司」这类问句一条记忆都读不到。
  // 真闲聊（你好 / 哈哈 / 谢谢）仍然落 casual，那是**正命中**，不是兜底。
  'lookup',
];

// ── Emotional trend labels ────────────────────────────────────────
export const EMOTIONAL_TRENDS = [
  'very_positive', 'positive', 'neutral',
  'slightly_stressed', 'stressed', 'anxious',
];

// ── Goal phases ───────────────────────────────────────────────────
export const GOAL_PHASES = [
  'planning', 'in_progress', 'review', 'completed', 'paused', 'abandoned',
];

// ── Token budgets ─────────────────────────────────────────────────
export const TOKEN_BUDGET = {
  l0_flash: 2000,
  l1_core_identity: 800,
  l2_working_memory: 1200,
  l3_semantic: 2000,
  // 图鉴实体卡事实块（提及"妈妈/那辆车"时注入的结构化事实）
  l35_entities: 400,
  l4_episodic: 1500,
  total_context: 6000,
};

// ── TSS weights (α, β, γ, δ) ─────────────────────────────────────
export const TSS_WEIGHTS = {
  default:        { alpha: 0.4, beta: 0.25, gamma: 0.2, delta: 0.15 },
  goal_planning:  { alpha: 0.3, beta: 0.15, gamma: 0.4, delta: 0.15 },
  task_check:     { alpha: 0.3, beta: 0.4,  gamma: 0.15, delta: 0.15 },
  reflection:     { alpha: 0.35, beta: 0.1, gamma: 0.3, delta: 0.25 },
  emotional:      { alpha: 0.45, beta: 0.3, gamma: 0.15, delta: 0.1 },
  casual:         { alpha: 0.5, beta: 0.2,  gamma: 0.2, delta: 0.1 },
  // 兜底档与 default 同权：认不出意图时不该顺手给一套有倾向的权重。
  lookup:         { alpha: 0.4, beta: 0.25, gamma: 0.2, delta: 0.15 },
  // 事实型问句（「我第一辆车是什么牌子」）：答案多半是很久以前说的，新近度几乎不该算分——
  // β 0.25 的 30 天半衰期会把几个月前的原话系统性压下去（evals/memory-bench ASSESSMENT §2 B2 / P4b）。
  // 只有调用方显式传 intentType: 'factual' 才用（评测 harness 按臂传），缺省档不变。
  factual:        { alpha: 0.6, beta: 0.05, gamma: 0.2, delta: 0.15 },
};

// ── Consolidation schedule thresholds ─────────────────────────────
export const CONSOLIDATION_SCHEDULE = {
  session_end: { delay_ms: 0 },
  nightly:     { cron: '0 3 * * *', max_episodes: 100 },
  weekly:      { cron: '0 4 * * 1', propagate_to_l1: true },
  quarterly:   { cron: '0 5 1 1,4,7,10 *', re_summarize: true },
};

// ── Working memory TTL (days) ─────────────────────────────────────
export const WORKING_MEMORY_TTL_DAYS = 7;

// ── Low-confidence threshold ──────────────────────────────────────
// Memories at/below this confidence should be hedged ("⚠低置信") when
// surfaced, and the model is instructed not to treat them as hard fact.
// Aligns with the episode `confidence ?? 1.0` default.
export const LOW_CONFIDENCE_THRESHOLD = 0.5;

// ══════════════════════════════════════════════════════════════════
//  L1 Core Identity — Defaults & Factories
// ══════════════════════════════════════════════════════════════════

export function createDefaultCoreIdentity() {
  return {
    personality: {
      big5: null,             // { O, C, E, A, N } floats 0-1
      mbti_proxy: null,       // string e.g. "INTJ"
    },
    cognition: {
      learning_style: null,   // visual | verbal | kinesthetic
      reasoning_mode: null,   // systematic | intuitive | mixed
      decision_speed: null,   // float 0-1
    },
    values: {
      top_priorities: [],     // string[]
    },
    communication: {
      preferred_tone: null,   // direct | nurturing | analytical
      verbosity: null,        // float 0-1
    },
    expertise: {
      domains: [],            // [{ domain, level }]
      skill_graph: [],        // [{ from, to, strength }]
    },
    // Legacy compatibility fields
    name: null,
    profession: null,
    traits: [],
    key_relationships: [],
    preferences: {
      communication_style: null,
      motivation_type: null,
    },
  };
}

// ══════════════════════════════════════════════════════════════════
//  L2 Working Memory — Defaults & Factories
// ══════════════════════════════════════════════════════════════════

export function createDefaultWorkingMemory() {
  return {
    version: PCP_VERSION,
    active_goals: [],         // [{ id, title, phase, progress, created_at }]
    current_context: {
      focus_domain: null,
      emotional_state: 'neutral',
    },
    recent_decisions: [],     // [{ decision, rationale, ts }]
    habits: {
      productive_hours: [],   // int[] 24h format
    },
    conversation_continuity: {
      last_topic: null,
      unresolved: null,
    },
    pending_items: [],
    updated_at: new Date().toISOString(),
  };
}

// ══════════════════════════════════════════════════════════════════
//  L3 Episodic Archive — Defaults & Factories
// ══════════════════════════════════════════════════════════════════

export function createDefaultSemanticMemory() {
  const dimensions = {};
  for (const dim of LIFE_DIMENSIONS) {
    dimensions[dim] = {
      summary: '',
      skills: [],
      patterns: [],
      recent_insight: null,
    };
  }
  return {
    dimensions,
    cross_dimension_patterns: [],
    long_term_summaries: [],    // [{ period, summary, tags }]
    milestone_events: [],       // [{ event, impact, ts, tags }]
    failure_learnings: [],      // [{ context, lesson, applied }]
    relationship_map: [],       // [{ name, role, trust, last_interaction }]
    growth_trajectory: {
      skill_delta: [],          // [{ skill, delta, period }]
    },
  };
}

// ══════════════════════════════════════════════════════════════════
//  PCP Profile — Combined Factory
// ══════════════════════════════════════════════════════════════════

export function createDefaultProfile() {
  return {
    version: PCP_VERSION,
    core_identity: createDefaultCoreIdentity(),
    semantic_memory: createDefaultSemanticMemory(),
    last_consolidated: null,
    conflict_log: [],           // [{ field, old_value, new_value, evidence, resolved, resolution }]
    created_at: new Date().toISOString(),
    updated_at: new Date().toISOString(),
  };
}

// ══════════════════════════════════════════════════════════════════
//  Episode Factory
// ══════════════════════════════════════════════════════════════════

/** 证据来源（R1/R2，归集方案 §12）。缺省 extracted：历史行与未标注一律按「模型提取」看待。 */
export const PROVENANCE_KINDS = ['user_stated', 'extracted', 'inferred'];

/**
 * 记忆条目的**当下站位**。
 *
 *   active       正常在库
 *   provisional  已入库但未经确认（R1 第二路）：可被检索，注入时带「未经确认」标注
 *   stale        很久没被提起且从未确认过（沉睡复核，只标不删）
 *   superseded   被更新的说法取代：检索默认排除，详情页仍可查
 *
 * 与 bi-temporal 的关系（**别去「统一」它们**）：`superseded` 落库时同时写
 * `superseded_by` 与 `expired_at`，R2 的「失效不删除」语义不变；status 是那组
 * 事实的**去规范化投影**，存在的理由只有一个——检索热路径要用一个字段过滤，
 * 而不是每条候选都去算「expired_at 有值且 invalid_at…」的三段表达式。
 *
 * `expired`（信任面 V4 §9）：**到期自然失效**，与 `superseded` 分开。
 *   superseded 被一条更新的说法推翻——有取代者，`superseded_by` 指得出来；
 *   expired    到了当初标注的期限（`invalid_at`）——没有取代者，只是不再成立。
 * 合成一个状态会让「临时住址过期了」和「地址被改了」在界面上长成同一句话，
 * 而这两件事用户的下一步动作完全不同。
 * 它是**读取时投影**的（`listEpisodes`），不落盘：到期与否取决于「现在几点」，
 * 而存进去的那一刻就固定下来的值，过一天就是错的。
 */
export const EPISODE_STATUSES = ['active', 'provisional', 'stale', 'superseded', 'expired'];

/** 非法/缺失一律落 active（历史行没有这个字段，它们就是正常在库的）。 */
export function normalizeEpisodeStatus(v) {
  return EPISODE_STATUSES.includes(v) ? v : 'active';
}

// ── 分级存储（记忆模块优化方案 2026-10 §4.3）────────────────────────────────
// 层是**系统投影**，status / authority 仍是信任轴：normal 档 = status provisional + tier active。
//   core    常驻：身份级、经久、且用户亲笔 / 确认过或命中槽位——进常驻块与 wake_up
//   active  活跃：缺省；按意图进 L4 检索与注入
//   cold    冷藏：低分 / 低置信 / 模型漏给置信——只在明确查询（lookup / factual / 工具）时拿出来
// 历史行没有这个字段 → 读作 active（与 status 的口径一致）。
export const EPISODE_TIERS = ['core', 'active', 'cold'];
/** 非法 / 缺失 → undefined（调用方按 active 处理；**不落盘**一个猜出来的值）。 */
export function normalizeTier(v) {
  return EPISODE_TIERS.includes(v) ? v : undefined;
}
/** 读侧口径：缺字段读作 active。 */
export function tierOfEpisode(ep) {
  return EPISODE_TIERS.includes(ep?.tier) ? ep.tier : 'active';
}
/** 抽取器给的四档重要度；到碎片上此前就丢了，现在随行带着（显著度重算要用）。 */
export const EPISODE_IMPORTANCE = ['core', 'high', 'normal', 'low'];
/**
 * 衰减类（GMP v0.2 episodes.schema `decay_class` 的同一枚举；`gmp/pcp-mapping.mjs` 直接读 schema，
 * 这里只做写入钳制——test/memory-tiering.test.mjs 钉两边一致）。
 */
export const DECAY_CLASSES = ['permanent', 'decade', 'year', 'month', 'week'];
function clamp01(v) {
  const n = Number(v);
  return Number.isFinite(n) ? Math.max(0, Math.min(1, n)) : undefined;
}

/**
 * 证据（信任面 V1 §3.1）：这条记忆「凭什么」——用户当时的原话、或原文里的哪一段。
 *
 * 只存**摘录**不存全文：证据要能一眼核对，不是第二份内容库。上限 12 条、单条 300 字，
 * 与竞品同量级；超出按新鲜度截断（合并时保留最近的）。
 */
export const EVIDENCE_KINDS = ['turn', 'chunk', 'source', 'capture'];
const EVIDENCE_MAX = 12;
const EVIDENCE_EXCERPT_MAX = 300;

export function normalizeEvidence(input) {
  if (!Array.isArray(input)) return [];
  const out = [];
  const seen = new Set();
  for (const raw of input) {
    if (!raw || typeof raw !== 'object') continue;
    const kind = EVIDENCE_KINDS.includes(raw.kind) ? raw.kind : 'capture';
    const excerpt = String(raw.excerpt ?? '').slice(0, EVIDENCE_EXCERPT_MAX);
    if (!excerpt) continue;                       // 没摘录的「证据」不是证据
    const hash = raw.hash ? String(raw.hash).slice(0, 64) : null;
    const key = hash || `${kind}:${excerpt}`;
    if (seen.has(key)) continue;                  // 同一段原话被两条路带进来只留一份
    seen.add(key);
    out.push({
      kind,
      excerpt,
      hash,
      conversation_id: raw.conversation_id ? String(raw.conversation_id) : null,
      turn_id: raw.turn_id ? String(raw.turn_id) : null,
      source_id: raw.source_id ? String(raw.source_id) : null,
      chunk_i: Number.isInteger(raw.chunk_i) ? raw.chunk_i : null,
      captured_at: raw.captured_at || new Date().toISOString(),
    });
  }
  return out.slice(-EVIDENCE_MAX);
}

function fingerprintInput(type, contentRaw) {
  const norm = String(contentRaw ?? '')
    .normalize('NFKC')
    .replace(/[\s\p{P}\p{S}]+/gu, '')
    .toLowerCase();
  return `${type}|${norm}`;
}

let _fpRoot = null;
let _fpKey = null;
function fingerprintKey() {
  const root = process.env.JWT_SECRET || 'gedo-dev-insecure-jwt-secret';
  if (root !== _fpRoot) { _fpRoot = root; _fpKey = deriveTokenSecret(root, 'episode-fingerprint/v1'); }
  return _fpKey;
}

/**
 * 内容指纹：遗忘黑名单、原文层的「藏起来的来源」与幂等都按它比对。8 位十六进制。
 *
 * 带服务端密钥的 HMAC（DATA_SOVEREIGNTY_ENCRYPTION_2026-10 sealed-fields KNOWN_LEAKS 第 4 条）：10-26 以前是对规整后正文
 * 算的 FNV-1a——它明文存在情节行、changes.jsonl、forgotten.json 里，短的记忆（一句话）拿候选句子一比就能确认
 * 「这个人记过这句」，正文封了也白封。密钥从 JWT_SECRET 派生，不在库里、不在备份里；换 JWT_SECRET 会让老指纹对不上
 * （遗忘名单命中老指纹时就地换新，见 forgotten.mjs）。
 */
export function episodeFingerprint(type, contentRaw) {
  return createHmac('sha256', fingerprintKey()).update(fingerprintInput(type, contentRaw)).digest('hex').slice(0, 8);
}

/** 10-26 以前的 FNV-1a 指纹：只用来认出存量（遗忘名单），不再写。 */
export function legacyEpisodeFingerprint(type, contentRaw) {
  const str = fingerprintInput(type, contentRaw);
  let h = 0x811c9dc5;
  for (let i = 0; i < str.length; i++) {
    h ^= str.charCodeAt(i);
    h = Math.imul(h, 0x01000193) >>> 0;
  }
  return h.toString(16).padStart(8, '0');
}

/**
 * 归一化 provenance。接受字符串（只给种类）或 { kind, source } 形状。
 * 非法 kind 落 'extracted' —— 与 source 白名单钳制同一条纪律：脏值不该让
 * 「这条是用户亲口说的还是模型猜的」这个判断静默出错。
 */
export function normalizeProvenance(input) {
  if (!input) return { kind: 'extracted', source: null };
  const raw = typeof input === 'string' ? { kind: input } : input;
  const kind = PROVENANCE_KINDS.includes(raw.kind) ? raw.kind : 'extracted';
  const source = raw.source ? String(raw.source).slice(0, 256) : null;
  return { kind, source };
}

/**
 * 标签的形状钳制：任何输入 → string[]。
 *
 * 脏值的来路是**模型**：`capture_memory` 的 schema 写的是 array，但工具入参不被
 * 强制校验，模型偶尔会交一整串 `"partnership, River Labs, Q3"`。此前原样落库，
 * 之后每个对它调 `.some` / `.map` 的读者各崩各的 —— web 记忆流整页白屏、
 * searchMemory 与 episode 关键词检索抛 TypeError（09-20 本机排查出的那一行）。
 *
 * 字符串按分隔符拆开而不是丢掉：那串标签是模型认真给的，只是形状错了。
 * 数组里的非字符串（null / 对象）丢弃 —— 下游会对每一项调 toLowerCase。
 *
 * 单条长度封顶 MAX_TAG_CHARS：标签的来路全是外部的（模型、别家导出文件、
 * 别家记忆包），而它们最终要落库、进检索、随导出走。GMP 那条线一直是 64
 * （pcp-mapping 的 `textList(ep.tags, 64, 32)`），这里取同一个数，免得
 * 「同一条标签经不同通道进来得到不同结果」。条数上限留给调用方：导入侧是 8、
 * GMP 是 32，各有各的道理，不在这里替它们决定。
 */
export const MAX_TAG_CHARS = 64;

export function normalizeTags(input) {
  const raw = typeof input === 'string' ? input.split(/[,，、;；\n]/) : input;
  if (!Array.isArray(raw)) return [];
  return raw
    .filter((t) => typeof t === 'string' || typeof t === 'number')
    // trim 再 slice，与 pcp-mapping 的 text() 同一个写法。
    .map((t) => String(t).trim().slice(0, MAX_TAG_CHARS))
    .filter(Boolean);
}

/**
 * 机器标签：写进 `tags` 给后端自己读的记号，不是给人看的词。
 *
 * 客户端的 `tagList`（@gedo/shared-utils/tags）按**同一张表**把它们滤掉不渲染；
 * 反过来，用户在界面上编辑标签存回来的数组里也就没有它们 —— PATCH 时由
 * `keepMachineTags` 从原行补回，否则改一个错字就把槽位来源抹掉了。
 * 两边的表由 test/machine-tags.test.mjs 对账，后端新写一种前缀没登记也会在那里红。
 */
export const MACHINE_TAG_PREFIXES = ['slot:', 'source:', 'from:', 'record:'];

export function isMachineTag(tag) {
  return typeof tag === 'string' && MACHINE_TAG_PREFIXES.some((p) => tag.startsWith(p));
}

/** 用户提交的标签（机器标签一律不认）+ 原行上的机器标签。 */
export function keepMachineTags(nextTags, prevTags) {
  const user = normalizeTags(nextTags).filter((t) => !isMachineTag(t));
  const machine = normalizeTags(prevTags).filter(isMachineTag);
  return [...user, ...machine.filter((t) => !user.includes(t))];
}

/** ISO 时间戳或 null（bi-temporal 四字段的入口钳制，读不懂的值落 null 而不是原样带走）。 */
function normalizeInstant(v) {
  if (!v) return null;
  const t = Date.parse(v);
  return Number.isFinite(t) ? new Date(t).toISOString() : null;
}

export function createEpisode({
  id, userId, type, contentRaw, tags, source, sourceId,
  contentStruct, reminderDate, confidence, impactScore, aiExcluded,
  entityIds, dimensions, eventTime, lifeEvent,
  validAt, invalidAt, expiredAt, provenance,
  status, authority, evidence, supersedes, supersededBy,
  legacyItemId,
  // 分级存储（§4.3）：全部可选；不传就不落键，历史行与旧调用点的输出逐字节不变。
  tier, salience, importance, decayClass, confidenceExplicit, citedCount, lastCitedAt,
  // 近况层（state）到这一刻起读作冷藏（10-22 拍板：到期转冷藏，不再排除）。只有 state 层写入时给。
  coldAt,
  // 只给搬进来的数据用——存量回填（scripts/backfill-legacy-memory-items.mjs）与 .gmp 导入：
  // 保留它当初记下的时刻。新写入一律不传，落「现在」。
  createdAt,
  // 抽取 v2 的标注（性质 / 主语 / 地点）：给了合法值才落键
  annotations,
}) {
  if (!EPISODE_TYPES.includes(type)) {
    throw new Error(`Invalid episode type: ${type}. Must be one of: ${EPISODE_TYPES.join(', ')}`);
  }
  // 形状钳制：库里真有一行 tags 是逗号分隔的字符串（旧写入路径没校验），
  // 而下面的虚构标签否决会对它调 .some —— 不钳就是一次写入即崩。
  // 与 source 白名单同一条纪律：脏值不该让判断静默出错，也不该让进程挂掉。
  // 拆开而不是落 []：落 [] 的话一串 "sim, parallel_life" 会漏过下面的虚构否决。
  const cleanTags = normalizeTags(tags);
  return {
    id,
    user_id: userId,
    type,
    content_raw: contentRaw,
    content_struct: contentStruct || {},
    tags: cleanTags,
    // 白名单钳制：脏值（如历史前端误传的 'chat_extract'）一律落 'text'，
    // 保证「与智伴的对话/手动记录」等按 source 的过滤口径稳定。
    source: EPISODE_SOURCES.includes(source) ? source : 'text',
    // 来源中心回链：由哪个导入 Source 产出（null = 对话/手动）。
    source_id: sourceId ? String(sourceId) : null,
    // 旧层 memoryItems 的互链（v2 B5 captureMemory 单入口写入；删 episode 时级联删 item）。
    // 只在双写时带这个键，历史行与单层写入不加字段。
    ...(legacyItemId ? { legacy_item_id: String(legacyItemId) } : {}),
    reminder_date: reminderDate || null,
    confidence: confidence ?? 1.0,
    impact_score: impactScore ?? 0.5,
    usage_count: 0,
    consolidated: false,
    // Privacy: when true the episode is never injected into AI context
    // (retrieval filters it out) but remains visible in the user's own
    // memory browser. Missing on legacy rows → treated as false.
    ai_excluded: aiExcluded ?? false,
    // Entity cards (图鉴) this fragment references, and the life-flower
    // dimensions it touches. Missing on legacy rows → treated as [].
    entity_ids: Array.isArray(entityIds) ? entityIds.map(String) : [],
    dimensions: Array.isArray(dimensions)
      ? dimensions.filter((d) => LIFE_DIMENSIONS.includes(d))
      : [],
    // When the event actually happened (fuzzy-capable). null on legacy rows
    // → timeline view falls back to created_at labelled as "记录时间".
    event_time: normalizeEventTime(eventTime),
    // 人生节点标注（§3.1）。null = 不是人生节点，也是历史行读到 undefined 的口径。
    // 硬否决①：虚构世界线（平行人生）的碎片一律不进判定。
    life_event: cleanTags.some((t) => FICTIONAL_TAGS.includes(t))
      ? null
      : normalizeLifeEvent(lifeEvent),
    // ── bi-temporal（R2，归集方案 §12）──────────────────────────────────
    // 两条时间轴，别混：
    //   valid_at / invalid_at  = 这件事**在现实中**何时开始成立、何时不再成立
    //   created_at / expired_at = 系统**何时知道**、何时把它作废
    // 「失效不删除」是这套的意义所在：冲突裁决时败者标 invalid_at + expired_at，
    // 历史仍可查（「曾在 Acme 工作到 2024」），而不是从盘上消失。
    // 三个新字段都可空；历史行读到 undefined 一律按「没标过」处理。
    valid_at: normalizeInstant(validAt),
    invalid_at: normalizeInstant(invalidAt),
    expired_at: normalizeInstant(expiredAt),
    // 这条是用户亲口说的、模型从原文提取的，还是推断出来的（R1 分级确认的判据之一）。
    provenance: normalizeProvenance(provenance),
    // ── 信任面────────────────────────
    // authority 由 memory/trust.mjs 按**写入路径**派生，调用方不自报——让写入方
    // 自填等于把「这条可信吗」交给最没资格回答的人。
    status: normalizeEpisodeStatus(status),
    authority: normalizeAuthorityValue(authority),
    // 「凭什么」：用户当时的原话 / 原文里的那一段。空数组是合法的（手动记一笔
    // 就没有别的证据，正文本身即证据），详情页对空数组有专门的说明文案。
    evidence: normalizeEvidence(evidence),
    // 取代关系：本条取代了谁 / 本条被谁取代。落 superseded 时与 expired_at 同写。
    supersedes: Array.isArray(supersedes) ? supersedes.map(String).slice(0, 16) : [],
    superseded_by: supersededBy ? String(supersededBy) : null,
    // ── 分级存储（§4.3）：只在给了合法值时落键 ─────────────────────────────
    ...(normalizeTier(tier) ? { tier: normalizeTier(tier) } : {}),
    ...(clamp01(salience) !== undefined ? { salience: clamp01(salience) } : {}),
    ...(EPISODE_IMPORTANCE.includes(importance) ? { importance } : {}),
    ...(DECAY_CLASSES.includes(decayClass) ? { decay_class: decayClass } : {}),
    ...(typeof confidenceExplicit === 'boolean' ? { confidence_explicit: confidenceExplicit } : {}),
    ...(Number.isInteger(citedCount) && citedCount >= 0 ? { cited_count: citedCount } : {}),
    ...(lastCitedAt && normalizeInstant(lastCitedAt) ? { last_cited_at: normalizeInstant(lastCitedAt) } : {}),
    ...(normalizeInstant(coldAt) ? { cold_at: normalizeInstant(coldAt) } : {}),
    ...normalizeAnnotations(annotations),
    fingerprint: episodeFingerprint(type, contentRaw),
    created_at: createdAt && !Number.isNaN(Date.parse(createdAt)) ? new Date(createdAt).toISOString() : new Date().toISOString(),
    updated_at: new Date().toISOString(),
    // 最近一次被召回进上下文的时间（usage_count 只数次数，答不出「多久没提起」）。
    last_accessed_at: null,
  };
}

/** 就地钳制 authority——放在 types 里是为了 createEpisode 不必反向依赖 trust.mjs。 */
function normalizeAuthorityValue(v) {
  return AUTHORITY_VALUES.includes(v) ? v : 'auto_saved';
}

/** 与 memory/trust.mjs 的 AUTHORITIES 同源；那里是权威定义，这里只做钳制。 */
export const AUTHORITY_VALUES = ['user_authored', 'user_confirmed', 'auto_saved', 'ai_adopted', 'provisional', 'external', 'ai_stated'];

// ══════════════════════════════════════════════════════════════════
//  Validation Helpers
// ══════════════════════════════════════════════════════════════════

export function validateCoreIdentity(obj) {
  if (!obj || typeof obj !== 'object') return { valid: false, error: 'core_identity must be an object' };

  if (obj.personality?.big5) {
    const keys = ['O', 'C', 'E', 'A', 'N'];
    for (const k of keys) {
      if (obj.personality.big5[k] !== undefined && (typeof obj.personality.big5[k] !== 'number' || obj.personality.big5[k] < 0 || obj.personality.big5[k] > 1)) {
        return { valid: false, error: `Big5 ${k} must be a float between 0 and 1` };
      }
    }
  }

  if (obj.cognition?.learning_style && !LEARNING_STYLES.includes(obj.cognition.learning_style)) {
    return { valid: false, error: `Invalid learning_style: ${obj.cognition.learning_style}` };
  }

  if (obj.cognition?.reasoning_mode && !REASONING_MODES.includes(obj.cognition.reasoning_mode)) {
    return { valid: false, error: `Invalid reasoning_mode: ${obj.cognition.reasoning_mode}` };
  }

  if (obj.communication?.preferred_tone && !COMMUNICATION_TONES.includes(obj.communication.preferred_tone)) {
    return { valid: false, error: `Invalid preferred_tone: ${obj.communication.preferred_tone}` };
  }

  if (obj.traits && !Array.isArray(obj.traits)) return { valid: false, error: 'traits must be an array' };
  if (obj.key_relationships && !Array.isArray(obj.key_relationships)) return { valid: false, error: 'key_relationships must be an array' };

  return { valid: true };
}

export function validateSemanticMemory(obj) {
  if (!obj || typeof obj !== 'object') return { valid: false, error: 'semantic_memory must be an object' };
  if (obj.dimensions && typeof obj.dimensions !== 'object') return { valid: false, error: 'dimensions must be an object' };
  if (obj.dimensions) {
    for (const dim of Object.keys(obj.dimensions)) {
      if (!LIFE_DIMENSIONS.includes(dim)) return { valid: false, error: `Unknown dimension: ${dim}` };
    }
  }
  if (obj.cross_dimension_patterns && !Array.isArray(obj.cross_dimension_patterns)) {
    return { valid: false, error: 'cross_dimension_patterns must be an array' };
  }
  if (obj.milestone_events && !Array.isArray(obj.milestone_events)) {
    return { valid: false, error: 'milestone_events must be an array' };
  }
  if (obj.failure_learnings && !Array.isArray(obj.failure_learnings)) {
    return { valid: false, error: 'failure_learnings must be an array' };
  }
  if (obj.relationship_map && !Array.isArray(obj.relationship_map)) {
    return { valid: false, error: 'relationship_map must be an array' };
  }
  return { valid: true };
}

/**
 * 模型交回的画像补丁先洗一遍：只把**过不了 validateProfile 的那几个值**去掉，其余照收。
 *
 * 巩固让模型交回整份画像，它偶尔给一个词表外的枚举（`learning_style: "mixed"`——提示词里 mixed
 * 只出现在 reasoning_mode 那一格）、一个不认识的维度、或把列表写成字符串。validateProfile 一挑出
 * 错就整份抛掉：一个字段写错，这一夜从几十条碎片里看出的东西全丢（2026-10-19 生产）。
 * 去掉的字段在写入时等于「这一格这次不改」（deepMerge / 逐项覆写都只碰给了的键）。
 *
 * 就地改并返回同一个对象；返回 `dropped` 记下扔了什么，调用方打日志用。
 */
export function sanitizeProfilePatch(patch) {
  const dropped = [];
  const drop = (obj, key, path) => { if (obj && key in obj) { delete obj[key]; dropped.push(path); } };
  const ci = patch?.core_identity;
  if (ci && typeof ci === 'object') {
    const big5 = ci.personality?.big5;
    if (big5 && typeof big5 === 'object') {
      for (const k of ['O', 'C', 'E', 'A', 'N']) {
        if (big5[k] === undefined) continue;
        const v = typeof big5[k] === 'number' ? big5[k] : Number.NaN;
        if (Number.isFinite(v)) big5[k] = Math.min(1, Math.max(0, v));
        else drop(big5, k, `core_identity.personality.big5.${k}`);
      }
    }
    if (ci.cognition && typeof ci.cognition === 'object') {
      if (ci.cognition.learning_style && !LEARNING_STYLES.includes(ci.cognition.learning_style)) drop(ci.cognition, 'learning_style', 'core_identity.cognition.learning_style');
      if (ci.cognition.reasoning_mode && !REASONING_MODES.includes(ci.cognition.reasoning_mode)) drop(ci.cognition, 'reasoning_mode', 'core_identity.cognition.reasoning_mode');
    }
    if (ci.communication?.preferred_tone && !COMMUNICATION_TONES.includes(ci.communication.preferred_tone)) {
      drop(ci.communication, 'preferred_tone', 'core_identity.communication.preferred_tone');
    }
    for (const k of ['traits', 'key_relationships']) if (ci[k] && !Array.isArray(ci[k])) drop(ci, k, `core_identity.${k}`);
  }
  const sm = patch?.semantic_memory;
  if (sm && typeof sm === 'object') {
    if (sm.dimensions && typeof sm.dimensions !== 'object') drop(sm, 'dimensions', 'semantic_memory.dimensions');
    if (sm.dimensions) {
      for (const dim of Object.keys(sm.dimensions)) {
        if (!LIFE_DIMENSIONS.includes(dim)) drop(sm.dimensions, dim, `semantic_memory.dimensions.${dim}`);
      }
    }
    for (const k of ['cross_dimension_patterns', 'milestone_events', 'failure_learnings', 'relationship_map']) {
      if (sm[k] && !Array.isArray(sm[k])) drop(sm, k, `semantic_memory.${k}`);
    }
  }
  return { patch, dropped };
}

export function validateProfile(profile) {
  if (!profile || typeof profile !== 'object') return { valid: false, error: 'profile must be an object' };
  const ciResult = validateCoreIdentity(profile.core_identity);
  if (!ciResult.valid) return ciResult;
  const smResult = validateSemanticMemory(profile.semantic_memory);
  if (!smResult.valid) return smResult;
  return { valid: true };
}

export function validateWorkingMemory(wm) {
  if (!wm || typeof wm !== 'object') return { valid: false, error: 'working memory must be an object' };
  if (wm.active_goals && !Array.isArray(wm.active_goals)) {
    return { valid: false, error: 'active_goals must be an array' };
  }
  if (wm.recent_decisions && !Array.isArray(wm.recent_decisions)) {
    return { valid: false, error: 'recent_decisions must be an array' };
  }
  if (wm.pending_items && !Array.isArray(wm.pending_items)) {
    return { valid: false, error: 'pending_items must be an array' };
  }
  if (wm.current_context?.emotional_state && !EMOTIONAL_TRENDS.includes(wm.current_context.emotional_state)) {
    return { valid: false, error: `Invalid emotional_state: ${wm.current_context.emotional_state}` };
  }
  return { valid: true };
}

// ══════════════════════════════════════════════════════════════════
//  Migration helper — upgrade v1.0 profile to v2.0
// ══════════════════════════════════════════════════════════════════

export function migrateProfileV1ToV2(v1Profile) {
  const v2 = createDefaultProfile();

  // Migrate L1 core identity
  const ci = v1Profile.core_identity || {};
  v2.core_identity.name = ci.name || null;
  v2.core_identity.profession = ci.profession || null;
  v2.core_identity.traits = ci.traits || [];
  v2.core_identity.key_relationships = ci.key_relationships || [];
  v2.core_identity.preferences = ci.preferences || { communication_style: null, motivation_type: null };

  if (ci.preferences?.communication_style) {
    const toneMap = { '直接': 'direct', '温和': 'nurturing', '分析': 'analytical' };
    v2.core_identity.communication.preferred_tone =
      toneMap[ci.preferences.communication_style] || ci.preferences.communication_style;
  }

  // Migrate semantic memory (L2 → L3 in PCP)
  const sm = v1Profile.semantic_memory || {};
  if (sm.dimensions) {
    v2.semantic_memory.dimensions = sm.dimensions;
  }
  if (sm.cross_dimension_patterns) {
    v2.semantic_memory.cross_dimension_patterns = sm.cross_dimension_patterns;
  }

  v2.last_consolidated = v1Profile.last_consolidated;
  v2.created_at = v1Profile.created_at || new Date().toISOString();
  v2.updated_at = new Date().toISOString();

  return v2;
}

export function migrateWorkingMemoryV1ToV2(v1Wm) {
  const v2 = createDefaultWorkingMemory();

  if (v1Wm.active_focus) {
    v2.active_goals.push({
      id: `goal_migrated_${Date.now()}`,
      title: v1Wm.active_focus,
      phase: 'in_progress',
      progress: 0,
      created_at: v1Wm.updated_at || new Date().toISOString(),
    });
    v2.current_context.focus_domain = v1Wm.active_focus;
  }

  if (v1Wm.emotional_trend) {
    v2.current_context.emotional_state = v1Wm.emotional_trend;
  }

  v2.recent_decisions = (v1Wm.recent_decisions || []).map(d => ({
    decision: d.decision,
    rationale: '',
    ts: d.date || new Date().toISOString(),
  }));

  v2.pending_items = v1Wm.pending_items || [];
  v2.conversation_continuity = v1Wm.conversation_continuity || { last_topic: null, unresolved: null };

  return v2;
}

export default {
  PCP_VERSION,
  LIFE_DIMENSIONS,
  EPISODE_TYPES,
  EPISODE_SOURCES,
  EVENT_TIME_PRECISIONS,
  normalizeEventTime,
  EPISODE_NATURES,
  INTENT_TYPES,
  EMOTIONAL_TRENDS,
  GOAL_PHASES,
  TOKEN_BUDGET,
  TSS_WEIGHTS,
  CONSOLIDATION_SCHEDULE,
  LOW_CONFIDENCE_THRESHOLD,
  createDefaultCoreIdentity,
  createDefaultWorkingMemory,
  createDefaultSemanticMemory,
  createDefaultProfile,
  createEpisode,
  validateCoreIdentity,
  validateSemanticMemory,
  validateProfile,
  sanitizeProfilePatch,
  validateWorkingMemory,
  migrateProfileV1ToV2,
  migrateWorkingMemoryV1ToV2,
};
