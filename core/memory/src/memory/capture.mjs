// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (c) 2026 GEDO PTE. LTD.
/**
 * captureMemory —— 记忆双写的**唯一入口**（架构升级方案 v2 B5 / 9.1 D4「core 解环三刀」之一）。
 *
 * 一条用户记忆今天要落两处：旧层 `store.memoryItems`（searchMemory 关键词兜底、若干列表、
 * 撤销路径仍在读）与四层记忆的 episodes（检索、引擎、导出的真身）。此前 5 个调用点各自
 * 手写「createMemoryItem + addEpisode + embed」，各自 try/catch，没有一处把两边的 id 连起来
 * ——删一边留一边、一边写失败另一边照常，正是 9.1 H7 记录的事故模式。
 *
 * 这里收口成一个函数：
 *   1. 预生成 episode id → createMemoryItem（content_struct.episode_id 指向它）
 *   2. addEpisode（legacy_item_id 指回 item）
 *   3. embedEpisode fire-and-forget（可关）
 * 失败语义两档：strict=false（缺省）时 episode 写失败只记日志、返回 { item, episode: null }
 * ——与原先各站点「item 已落、episode 进 try/catch」一致；strict=true 时 episode 失败先撤掉刚落的
 * item 再向上抛（要么两边都落、要么都不落；inbox 物化用，让 capture 不会被标成已物化；手动记一笔
 * POST /v1/memory/capture 用，让写不进去的不回 200）。item 写失败一律抛（什么都没写）。
 *
 * 不做的事：图鉴卡置脏（markEntitySummaryDirty）留在调用方——它是调用方的领域动作，
 * 不是双写本身；这里也不 import services/*，保持 core 单向。
 */
import { randomId } from '../lib/crypto.mjs';
import { getMemoryStore } from './store/index.mjs';
import { embedEpisode, embedTextBatch, isEmbeddingAvailable } from './embedding.mjs';
import { factValuesConflict, numbersOrDatesDiffer } from '../lib/dedup.mjs';
import { detectForgetRequest, detectUndoForget } from './forget-detect.mjs';
import { assertNotEphemeral } from './ephemeral.mjs';
import { scrubSecrets } from './secret-scrub.mjs';
import { scrubSensitive } from '../lib/sensitive-spans.mjs';
import { scrubSensitiveArgs } from '../lib/tool-arg-scrub.mjs';
import { isForgotten } from './forgotten.mjs';
import { deriveTrust } from './trust.mjs';
import { episodeFingerprint, normalizeTags } from './types.mjs';
import { listChanges } from './change-log.mjs';
import * as Metrics from '../lib/metrics.mjs';
import { getCloudHook } from '../lib/cloud-hooks.mjs';

/**
 * 「自动」写入路径：没有用户在当场按下确认的那些。遗忘指纹只挡这些——
 * 用户亲手记一笔 / 确认收下 / 主动导入，都是明确的当下意图，不该被自己
 * 三个月前的一次「别再记」挡住（那会变成一个说不清为什么写不进去的 bug）。
 *
 * 这张表与 `trust.mjs` 的 `TRUST_BY_ORIGIN` 是两处登记，漏一处不报错：
 * `review_auto` 登记了权威却没进这里，于是打开「自动收下」的用户，说过「别再记」
 * 的内容会被会话级复盘原样记回来——而调用点一直按「已被挡住」在处理返回值，
 * 谁都没看出来（09-12 → 09-30）。现在由 `test/forgotten-origin-coverage.test.mjs`
 * 守着：每条不是用户亲手写的路径都必须表态，要么进这张表，要么进下面那张并写明
 * 为什么不挡。
 *
 * 只管经过本入口的写入：直接调 `addEpisode` 的路径不过这道闸，进了表也挡不住。
 */
export const AUTO_ORIGINS = new Set([
  'chat_auto', 'chat_tool', 'import_auto', 'review_auto', 'consolidation', 'provisional', 'mcp',
  // 分级存储（§4.3）：对话里以 provisional 态落库的 normal / 低分件，也是后台替用户抽的——照挡。
  'chat_provisional',
  // 你采纳的 AI 方案（记忆即服务 §3.8）：同样是后台替你抽的——你说过「以后也别再记」的，采纳过也不记回来。
  // agent 笔记（session_ai_stated）还没有写入方，先表态：挡
  'chat_ai_adopted', 'review_ai_adopted', 'session_ai_stated',
]);

/**
 * 不是用户亲手写的、却**不挡**的写入路径，逐条写明理由。
 *
 * 口径与上面是同一条：这次写入是不是用户当下明确要的。「主动导入」算——交进来的
 * 是一份成品，不是后台替用户抽的；被一条多半早已不记得的指纹静默吃掉几条，是比
 * 「记回来」更说不清的 bug。用户亲手 / 确认过的路径（authority 为 user_authored /
 * user_confirmed）按定义就不挡，不用列在这里。
 *
 * 顺带一个事实：gmp_import / legacy_import 今天都直接调 addEpisode、不经本入口
 * （memories_list 目前没有写入点）。这里表态的是口径——哪天改走 captureMemory，
 * 不必重新想一遍该不该挡。
 */
export const FORGOTTEN_EXEMPT_ORIGINS = Object.freeze({
  gmp_import: '主动导入：用户自己上传的 .gmp 记忆包、自己认领的平行人生存档',
  memories_list: '主动导入：用户自己交进来的别家 AI 记忆清单',
  legacy_import: '存量迁移搬的是库里已有的数据，不是新写入；旧导入端点由用户主动上传，'
    + '且按信任面 §4.5 待关闭',
});

/** 结构化摘要里的字符串叶子逐个过 scrubSensitive（深度有限：抽取产物是浅对象）。 */
function scrubStructSensitive(v, depth = 0) {
  if (typeof v === 'string') return scrubSensitive(v).text;
  if (depth > 4 || v == null || typeof v !== 'object') return v;
  if (Array.isArray(v)) return v.map((x) => scrubStructSensitive(x, depth + 1));
  const out = {};
  for (const [k, x] of Object.entries(v)) out[k] = scrubStructSensitive(x, depth + 1);
  return out;
}

/**
 * @param {object} p
 * @param {object} p.store           Store() 单例
 * @param {string} p.userId
 * @param {string} p.type            episode / item 类型（须在 EPISODE_TYPES 内）
 * @param {string} p.contentRaw
 * @param {string[]} [p.tags]
 * @param {string} p.source          episode 的 source
 * @param {string} [p.itemSource]    旧层 item 的 source（缺省同 source；inbox 两侧口径不同时分开传）
 * @param {object} [p.contentStruct] 两侧共用的 content_struct（缺省 { summary: 前 80 字 }）
 * @param {string|null} [p.sourceId] 来源中心回链
 * @param {string|null} [p.reminderDate]
 * @param {number} [p.confidence]
 * @param {number} [p.impactScore]
 * @param {string[]} [p.entityIds]
 * @param {string[]} [p.dimensions]
 * @param {*} [p.eventTime]
 * @param {*} [p.lifeEvent]      人生节点标注（§3.1）；虚构标签的硬否决在 createEpisode
 * @param {boolean} [p.embed=true]   写后立即嵌入（fire-and-forget）；关掉则等夜间 janitor 补嵌
 * @param {boolean} [p.strict=false] episode 失败是否向上抛（抛之前撤掉刚落的 item）
 * @param {(e: Error) => void} [p.onEpisodeError]  非 strict 时的日志钩子（各站点保留原有日志文案）
 * @returns {{ item: object, episode: object|null }}
 */
export function captureMemory({
  store, userId, type, contentRaw, tags = [], source, itemSource = source,
  contentStruct, sourceId = null, reminderDate = null, confidence, impactScore,
  entityIds, dimensions, eventTime, lifeEvent, ephemeral,
  // 信任面 V1：写入路径 → authority / provenance。
  // 每个调用点都必须显式登记自己是哪条路；漏了会 warn 并落保守值，不会静默通过。
  writeOrigin, status, authority, evidence, supersedes, supersededBy,
  // 双时间（R2，信任面 V4 §9）：外部 agent 可以说「这件事从哪天起成立、哪天之后
  // 不再成立」。字段 schema 早就在（types.mjs），此前没有任何写入路径填过它——
  // 于是「临时住址」这类天然有期限的东西会在库里永远有效。
  validAt, invalidAt, expiredAt,
  // 分级存储（§4.3）：层 / 显著度 / 四档重要度 / 衰减类 / 置信是否显式给出。全部可选，
  // 不传就不落键（旧调用点与历史行逐字节不变）。
  tier, salience, importance, decayClass, confidenceExplicit,
  // 近况层到这一刻起读作冷藏（10-22，取代此前的 invalid_at +30 天）
  coldAt,
  // 碎片的记下时间（B3）：处理旧消息（导入、回放）时是那条消息的时刻；不传＝此刻（不落键，与此前一致）
  createdAt,
  // 抽取 v2 的标注（性质 / 主语 / 地点；types.mjs episodeAnnotations 从候选 payload 取）。不传＝不落键
  annotations,
  // 变更流水里那一笔要多记的（addEpisode 的 changeMeta）。不传＝不记
  changeMeta,
  embed = true, strict = false, onEpisodeError = (e) => console.error('[capture] addEpisode error:', e),
}) {
  if (!store || !userId) throw new Error('captureMemory: store and userId are required');

  // 标签形状在入口钳一次，item 与 episode 两侧才落同一个值。模型调工具时会把
  // tags 交成一整串字符串（见 normalizeTags）；只在 createEpisode 里钳的话，
  // 旧层 item 那一份仍是脏的，searchMemory 对它调 .some 照样崩。
  tags = normalizeTags(tags);

  // ── 落库前的三道闸─────────────
  // 顺序固定，别调：产物判定要看原始正文（清洗会改动它），遗忘判定要看清洗后的
  // 正文（否则同一句话带不带 key 会算出两个指纹）。
  //
  // 为什么这三件在入口、而 R1 分流与去重仍留在调用点（与 §4.1 的措辞有出入，
  // 这里是实现上的有意偏离）：分流与去重都需要**调用点才有的上下文**——对话侧
  // 要看本轮 importance 与跨轮候选，导入侧要看本次已产内容与来源阈值（0.66 vs
  // 0.82），而凭据要在写完拿到 episode_id 之后才建得起来。把它们硬搬进来只会
  // 变成「入口再扫一遍、参数从调用点原样传进来」，多一层间接、少一分正确。
  // 入口负责的是**任何路径都必须过**的那三件，以及「这条路登记过没有」的守卫。

  // ① 临时产物硬闸（§7.6 决策 8）：草稿 / 拆解 / 出题 / 卡片中间态一律不进记忆。
  //    抽取侧的 stripEphemeralContext 是第一道，这一道防的是将来绕过抽取器直接
  //    写的新调用点。抛而不是静默丢：静默丢会让调用方以为写成功了，下次照写。
  assertNotEphemeral({ ephemeral, contentStruct });

  // ② 凭据清洗（V0 §4.6 的兜底）：抽取侧已经清过一遍，但手动记一笔、GMP 导入、
  //    MCP 确认这几条路**不经过抽取器**。记忆是长期留存的——一条 key 进来会跟着
  //    走完检索、注入、导出、MCP 出站四条路。
  const scrubbed = scrubSecrets(String(contentRaw ?? ''));
  if (scrubbed.hits.length) {
    Metrics.incr('memory_secret_scrubbed', scrubbed.hits.length);
    contentRaw = scrubbed.text;
  }
  // ②b 保险箱那一类（DATA_SOVEREIGNTY_ENCRYPTION_2026-10 §15.6，Q16）：证件号、卡号、银行账号、口令不进记忆——
  //     原文与结构化摘要里都换成占位。高精度判据（校验位 / 语境），判不准的放行（lib/sensitive-spans.mjs 文件头）。
  const sens = scrubSensitive(contentRaw);
  if (sens.changed) {
    Metrics.incr('memory_sensitive_scrubbed', sens.hits.length);
    contentRaw = sens.text;
  }
  if (contentStruct && typeof contentStruct === 'object') contentStruct = scrubStructSensitive(contentStruct);

  // ③ 遗忘指纹（§2.3）：用户删除时勾过「以后也别再记这个」的内容不再入库。
  //    只在**自动**路径上生效——用户亲手再记一遍是明确的改主意，不该被自己
  //    三个月前的一次勾选挡住（那会变成一个说不清为什么写不进去的 bug）。
  if (writeOrigin && AUTO_ORIGINS.has(writeOrigin) && isForgotten(userId, { type, contentRaw })) {
    Metrics.incr('memory_forgotten_hit');
    return { item: null, episode: null, dropped: 'forgotten' };
  }

  // ④ 写入路径必须登记（否则 authority 落保守值，用户看到的徽标就是错的）。
  if (writeOrigin && !deriveTrust(writeOrigin).known) {
    console.warn('[capture] 未登记的写入路径 writeOrigin=', writeOrigin,
      '—— 去 memory/trust.mjs 登记，否则这批记忆的权威徽标是猜的');
  }

  const memStore = getMemoryStore();
  const struct = contentStruct || { summary: String(contentRaw || '').slice(0, 80) };
  const episodeId = randomId();

  const item = store.createMemoryItem(userId, {
    type, content_raw: contentRaw, tags, source: itemSource,
    content_struct: { ...struct, episode_id: episodeId },
  });

  let episode = null;
  try {
    episode = memStore.addEpisode(userId, {
      id: episodeId, legacyItemId: item.id,
      type, contentRaw, tags, source, sourceId,
      contentStruct: struct, reminderDate, confidence, impactScore,
      entityIds, dimensions, eventTime, lifeEvent,
      writeOrigin, status, authority, evidence, supersedes, supersededBy,
      validAt, invalidAt, expiredAt,
      tier, salience, importance, decayClass, confidenceExplicit, coldAt,
      ...(createdAt ? { createdAt } : {}),
      ...(annotations ? { annotations } : {}),
      ...(changeMeta ? { changeMeta } : {}),
    });
  } catch (e) {
    if (strict) {
      // 撤掉刚落的旧层条目：不撤就留一条只在 memoryItems 里的孤儿——关键词搜得到、记忆列表（读情节）里没有，
      // 删也删不到（删除走情节的 legacy_item_id 级联）。12-08 回归 F15 就是这么丢的。
      try { store.deleteMemoryItem(userId, item.id); }
      catch (e2) { console.warn('[capture] strict rollback deleteMemoryItem failed:', e2?.message || e2); }
      throw e;
    }
    onEpisodeError(e);
    return { item, episode: null };
  }
  if (embed) void embedEpisode(userId, episode).catch(() => {});
  return { item, episode };
}

/**
 * 「凭什么记的」：他这一轮的原话，跟着那条记忆一起存。只在写的这一刻收得到——确认可能在几天后，那时上下文早没了。
 * 留的那段给人看，证件号、口令先换成「（证件号已隐去）」（空的、太长的，存的时候由 normalizeEvidence 收）；
 * hash 和 turn_id 对的是整轮原话：那条后来删了、标了「不让 AI 提起」，原文里的这一句据此一起藏起来（raw-hidden.mjs）。
 * @param {string|null} said  这一轮他说的整句
 * @param {{ excerpt?: string|null, conversationId?: string|null, turnId?: string|null }} [at]  excerpt＝正好支撑这一条的那几句，不给就从头留
 */
export function turnEvidence(said, { excerpt = null, conversationId = null, turnId = null } = {}) {
  const text = String(said || '').trim();
  const { shown } = scrubSensitiveArgs({ shown: scrubSecrets(String(excerpt || text)).text }, { context: text }).args;
  return [{ kind: 'turn', excerpt: shown, hash: episodeFingerprint('turn', text), conversation_id: conversationId, turn_id: turnId }];
}

// ── 去重 B1─────────────────────────────────

/** 规范化后的正文键：判「完全相同」用（大小写、全半角、空白与标点都不算差别）。 */
export function contentKey(text) {
  return String(text || '').normalize('NFKC').toLowerCase().replace(/[\s\p{P}\p{S}]+/gu, '');
}

const bigramSet = (text) => {
  const t = contentKey(text);
  const out = new Set();
  for (let i = 0; i < t.length - 1; i++) out.add(t.slice(i, i + 2));
  return out;
};
const overlap = (a, b) => {
  if (!a.size || !b.size) return 0;
  let n = 0;
  for (const x of a) if (b.has(x)) n++;
  return n / (a.size + b.size - n);
};
const LIVE_CAPTURE = new Set(['pending', 'saved', 'confirmed', 'provisional']);

/**
 * 模型主动写之前（`capture_memory` 工具）先看：已经有一模一样的吗。
 * 近 `days` 天里规范化正文相同的碎片（含未确认、不让 AI 提起的），或候选表里还活着的判重命中（findDuplicateCapture 那一套）。
 * 此前工具先写碎片、后建候选，候选的判重只拦得住候选——同一句调两次就是两条碎片（事故 I5 的一种）。
 * @returns {{ episode?: object, capture?: object } | null}
 */
export function findExistingMemory({ store, userId, contentRaw, type = 'important_info', days = 90, now = Date.now() }) {
  const key = contentKey(contentRaw);
  if (!key || !userId) return null;
  // 你说过「以后别记这个」的：让 captureMemory 的遗忘闸如实回「你让我别记了」，不在这里冒充「记过了」
  //（遗忘只把那条标成不让 AI 提起，碎片还在盘上，下面会撞上它）
  try { if (isForgotten(userId, { type, contentRaw })) return null; } catch { /* 名单读不到交给遗忘闸判 */ }
  const since = new Date(now - days * 86_400_000).toISOString();
  let eps = [];
  try { eps = getMemoryStore().listEpisodes(userId, { limit: 5000, since, includeExcluded: true }) || []; } catch { eps = []; }
  const episode = eps.find((e) => e && e.status !== 'superseded' && contentKey(e.content_raw) === key);
  if (episode) return { episode };
  try {
    const capture = store?.findDuplicateCapture?.(userId, { kind: 'memory', payload: { type, content: contentRaw } });
    if (capture && LIVE_CAPTURE.has(capture.status)) return { capture };
  } catch { /* 判重失败不挡写入 */ }
  return null;
}

/** 「刚记下的」那一行上最多写多少字（和「忘掉」卡截得一样长）。 */
const SAVED_ROW_CHARS = 200;

/**
 * 智伴主动记了一条（`capture_memory`），对话里出一行「记下了：……」，右边能撤销。只给发话时说过自己会画它的那一端（clientCards），别的回合回执一字不变。
 *   · 编号是「经历」那一份（/v1/me/episodes），不是 store.memoryItems 的：点开、改、删都认它。没写成经历的不出这一行。
 *   · 本来就记着的（what: 'already'）不给撤销，撤了会把旧的那条删掉；撞上的是不让 AI 提起的那条，也不出。
 *   · 卡藏在给模型的结果之外。
 * 刷新以后换成现在的样子在。
 */
export function withSavedRow(result, { clientCards, what, episode, captureId = null }) {
  if (!episode?.id || episode.ai_excluded || !clientCards?.includes?.('just_saved')) return result;
  const card = {
    card_type: 'just_saved', card_id: `c_${randomId()}`, rev: 1,
    kind: 'memory', what, id: episode.id, title: String(episode.content_raw || '').slice(0, SAVED_ROW_CHARS),
    ...(what === 'saved' && captureId ? { undo: { by: 'capture', capture_id: captureId } } : {}),
  };
  const next_hint = `界面上已经有一行写着这件事，${card.undo ? '能在上面撤销或者打开' : '能从那一行打开它'}：正文别再把它念一遍，没有别的要说就一句话带过。`;
  return Object.defineProperty({ ...result, next_hint }, 'card', { value: card, enumerable: false, configurable: true });
}

/** 一个工具这一轮写下的那几句：记下的一条（capture_memory 的 memory），和对话操作回的 on_record（改了一条、填了基础事实、加了一段日子……）。它们已经在案，抽取不另记一条。 */
export const recordedTexts = (result) => [result.memory?.content_raw, ...(Array.isArray(result.on_record) ? result.on_record.map((x) => x?.text) : [])]
  .filter(Boolean).map((text) => String(text).slice(0, 200));

/**
 * 交给抽取模型的「已经记录在案」（§5 第三层）。此前只有目标、待办与待确认候选（25 条），已经存下的记忆一条都不在里面，
 * 目标加待办一多连候选也挤不进去——模型于是把用户提起的旧事一轮轮再抽一遍。现在按配额拼：
 *   · 本轮工具刚写 / 刚建的（照旧放最前）；
 *   · 记忆 ≥ 15 条：近 30 天已存与未确认的碎片（不让 AI 提起的不给模型看），和本轮消息字面相近的在前，不够补最近的；
 *   · 待确认候选 ≤ 5、目标与待办 ≤ 5：同样相近的在前。
 * 每条截 160 字，总长 ≤ 2,500 字。相近程度先用字二元组（零成本）；语义判重在 B2。
 */
export function buildKnownItems({ store, userId, message = '', toolCaptured = [], toolCreated = [], now = Date.now() }) {
  const msg = bigramSet(message);
  const rank = (texts, n) => texts
    .map((text, i) => ({ text, i, score: overlap(msg, bigramSet(text)) }))
    .sort((a, b) => (b.score - a.score) || (a.i - b.i))
    .slice(0, n)
    .map((x) => x.text);
  let memories = [];
  try {
    const since = new Date(now - 30 * 86_400_000).toISOString();
    memories = (getMemoryStore().listEpisodes(userId, { limit: 300, since }) || [])
      .filter((e) => e && e.content_raw && e.status !== 'superseded')
      .sort((a, b) => String(b.created_at).localeCompare(String(a.created_at)))
      .map((e) => e.content_raw);
  } catch { memories = []; }
  let pending = [];
  try { pending = (store.listCaptures(userId, { status: 'pending', limit: 30 }) || []).map((c) => c.payload?.title || c.payload?.content).filter(Boolean); } catch { pending = []; }
  let plans = [];
  try {
    const goals = (store.listGoals(userId) || []).filter((g) => !['completed', 'abandoned', 'archived', 'cancelled'].includes(g.status)).map((g) => g.title);
    const tasks = (store.listAllTasks(userId) || []).filter((t) => t.status !== 'done' && t.status !== 'cancelled').map((t) => t.title);
    plans = [...goals, ...tasks].filter(Boolean);
  } catch { plans = []; }
  const ordered = [...toolCaptured, ...toolCreated, ...rank(memories, 15), ...rank(pending, 5), ...rank(plans, 5)];
  const seen = new Set();
  const out = [];
  let budget = 2500;
  for (const raw of ordered) {
    const text = String(raw || '').trim().slice(0, 160);
    const k = contentKey(text);
    if (!k || seen.has(k)) continue;
    if (text.length > budget) break;
    seen.add(k);
    out.push(text);
    budget -= text.length;
  }
  return out;
}

// ── 去重 B2：写入时的「键 + 语义」判重─────────────────────

/** `MEMORY_DEDUP_V2=off|shadow|on`，缺省 off。shadow 只计数不改行为——一周数据定阈值再开。 */
export function dedupMode(env = process.env) {
  const v = String(env.MEMORY_DEDUP_V2 ?? '').trim().toLowerCase();
  return v === 'on' || v === 'shadow' ? v : 'off';
}

/** 阈值（暂定，影子期用计数与抽样定）：复述 0.90；键也对上时放到 0.85；值冲突的「同一件事」0.80 起算。 */
export const DEDUP_THRESHOLDS = Object.freeze({ restate: 0.90, restateKeyed: 0.85, conflict: 0.80 });

/** 抽取 v2 的键：主语 + 性质 + 城 + 年月。性质缺、或城与年月都缺时不成键（太空的键会把两件事并成一件）。 */
export function factKey(x) {
  if (!x || !x.nature) return null;
  const subject = x.subject?.name ? contentKey(x.subject.name) : 'self';
  const place = x.place?.city || x.place?.name ? contentKey(x.place.city || x.place.name) : '';
  const ym = typeof x.event_time?.value === 'string' ? x.event_time.value.slice(0, 7) : '';
  if (!place && !ym) return null;
  return `${subject}|${x.nature}|${place}|${ym}`;
}

/**
 * 一轮抽出来的几条，各自和已经存下的记忆比一遍：是新事、是复述、还是同一件事改了值。只读，不写任何东西。
 *   · exact：规范化正文和近 `days` 天的某条碎片相同；
 *   · semantic / key：和最像的几条碎片（向量检索，近 `days` 天或挂在同一张图鉴卡上的）余弦够高、且值不冲突——复述；
 *     值冲突且余弦 ≥ 0.80，**并且两边都有数字或日期、又不一样**——同一件事改了值，交给待确认（不自动取代）。
 *     只是否定 / 专名 / 单个词换了、没有数字日期之别的，按新事实存（verdict new，by 'held'，match 是那条，给影子期抽样）：
 *     B5（11-26，evals/memory-bench/reports/b5-1126）语义判出的 18 条里 11 条是两件都成立（「买了」vs「借给了」）或只是换了说法，
 *     余弦分不开；加这一条误报 11 → 3，漏 1 条真改。那种改法留给抽取模型自己标的纠正，和开关关着时一样。
 * 嵌入服务不可用时只有 exact 一档。一轮一次批量嵌入；返回的 `vector` 可以给落盘复用。
 *
 * @param {{ userId: string, items: Array<{ content: string, type?: string, nature?: string, subject?: object, place?: object, event_time?: object, entity_ids?: string[] }>, now?: number, days?: number, embed?: Function }} args
 * @returns {Promise<Array<{ verdict: 'new'|'restate'|'conflict', by: 'exact'|'semantic'|'key'|'held'|null, match: object|null, score: number, vector?: number[] }>>}
 */
export async function classifyAgainstMemory({ userId, items, now = Date.now(), days = 90, embed = embedTextBatch }) {
  const list = Array.isArray(items) ? items : [];
  const memStore = getMemoryStore();
  const since = new Date(now - days * 86_400_000).toISOString();
  let recent = [];
  try { recent = (memStore.listEpisodes(userId, { limit: 5000, since, includeExcluded: true }) || []).filter((e) => e && e.status !== 'superseded'); } catch { recent = []; }
  const byKey = new Map();
  for (const e of recent) { const k = contentKey(e.content_raw); if (k && !byKey.has(k)) byKey.set(k, e); }
  const out = list.map((it) => {
    const m = byKey.get(contentKey(it?.content));
    return m ? { verdict: 'restate', by: 'exact', match: m, score: 1 } : { verdict: 'new', by: null, match: null, score: 0 };
  });
  const todo = out.map((r, i) => (r.verdict === 'new' && list[i]?.content ? i : -1)).filter((i) => i >= 0);
  if (!todo.length || !isEmbeddingAvailable()) return out;
  let vecs = null;
  try { vecs = await embed(todo.map((i) => String(list[i].content))); } catch { vecs = null; }
  if (!Array.isArray(vecs)) return out;
  const recentIds = new Set(recent.map((e) => e.id));
  for (let k = 0; k < todo.length; k++) {
    const i = todo[k];
    const vec = vecs[k];
    if (!Array.isArray(vec) || !vec.length) continue;
    out[i].vector = vec;
    let hits = [];
    try { hits = (await memStore.searchEpisodesByVector(userId, vec, { topK: 5, includeExcluded: true })) || []; } catch { hits = []; }
    const ents = new Set(list[i].entity_ids || []);
    const key = factKey(list[i]);
    let held = null;
    for (const h of hits) {
      if (!h || h.status === 'superseded') continue;
      if (!recentIds.has(h.id) && !(h.entity_ids || []).some((e) => ents.has(e))) continue;
      const score = Number(h.vector_score) || 0;
      const keyed = !!key && key === factKey(h);
      const a = String(list[i].content);
      const b = String(h.content_raw || '');
      const conflict = factValuesConflict(a, b);
      if (!conflict && score >= (keyed ? DEDUP_THRESHOLDS.restateKeyed : DEDUP_THRESHOLDS.restate)) {
        out[i] = { verdict: 'restate', by: keyed ? 'key' : 'semantic', match: h, score, vector: vec };
        break;
      }
      if (conflict && score >= DEDUP_THRESHOLDS.conflict) {
        if (numbersOrDatesDiffer(a, b)) {
          out[i] = { verdict: 'conflict', by: 'semantic', match: h, score, vector: vec };
          break;
        }
        // 没有数字日期之别：不当成改了值，接着看下一条（也许是另一条的复述 / 改值）；都没有就按新事实存
        if (!held) held = { match: h, score };
      }
    }
    if (out[i].verdict === 'new' && held) out[i] = { verdict: 'new', by: 'held', match: held.match, score: held.score, vector: vec };
  }
  return out;
}

/** 复述命中：不新建碎片，在原碎片上记一笔（次数、最后一次提起、这一轮的原话追加进证据；正文一字不动）。 */
export function markRestated(userId, episodeId, { at = new Date().toISOString(), evidence = [] } = {}) {
  try {
    return getMemoryStore().setEpisodeFlag(userId, episodeId, { restated: { at, evidence } }, { actor: 'chat' });
  } catch (e) {
    console.warn('[capture] markRestated failed:', e?.message || e);
    return null;
  }
}

// ── 去重 B3：新颖度闸───────

/** `MEMORY_NOVELTY_GATE=off|shadow|on`，缺省 off。shadow 照常抽、只记「本来会跳过」以及它跳错了没有。 */
export function noveltyGateMode(env = process.env) {
  const v = String(env.MEMORY_NOVELTY_GATE ?? '').trim().toLowerCase();
  return v === 'on' || v === 'shadow' ? v : 'off';
}

/**
 * 纯应答（三语）：这样一句话里没有关于你的事实，不值一次抽取调用。故意是一张短的白名单，不用通用的「短句判定」——
 * 那一套把纯数字也算短句，可「78」在「你现在多重？」后面是一条体重。带数字的一律不算应答。
 */
const ACK_KEYS = new Set([
  '好', '好的', '好吧', '好啊', '好嘞', '行', '行吧', '可以', '嗯', '嗯嗯', '哦', '哦哦', '噢', '对', '对的', '是的', '没错', '明白', '明白了', '知道了', '收到', '了解', '懂了', '谢谢', '谢谢你', '多谢', '感谢', '辛苦了', '哈哈', '哈哈哈', '不错', '挺好', '太好了', '好的谢谢', '好谢谢', '嗯好的', 'ok好的', '没问题',
  'ok', 'okay', 'k', 'kk', 'sure', 'yes', 'yeah', 'yep', 'yup', 'no', 'nope', 'thanks', 'thankyou', 'thx', 'ty', 'gotit', 'cool', 'nice', 'great', 'awesome', 'alright', 'right', 'makessense', 'understood', 'perfect', 'lol', 'haha', 'okthanks', 'okaythanks', 'soundsgood',
  'はい', 'うん', 'ええ', 'そう', 'そうです', 'そうですね', 'なるほど', '了解です', 'わかった', 'わかりました', '分かりました', 'ありがとう', 'ありがとうございます', 'どうも', 'いいね', 'オッケー', 'りょ',
]);
/** 纠正 / 改口的句式：一律不跳（纠正永远要过抽取，再由下游当纠正处理）。 */
const CORRECTION_RE = /(不是.{0,12}是|而是|改成|改为|更正|纠正|说错|其实是|其实我|应该是|actually|correction|i meant|not .{1,24} but|scratch that|ではなく|じゃなくて|訂正|間違え)/i;

/**
 * 这一轮值不值一次抽取调用（只判、不写）。返回 `{ skip, reason }`：
 *   · ack     纯应答（白名单，见上）；
 *   · repeat  和这段对话里你前面某一句几乎一样（字二元组 ≥ 0.85），且值没变——那一句当时已经抽过；
 *   · restate 和已经存下的某条记忆向量余弦 ≥ `threshold`（缺省 0.92），且值没变（数字 / 日期 / 否定 / 专名）。
 * 永不跳：空话、对方也说了话（对话模式里对方那一句可能有事实）、遗忘 / 撤回遗忘 / 纠正句式。
 * 嵌入不可用时只有前两档。一轮至多一次嵌入（只嵌这一句）。
 */
export async function assessNovelty({ userId, message, history = [], hasCounterpart = false, threshold = 0.92, embed = embedTextBatch }) {
  const text = String(message || '').trim();
  if (!text || hasCounterpart) return { skip: false, reason: null };
  if (detectForgetRequest(text) || detectUndoForget(text) || CORRECTION_RE.test(text)) return { skip: false, reason: 'guard' };
  const key = contentKey(text);
  if (key && !/\d/.test(key) && ACK_KEYS.has(key)) return { skip: true, reason: 'ack' };
  const mine = bigramSet(text);
  for (const m of (Array.isArray(history) ? history : []).filter((x) => x?.role === 'user').slice(-20)) {
    const prev = String(m.content || '').trim();
    if (!prev || prev === text) continue;
    if (overlap(mine, bigramSet(prev)) >= 0.85 && !factValuesConflict(prev, text)) return { skip: true, reason: 'repeat' };
  }
  if (!userId || !isEmbeddingAvailable()) return { skip: false, reason: null };
  let vec = null;
  try { vec = (await embed([text]))?.[0] || null; } catch { vec = null; }
  if (!Array.isArray(vec) || !vec.length) return { skip: false, reason: null };
  let hits = [];
  try { hits = (await getMemoryStore().searchEpisodesByVector(userId, vec, { topK: 3, includeExcluded: true })) || []; } catch { hits = []; }
  const best = hits.find((h) => h && h.status !== 'superseded');
  const score = Number(best?.vector_score) || 0;
  if (best && score >= threshold && !factValuesConflict(text, String(best.content_raw || ''))) {
    return { skip: true, reason: 'restate', score, match: best.id };
  }
  return { skip: false, reason: null, score };
}

/** 一条记忆的旧版本，顺着取代链一层层往前找：它 supersedes 的，和 superseded_by 指向它的。all 要连被取代的都给。 */
export function olderVersionsOf(all, episodeId) {
  const byId = new Map(all.map((ep) => [ep.id, ep]));
  const out = [];
  const seen = new Set([episodeId]);
  const queue = [episodeId];
  while (queue.length) {
    const cur = queue.shift();
    const named = byId.get(cur)?.supersedes;
    for (const prev of [...(Array.isArray(named) ? named : []), ...all.filter((ep) => ep.superseded_by === cur).map((ep) => ep.id)]) {
      if (seen.has(prev) || !byId.has(prev)) continue;
      seen.add(prev);
      out.push(byId.get(prev));
      queue.push(prev);
    }
  }
  return out;
}

/**
 * 你亲手删一条记忆：连同它的旧版本一起删（10-13，删当前版＝整条取代链一起删）。
 *
 * 改正文会生成新版本、旧版本标 superseded 留在盘上（详情里能展开历史）。只删当前这一条的话，
 * 「我住在杭州」那句旧话还在库里、还会进 .gmp 导出——与「删了就没了」
 * 对不上。所以顺着取代链往前找：它 supersedes 的、以及 superseded_by 指向它的，一层层都删。
 * 只往前不往后：删历史里的某个旧版本，不会把现在那一版也带走。
 *
 * @returns {{ removed: boolean, episode: object|null, versions: object[] }} versions＝跟着删掉的旧版本
 */
export function deleteEpisodeWithHistory({ store, userId, episodeId, actor = 'user' }) {
  const memStore = getMemoryStore();
  let all = [];
  try {
    all = memStore.listEpisodes(userId, { limit: 100000, includeExcluded: true, includeSuperseded: true }) || [];
  } catch { all = []; }
  const history = olderVersionsOf(all, episodeId).map((ep) => ep.id);

  const head = deleteCapturedEpisode({ store, userId, episodeId, actor });
  if (!head.removed) return { removed: false, episode: null, versions: [] };
  const versions = [];
  for (const id of history) {
    const r = deleteCapturedEpisode({ store, userId, episodeId: id, actor });
    if (r.removed) versions.push(r.episode);
  }
  // Gedo 分身世界（cloud only）：世界里引用这几条的段落要打码，不再下发（删除比遗忘更重，两种都要）。
  // 钩子只往家里的队列写一条再试一次，永不抛；取不到（开源构建 / 没有世界）就什么都不做。
  try {
    getCloudHook('worlds.redactEpisodes')?.(userId, [episodeId, ...versions.map((v) => v?.id).filter(Boolean)]);
  } catch (e) {
    console.error('[capture] world redaction hook failed:', e?.message || e);
  }
  return { removed: true, episode: head.episode, versions };
}

/**
 * 删一条 episode 并级联删它互链的旧层 item（v2 B5 / H7 删除级联）。
 * 只对经 captureMemory 写入、带 legacy_item_id 的记录生效；历史记录行为不变。
 * 一并把**被删掉的那条**交回给调用方（`episode`）：删除是硬删，删完就再也读不到了，
 * 而「以后也别再记这个」要拿它的类型与正文算指纹（信任面 V2 §2.3）。让调用方
 * 删之前先读一次是多一趟 IO，也多一个「读到的和删掉的不是同一条」的窗口。
 *
 * @returns {{ removed: boolean, itemRemoved: boolean, episode: object|null }}
 */
export function deleteCapturedEpisode({ store, userId, episodeId, actor = 'user' }) {
  const memStore = getMemoryStore();
  const removed = memStore.removeEpisode(userId, episodeId, { actor });
  if (!removed) return { removed: false, itemRemoved: false, episode: null };
  const legacyId = removed.legacy_item_id || null;
  let itemRemoved = false;
  if (legacyId) {
    try { itemRemoved = !!store.deleteMemoryItem(userId, legacyId); }
    catch (e) { console.warn('[capture] cascade deleteMemoryItem failed:', e?.message || e); }
  }
  // 它的候选（撤销凭据）里还有一份正文：一起清掉，只留指纹挡 7 天。放在这里，记忆页删与「忘掉」到点真删都走得到
  try { store.markCapturesForEpisode?.(userId, episodeId); }
  catch (e) { console.warn('[capture] cascade scrub captures failed:', e?.message || e); }
  return { removed: true, itemRemoved, episode: removed };
}

/**
 * 存量：12-15 以前删掉的记忆，候选里还留着正文（「忘掉」那条路连状态都没改）。夜间任务对每个人跑，清完就是空转。
 * 「删了」的依据：变更流水里最后一笔是 delete；流水之前（10-12 以前）删的，看碎片还在不在——
 * 一条碎片都列不出来时不下这个结论（可能是没读到，不是都删了）。
 * @returns {number} 清了几条
 */
export function scrubDeletedCapturesForUser({ store, userId }) {
  const existing = new Set((getMemoryStore().listEpisodes(userId, { limit: 100000, includeExcluded: true, includeSuperseded: true }) || []).map((ep) => ep.id));
  const lastOp = new Map(listChanges(userId, { limit: 100000 }).map((ev) => [ev.episode_id, ev.op]));
  return store.scrubDeletedCaptures(userId, (id) => !existing.has(id) && (lastOp.get(id) === 'delete' || existing.size > 0));
}
