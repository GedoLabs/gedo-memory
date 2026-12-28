// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (c) 2026 GEDO PTE. LTD.
/**
 * 外部 AI 读你的东西的**实现体**。
 *
 * 从 `memory-mcp-server.mjs` 的 `callTool` 里原样抽出来，`memory_search` / `profile_get` /
 * `goals_list` / `tasks_today` 现在在那边只剩一行转发；server 侧保留协议壳（鉴权、限流、scope
 * 校验、审计、textResult 封装），读什么、脱什么、滤什么在这里。
 *
 * 抽它的理由只有一个：护照页的「我看得见什么」必须**和外部 AI 真正拿到的那份
 * 一模一样**。如果预览另写一套读逻辑，它就成了一份**承诺**而不是一份**事实** ——
 * 而承诺与事实分叉的那一天，用户不会知道，我们也不会知道。这是 §13 红线 2。
 *
 * 过滤的咽喉都在这条路上，别在别处复制：
 *   · `ai_excluded` —— `listEpisodes` / `searchEpisodes` 的默认 `includeExcluded=false`；目标同名同义；
 *     人物卡上标了「不让 AI 碰」的人，提到他们的条目也不出去；
 *   · `outside_ai_excluded` —— 只对外面的 AI 关上的：那一条、它的旧版本、它出自的原话，和画像里可能带着它的几段
 *     （memory/closed-outside.mjs）；智伴不走这条路，照样能用；
 *   · `pause_memory` —— `isMemoryPaused` 直接短路，返回 notice 而不是空集；
 *   · PII 与密钥 —— `redactDeep`（密钥类无视 `redactPii`，永不出边界）；目标与待办的标题也过；
 *   · **共享范围**（§7，每条连接一份，没设过＝默认档 Q17「全部，但不含敏感类」）——
 *     生活 / 工作、敏感类、勾掉的维度、点名的人、原话还是概括。判定在 `lib/share-scope.mjs`，
 *     **执行只在这里**：先过滤再给出去，被挡下的不留痕（不回「还有 n 条没给你」）。
 */

import { getMemoryStore } from '../memory/store/index.mjs';
import { isMemoryPaused } from '../memory/context-builder.mjs';
import { recallEpisodes } from '../memory/recall.mjs';
import { langOf } from '../memory/engines/i18n.mjs';
import { hiddenInWords, secretInWords } from '../memory/hidden-words.mjs';
import { redactOutside } from '../memory/place-mask.mjs';
import { pcpEpisodeToGmpEpisode, pcpProfileToGmpIdentity, pcpProfileToGmpSemantic } from '../gmp/pcp-mapping.mjs';
import { redact } from '../persona/redactor.mjs';
import { Store } from '../lib/store.mjs';
import { LIFE_DIMENSIONS } from '../lib/constants.mjs';
import * as Share from '../lib/share-scope.mjs';
import { profileTagLookup } from '../memory/profile-share-tags.mjs';
import { FICTIONAL_TAGS, episodeFingerprint } from '../memory/types.mjs';
import { isNonPersonRelationship } from '../memory/entity-registry.mjs';
import { hiddenRawIndex, isRawEntryHidden } from '../memory/raw-hidden.mjs';
import { listRawEntries, rawEntriesForRefs } from '../memory/raw-layer.mjs';
import { classifyDimensions } from '../memory/dimension-classifier.mjs';
import {
  isClosedOutside, closedOf, closedCount, NOTHING_CLOSED, closedRefsOf, quotesClosed, withoutClosedEvidence, judgeOf,
  withoutClosedInProfile, withoutClosedForVisitors, withoutClosedTurns,
} from '../memory/closed-outside.mjs';
import { closedSourcesOf } from '../memory/source-store.mjs';

const { getProfile, listEpisodes } = getMemoryStore();
const store = Store();

export const MAX_SEARCH_LIMIT = 20;
export const DEFAULT_SEARCH_LIMIT = 8;
/**
 * 一次检索结果的体量上限：缺省 8 条约 2,000，
 * 明说要更多条时按每条 250 放宽。宿主没公布工具结果上限，超了会被它截断或整段丢弃——
 * 与其让宿主随便截，不如这里按排名从尾部收，并在 `notice` 里说清还有多少没给。
 * 估算器对 id 与 JSON 偏低（实测低 15–37%），所以真实体量大约在 2,000–2,700 之间。
 */
export const SEARCH_TOKEN_BUDGET = 2000;
const SEARCH_TOKENS_PER_ITEM = 250;

/**
 * 粗估 token：CJK 一字约一 token，其余约四字符一 token（与 call/prompt.mjs 的 estimateTokens
 * 同一公式）。不从那边 import：那个模块拖着通话的整条链，这里是读路径的叶子。
 */
function estimateTokens(text) {
  const s = String(text ?? '');
  if (!s) return 0;
  const cjk = (s.match(/[　-ヿ㐀-鿿＀-￯]/g) || []).length;
  return Math.ceil(cjk + (s.length - cjk) / 4);
}

/** 按排名从前往后装，装不下就停；至少给一条（一条超长也给，交给宿主截）。 */
export function fitToBudget(items, budget) {
  const kept = [];
  let used = 0;
  for (const it of items) {
    const cost = estimateTokens(JSON.stringify(it));
    if (kept.length && used + cost > budget) break;
    kept.push(it);
    used += cost;
  }
  return kept;
}

/**
 * 权威阶梯写进信封，而不是指望客户端去读文档。
 * 1.8 在 auto_saved 之后插一档 `ai_adopted`（你采纳的 AI 方案，记忆即服务 §3.8）。
 */
export const AUTHORITY_ORDER = Object.freeze([
  'user_authored', 'user_confirmed', 'auto_saved', 'ai_adopted', 'provisional', 'external',
]);
/**
 * 1.7：带了 include_sessions 的那一次，阶梯末位多一档 `transcript`——一条连接读回它自己写进来的会话原话
 * （记忆即服务 §4）：不是确认过的记忆，一问一答里还有助手那半句。不带时信封与 1.6 逐字节相同。
 */
export const AUTHORITY_ORDER_WITH_SESSIONS = Object.freeze([...AUTHORITY_ORDER, 'transcript']);

// source_record_id（生活偏好的来源记录）是 UUID：过手机号正则会被打成 [PHONE]（实测约 28% 的 UUID 中招）。
const REDACT_SKIP_KEYS = new Set(['id', 'created_at', 'updated_at', 'superseded_by', 'reminder_date', 'type', 'source', 'decay_class', 'schema', 'source_record_id']);
const BLOCKED_PLACEHOLDER = '[withheld: matches sensitive-content blocklist]';

/**
 * 递归脱敏对象里的字符串值（只动值不动键，避免整串 JSON 过正则误伤 id/时间戳）。
 * redactPii=false 时仍做 BLOCK_PATTERNS 检查——密钥/密码类内容永不出边界。
 * lang：隐去的那一截写成哪种语言的话（「（地址已隐去）」），平常的词也不当住址遮；不给就按共用脱敏器，留 [ADDRESS] 这类记号。
 */
export function redactDeep(value, redactPii, lang = null, key = '') {
  if (typeof value === 'string') {
    if (REDACT_SKIP_KEYS.has(key)) return value;
    const r = lang ? redactOutside(value) : redact(value);
    if (r.blocked) return lang ? secretInWords(lang) : BLOCKED_PLACEHOLDER;
    if (!redactPii || !r.changed) return value;
    return lang ? hiddenInWords(r.text, lang) : r.text;
  }
  if (Array.isArray(value)) return value.map((v) => redactDeep(v, redactPii, lang, key));
  if (value && typeof value === 'object') {
    const out = {};
    for (const [k, v] of Object.entries(value)) out[k] = redactDeep(v, redactPii, lang, k);
    return out;
  }
  return value;
}

/** 这一次读怎么脱敏。隐去的写成话，按账号语言；marks 是 Gedo 世界要的：留着记号，它的界面自己换。 */
const hiderFor = (userId, redactPii, marks) => {
  const lang = marks ? null : langOf(userId);
  return (value) => redactDeep(value, redactPii, lang);
};

/** 「From Gedo memory, saved 2026-09-30」——给对方模型念的，写英文（它会按你的语言转述）。 */
export function citeLine(createdAt) {
  const day = /^\d{4}-\d{2}-\d{2}/.test(String(createdAt || '')) ? String(createdAt).slice(0, 10) : null;
  return day ? `From Gedo memory, saved ${day}` : 'From Gedo memory';
}

// ── 共享范围（§7）──────────────────────────────────────────────────────────────

/**
 * 一条连接的共享范围。MCP 调用方按 `IntakeService.sourceOf(principal).key` 找（与「它能给你什么」同一个键）；
 * 护照预览按你选的那条连接找。没设过、或认不出的键＝默认档（Q17）。
 */
export function shareForKey(userId, key) {
  // 世界键（`world:<id>`）坏行、空行退回的是世界的默认（概括、关系词、敏感不给），不是外部 AI 的（§17.2 第 4 面）
  return Share.readShare(key ? store.getConnectionShare(userId, key) : null, { defaults: Share.defaultsForKey(key) });
}

/** 被排除的人：范围里点名的 + 人物卡上标了「不让 AI 碰」的（后者对所有外部 AI 都算，卡没了也算）。 */
function excludedPeopleFor(userId, share) {
  let cards = [];
  try { cards = store.listCardsAndKept(userId) || []; } catch { cards = []; }
  return Share.excludedPeopleOf(share, cards);
}

/** 连旧版本、标了「不让 AI 提起」的都算：旧版本跟着最新那一版走。 */
const EVERY_EPISODE = Object.freeze({ limit: 1_000_000, includeExcluded: true, includeSuperseded: true });

/**
 * 你只对外面的 AI 关上的是哪几条，连它们的旧版本和出处（导出那两处也用这一份）。先只找有没有：绝大多数账号一条都没关。
 * Gedo 分身世界是 Gedo 自己的，不算外面。
 */
export function closedFor(userId, share = Share.DEFAULT_SHARE) {
  if (Share.isWorldShare(share) || !listEpisodes(userId, { ...EVERY_EPISODE, closedOnly: true }).length) return NOTHING_CLOSED;
  return closedOf(listEpisodes(userId, EVERY_EPISODE));
}

/** 一段转述能不能给：拿关上的那几条去比（closed-outside judgeOf）。护照、两种导出、编程工具的记忆文件夹共用。 */
export const judgeClosed = (userId, closed) => judgeOf(closed, {
  classify: classifyDimensions,
  // 外面现在读得到的那几条：它们说过的话，画像里就不用藏
  open: () => listEpisodes(userId, { limit: 1_000_000 })
    .filter((ep) => !closed.ids.has(ep.id) && ep.status !== 'provisional' && ep.tier !== 'cold' && ep.authority !== 'ai_stated'),
});

/**
 * 一段对话里能给外面的那几句：关上的那几条出自的那几轮、挨着它们还在说的，去掉。两种导出、读回自己写的那一段、搜原话共用。
 * @returns {(conversationId: string, messages: object[]) => object[]} 留下的还是原来那几个对象
 */
export function openTurnsOf(userId, closed, judge = judgeClosed(userId, closed)) {
  const messageIds = new Set(rawEntriesForRefs(userId, closedRefsOf(closed)).map((e) => e.message_id).filter(Boolean));
  const fingerprint = (text) => episodeFingerprint('turn', text);
  return (conversationId, messages) => withoutClosedTurns(conversationId, messages, closed, judge, { fingerprint, messageIds });
}

/** 这条连接看得见的标题：是它自己起的，可和关上的那几条撞了词的不给。 */
export function titlesFor(userId, share = Share.DEFAULT_SHARE) {
  const closed = closedFor(userId, share);
  const { nameOk } = judgeClosed(userId, closed);
  return (title) => (title && nameOk(title) ? title : null);
}

/** 没打过标的会不会轮到：只给接了外部 AI 的账号打（share-tags hasConnectedAi）。世界那份等不来标，不能拿「还没打标」压着。 */
const awaitsTag = (share) => !Share.isWorldShare(share);

/**
 * 一条情节按范围怎么出去。敏感类＝打标（memory/share-tags，模型）∪ 关键词现判：任一边说敏感就算——
 * 「给多了比给少了更糟」（§7.3）；没打过标的只有现判那一边，说到身体又说不准的先按「拿不准」不给，打了标再听模型的。
 * 生活 / 工作打过标就用标（模型读了正文，比维度准）。
 */
function episodeVerdict(ep, share, excluded) {
  // 未确认的（provisional，含对话里以此态落库的 normal / 低分件）与冷藏层**永不**出外部 AI 的门
  //（记忆模块优化方案 2026-10 §2 不变量）。此前 provisional 带着标签就放出去了——外部 AI 只该拿到
  // 你确认过、至少自动收下过的；没把握的东西先在你自己这里待着。无条件，不受任何开关影响。
  if (ep?.status === 'provisional' || ep?.tier === 'cold') return { verdict: 'hide', sensitive: [] };
  // agent 笔记（ai_stated，记忆即服务 §3.8 Q10）：是接入的 agent 自己的工作状态，不是你的事——永不出外部 AI 的门
  if (ep?.authority === 'ai_stated') return { verdict: 'hide', sensitive: [] };
  // 你只对外面的 AI 关上的：智伴照样能用，这里一律不给
  if (isClosedOutside(ep) && !Share.isWorldShare(share)) return { verdict: 'hide', sensitive: [] };
  // 世界的范围（Gedo 分身世界）：虚构的不回流——平行人生、推演里的条目，以及从世界带回来的洞察（它们带
  // `parallel_world` 标），都不进世界的快照，免得世界读到自己说过的话再当成你的事（方案 §17.2 第 4 面）。
  if (Share.isWorldShare(share) && (Array.isArray(ep.tags) ? ep.tags : []).some((t) => FICTIONAL_TAGS.includes(t))) {
    return { verdict: 'hide', sensitive: [] };
  }
  const text = String(ep.content_raw || '');
  const tagged = Array.isArray(ep.sensitive) ? ep.sensitive : [];
  const sensitive = [...new Set([...tagged, ...Share.sensitiveOfOwn(text, { untagged: awaitsTag(share) && !Array.isArray(ep.sensitive) })])];
  const dims = Array.isArray(ep.dimensions) ? ep.dimensions : [];
  const context = Share.contextOf({ tagged: ep.context, text, dims });
  const names = Array.isArray(ep.content_struct?.people) ? ep.content_struct.people.join(' ') : '';
  const excludedPerson = Share.mentionsExcluded(excluded, {
    ids: Array.isArray(ep.entity_ids) ? ep.entity_ids : [],
    text: `${text} ${names}`,
  });
  // 「敏感类：给」也只给你确认过的健康 / 财务（Q7）：自动收下的、导入未确认的、外来的降成一句概括
  const confirmed = Share.isConfirmedAuthority(ep.authority);
  return { verdict: Share.verdictOf(share, { context, sensitive, dims, excludedPerson, confirmed }), sensitive };
}

/** 「只给概括」：第一句，不给结构化细节与出处原话。 */
function briefEpisode(gmp) {
  const out = { ...gmp, content_raw: Share.firstSentence(gmp.content_raw) };
  delete out.content_struct;
  delete out.relations;
  if (out.extra) {
    const rest = { ...out.extra };
    delete rest.evidence;
    if (Object.keys(rest).length) out.extra = rest; else delete out.extra;
  }
  return out;
}

/** 从资料里读出来的记忆，带着抄来的那段原文。那份资料后来不给模型看了（source-store 的 closedToAi），这段就不带出去；记忆本身照给。 */
function withoutClosedQuotes(userId, ep) {
  if (!ep.evidence?.some((e) => e?.source_id)) return ep;
  const closed = closedSourcesOf(userId);
  return { ...ep, evidence: ep.evidence.filter((e) => !closed(e?.source_id)) };
}

/**
 * 一条情节出去的样子（检索与预览样本共用：同一道「只给概括」与脱敏，不另起一套给法）。
 * @param {string} userId
 * @param {object} ep
 * @param {{ verdict: string, sensitive: string[] }} v  episodeVerdict 的结果（'hide' 的不该走到这里）
 * @param {(value: any) => any} hide 脱敏（hiderFor）
 * @param {object} closed closedFor 的结果：它的出处里和关上的那几条同一句的，不给
 */
function shapeEpisode(userId, ep, v, share, hide, closed) {
  if (v.verdict === 'summary') {
    // 敏感类「只给一句概括」：一句我们自己写的话，不带原文的任何一个字
    const base = pcpEpisodeToGmpEpisode(ep);
    return {
      id: base.id, type: base.type, created_at: base.created_at,
      content_raw: Share.withheldLine('memory', v.sensitive),
      cite: citeLine(base.created_at),
    };
  }
  let gmp = hide(pcpEpisodeToGmpEpisode(withoutClosedEvidence(withoutClosedQuotes(userId, ep), closed)));
  if (share.detail === 'summary') gmp = briefEpisode(gmp);
  return {
    ...gmp,
    ...(ep.authority ? { authority: ep.authority } : {}),
    ...(ep.status && ep.status !== 'active' ? { status: ep.status } : {}),
    // 1.4：一行可念的来源（AGENT_INFRA §4.4「它第一轮就看见」）。宿主模型引用时会顺手带出，
    // 你在别的 AI 里也看得出「这是 Gedo 记得的、哪天记下的」。只增不改：老客户端忽略它。
    cite: citeLine(gmp.created_at),
  };
}

/**
 * `memory_search` 的实现体（MCP）与 `POST /v1/memory/recall`（REST）共用这一份——同一道范围、脱敏与塑形。
 *
 * @param {string} userId
 * @param {object} opts
 * @param {string} opts.query
 * @param {number} [opts.limit]
 * @param {string} [opts.type]      按情节类型过滤（给了就只剩碎片：原文没有类型）
 * @param {boolean} [opts.redactPii] 缺省 true（与 PAT 的 `redact_pii !== false` 同义）
 * @param {boolean} [opts.marks]    隐去的那一截留 [ADDRESS] 这类记号，不写成话（只有 Gedo 世界要）
 * @param {object} [opts.share]     这条连接的共享范围（shareForKey）；不给＝默认档
 * @param {boolean} [opts.includeSessions] 1.7：再合进**这条连接自己**写进来的会话原话（只认 sourceKey 那条连接的）
 * @param {string|null} [opts.sourceKey]   这条连接的来源键（`pat:<id>` / `oauth:<id>`）
 * @param {string[]|null} [opts.sessionIds] 只在这几段会话里找（对方自己的会话号）
 * @param {string|null} [opts.since]        只要这个时刻之后的（ISO）
 * @param {'gmp'|'answer'} [opts.render]    answer：每条多一个带日期的 content（给答题模型直接读）
 * @param {string|null} [opts.assistantLabel] 会话原话里助手那一方叫什么（连接名）
 * @param {number} [opts.maxLimit]  条数上限（MCP 20；REST 100）
 * @param {number|null} [opts.budget] 体量上限（估算 token）；null＝不按体量收（REST：条数本身有上限）
 * @returns {Promise<object>} 信封：缺省 GMP episodes；带会话时 `gedo/v1#evidence`
 */
export async function searchMemories(userId, {
  query, limit: rawLimit, type, redactPii = true, marks = false, share = Share.DEFAULT_SHARE,
  includeSessions = false, sourceKey = null, sessionIds = null, since = null, render = 'gmp', assistantLabel = null,
  maxLimit = MAX_SEARCH_LIMIT, budget: budgetOpt,
} = {}) {
  const limit = Math.max(1, Math.min(maxLimit, Number(rawLimit) || DEFAULT_SEARCH_LIMIT));
  const evidenceMode = includeSessions === true || render === 'answer';
  const schema = includeSessions === true ? 'gedo/v1#evidence' : 'gmp/v0.2#episodes';

  // 隐私开关：暂停记忆时不检索（与聊天注入同语义），返回空集而非报错。
  if (isMemoryPaused(userId)) {
    return { schema, count: 0, items: [], notice: 'memory_paused_by_owner' };
  }

  // 共享范围先于排序：挡下的不占名额（不然「只给工作」会把一页结果全让给被挡的生活条目，对方拿到的是空页）。
  const excluded = excludedPeopleFor(userId, share);
  const closed = closedFor(userId, share);
  const verdicts = new Map();
  const sinceMs = since ? Date.parse(since) : NaN;
  const afterSince = (x) => !Number.isFinite(sinceMs) || (Date.parse(x?.created_at || '') || 0) >= sinceMs;
  const visible = (ep) => {
    if (!verdicts.has(ep.id)) verdicts.set(ep.id, episodeVerdict(ep, share, excluded));
    return verdicts.get(ep.id).verdict !== 'hide' && afterSince(ep);
  };

  // 1.7：这条连接自己写进来的会话（谁写的谁读回，记忆即服务 §4.2）。原文路只在这几段里找、每一轮再过一次范围；
  // Gedo 自己的对话与别的连接写的，一个字都进不来（recall 的 rawScope 在排序之前收口）
  let sessions = null;
  if (includeSessions === true && sourceKey) {
    const want = Array.isArray(sessionIds) && sessionIds.length ? new Set(sessionIds.map(String)) : null;
    const convs = store.listExternalSessions(userId, { sourceKey }).filter((c) => !want || want.has(c.external_session_id));
    if (convs.length) sessions = new Map(convs.map((c) => [c.id, c]));
  }
  // 关上的那几条出自的那几轮、挨着还在说它的，也不给：只有它们待过的那几段要翻
  const closedTurns = new Set();
  if (sessions && closed.eps.length) {
    const openTurns = openTurnsOf(userId, closed);
    for (const id of new Set(closedRefsOf(closed).map((r) => r.conversation_id))) {
      if (!sessions.has(id)) continue;
      const messages = store.getConversationMessages(id) || [];
      const kept = new Set(openTurns(id, messages).map((m) => m.id));
      for (const e of listRawEntries(userId, { conversationId: id })) if (!kept.has(e.message_id)) closedTurns.add(e.id);
    }
  }
  const rawScope = sessions ? {
    allowConversation: (id) => sessions.has(id),
    visible: (item) => afterSince(item) && !(item.entry_ids || [item.id]).some((id) => closedTurns.has(id)) && !quotesClosed(closed, item.content_raw)
      && turnVerdict(item.content_raw, share, excluded) === 'show',
  } : null;

  // 检索链与你自己的 AI 共用一条（memory/recall.mjs）：keyword + vector → RRF → TSS + 整串保底。
  const finalEps = await recallEpisodes(userId, query, {
    limit, type, visible, routes: rawScope ? ['episodes', 'raw'] : ['episodes'], ...(rawScope ? { rawScope } : {}),
  });

  // 1.1：每条带上信任面两个字段。此前外部 agent 拿到的是一堆无差别的「记忆」，
  // 分不出哪条是用户亲笔、哪条只是别的模型的推断——于是只能一视同仁地全信。
  // authority 缺失的存量行原样留空：**不猜**，猜错比不说更糟。
  const hide = hiderFor(userId, redactPii, marks);
  const items = finalEps.map((ep) => {
    if (ep.kind === 'raw') return shapeSessionTurn(ep, { hide, assistantLabel, conv: sessions?.get(ep.conversation_id) });
    const shaped = shapeEpisode(userId, ep, verdicts.get(ep.id) || episodeVerdict(ep, share, excluded), share, hide, closed);
    if (!evidenceMode) return shaped;
    return {
      ...shaped,
      kind: 'memory',
      ...(scoreOf(ep) !== null ? { score: scoreOf(ep) } : {}),
      ...(render === 'answer' ? { content: `[${answerDate(eventDateOf(ep) || shaped.created_at)}] ${shaped.content_raw}` } : {}),
    };
  });
  const budget = budgetOpt === null ? null : (Number.isFinite(budgetOpt) ? budgetOpt : Math.max(SEARCH_TOKEN_BUDGET, limit * SEARCH_TOKENS_PER_ITEM));
  const fitted = budget === null ? items : fitToBudget(items, budget);
  const omitted = items.length - fitted.length;
  return {
    schema,
    count: fitted.length,
    authority_order: includeSessions === true ? [...AUTHORITY_ORDER_WITH_SESSIONS] : [...AUTHORITY_ORDER],
    items: fitted,
    ...(includeSessions === true ? { sessions: sessions ? sessions.size : 0 } : {}),
    // `notice` 是信封里既有的字段（暂停记忆时也用它），不是新字段，契约版本不动。
    // 只说「体量收掉了几条」——共享范围挡下的**不说**（说了就泄露了它们存在）。
    ...(omitted > 0 ? { notice: `size_budget: ${omitted} more matching memories were left out to keep this result short; narrow the query or filter by type to see them` } : {}),
  };
}

// ── 会话原话的读回（记忆即服务 §4，契约 1.7）─────────────────────────────────────

const DOW = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
/** 答题模型念的时刻：`2026-05-08 (Fri) 10:00`（UTC）。读不出就原样。 */
export function answerDate(iso) {
  const t = Date.parse(String(iso || ''));
  if (!Number.isFinite(t)) return String(iso || '').slice(0, 16) || 'unknown date';
  const d = new Date(t);
  const p = (n) => String(n).padStart(2, '0');
  return `${d.getUTCFullYear()}-${p(d.getUTCMonth() + 1)}-${p(d.getUTCDate())} (${DOW[d.getUTCDay()]}) ${p(d.getUTCHours())}:${p(d.getUTCMinutes())}`;
}

/** 碎片「说的是哪天的事」：有发生时间就用它的起点（「下周二去东京」写的是下周二），没有用记下的时刻。 */
function eventDateOf(ep) {
  const start = ep?.event_time?.start || ep?.event_time?.date || null;
  return start && Number.isFinite(Date.parse(start)) ? start : null;
}

/** 排名分（校准档的 rank_score，否则 TSS）；4 位小数。 */
function scoreOf(item) {
  const v = typeof item?.rank_score === 'number' ? item.rank_score : typeof item?.tss === 'number' ? item.tss : null;
  return v === null ? null : Math.round(v * 10000) / 10000;
}

/**
 * 一轮原话按这条连接的范围给不给：比碎片更严——敏感类（除非主人对这条连接选了「给」）、点名的人、范围外的生活 / 工作
 * 一律不给（不给「概括」那一行：原话没有可以安全转述的那一句，说「有一条」就泄露了它存在）；连接设了「只给概括」的一轮原话都不给。
 * 「给」的健康 / 财务不再要求「确认过」（Q7 那条防的是把模型的推断当事实交出去）：这是这条连接自己写下的原话，没有推断。
 */
function turnVerdict(text, share, excluded) {
  const s = share || Share.DEFAULT_SHARE;
  if (s.detail === 'summary') return 'hide';
  const t = String(text || '');
  const v = Share.verdictOf(s, {
    context: Share.contextOf({ tagged: null, text: t, dims: [] }),
    sensitive: Share.sensitiveOfOwn(t),
    dims: [],
    excludedPerson: Share.mentionsExcluded(excluded, { ids: [], text: t }),
    confirmed: true,
  });
  return v === 'show' ? 'show' : 'hide';
}

/** 原话里助手那一方的标签换成连接名（真人对方已经是他的名字，不动）。 */
function relabel(text, label) {
  if (!label) return String(text || '');
  return String(text || '').replace(/^Assistant(?= \(part |:)/gm, label.replace(/[:\n]/g, ' ').slice(0, 40));
}

/** 原文路的一问一答 → 给外部读者的一条（kind session_turn）。 */
function shapeSessionTurn(item, { hide, assistantLabel, conv }) {
  const label = assistantLabel || conv?.label || null;
  const body = hide(relabel(item.content_raw, label));
  return {
    id: item.id,
    kind: 'session_turn',
    content: `[${answerDate(item.created_at)}] ${body}`,
    created_at: item.created_at || null,
    session_id: conv?.external_session_id || null,
    authority: 'transcript',
    ...(scoreOf(item) !== null ? { score: scoreOf(item) } : {}),
    cite: item.created_at ? `From a conversation you saved to Gedo on ${String(item.created_at).slice(0, 10)}` : 'From a conversation you saved to Gedo',
  };
}

/**
 * 读回这条连接自己写进来的一段会话（`GET /v1/memory/sessions/:id/messages`）：逐轮过范围与原文账本
 * （来源记忆被忘掉 / 标 AI 不可见 / 只对外面的 AI 关上的那几轮藏掉），按连接的脱敏。别的连接的、Gedo 自己的对话：null。
 * @returns {{ session_id, title, turns: Array<{ at, user, reply, speaker? }>, withheld?: boolean } | null}
 */
export function readOwnSession(userId, sourceKey, sessionId, { redactPii = true, share = Share.DEFAULT_SHARE, assistantLabel = null, limit = 200 } = {}) {
  if (!sourceKey) return null;
  const conv = store.listExternalSessions(userId, { sourceKey }).find((c) => c.external_session_id === sessionId);
  if (!conv) return null;
  const title = titlesFor(userId, share)(conv.title);
  if (isMemoryPaused(userId)) return { session_id: sessionId, title, turns: [], notice: 'memory_paused_by_owner' };
  const excluded = excludedPeopleFor(userId, share);
  const hidden = hiddenRawIndex(userId);
  const hide = hiderFor(userId, redactPii);
  const all = store.getConversationMessages(conv.id) || [];
  const msgs = openTurnsOf(userId, closedFor(userId, share))(conv.id, all);
  const turns = [];
  let cur = null;
  const flush = () => { if (cur) turns.push(cur); cur = null; };
  for (const m of msgs) {
    if (m.role === 'user') { flush(); cur = { user: m, replies: [] }; } else if (cur) cur.replies.push(m); else { cur = { user: null, replies: [m] }; }
  }
  flush();
  let withheld = msgs.length < all.length;
  const out = [];
  for (const t of turns) {
    const userText = t.user ? String(t.user.content || '') : '';
    const replyText = t.replies.map((m) => String(m.content || '')).join('\n\n');
    const probe = {
      conversation_id: conv.id,
      turn_id: t.user?.id || null,
      src_hash: userText.trim() ? episodeFingerprint('turn', userText.trim()) : null,
    };
    const batchRef = { conversation_id: conv.id, turn_id: t.user?.metadata?.request_id ? `session:${t.user.metadata.request_id}` : null };
    if (isRawEntryHidden(hidden, probe) || isRawEntryHidden(hidden, batchRef) || turnVerdict(`${userText}\n${replyText}`, share, excluded) !== 'show') {
      withheld = true;
      continue;
    }
    const speaker = t.replies.find((m) => m.metadata?.speaker)?.metadata?.speaker || null;
    out.push({
      at: (t.user || t.replies[0])?.created_at || null,
      ...(t.user ? { user: hide(userText) } : {}),
      ...(replyText ? { reply: hide(replyText) } : {}),
      ...(speaker ? { speaker } : (replyText && assistantLabel ? { speaker: assistantLabel } : {})),
    });
    if (out.length >= limit) break;
  }
  // 说「有几轮没给」就泄露了它们存在：只说有没有
  return { session_id: sessionId, title, turns: out, ...(withheld ? { notice: 'some_turns_not_shared' } : {}) };
}

/**
 * 护照预览「我看得见什么」没给查询词时的样本：最近的几条，过**同一道**范围、概括与脱敏（shapeEpisode）。
 * 此前用一个中性词（「最近」）去检索取样：没有向量服务、或你的记忆不是中文时，样本就是空的。
 */
export function recentMemories(userId, { limit = 10, redactPii = true, marks = false, share = Share.DEFAULT_SHARE } = {}) {
  if (isMemoryPaused(userId)) {
    return { schema: 'gmp/v0.2#episodes', count: 0, items: [], notice: 'memory_paused_by_owner' };
  }
  const excluded = excludedPeopleFor(userId, share);
  const closed = closedFor(userId, share);
  const hide = hiderFor(userId, redactPii, marks);
  const items = [];
  const recent = [...(listEpisodes(userId, { limit: 500 }) || [])]
    .sort((a, b) => String(b.created_at || '').localeCompare(String(a.created_at || '')));
  for (const ep of recent) {
    const v = episodeVerdict(ep, share, excluded);
    if (v.verdict === 'hide') continue;
    items.push(shapeEpisode(userId, ep, v, share, hide, closed));
    if (items.length >= limit) break;
  }
  return { schema: 'gmp/v0.2#episodes', count: items.length, authority_order: [...AUTHORITY_ORDER], items };
}

/**
 * 这几条情节在这份范围下还给不给（Gedo 分身世界每一步前复核手上那 ≤ 8 条，方案 §17.2 第 4 面）。
 * 「不让 AI 碰」、取代掉的、删掉的都不在 listEpisodes 的缺省结果里，所以它们自然落在集合外。
 * @returns {Set<string>} 还给的那几条的 id
 */
export function visibleEpisodeIds(userId, ids, share = Share.DEFAULT_SHARE) {
  const out = new Set();
  if (isMemoryPaused(userId)) return out;
  const want = new Set(ids);
  if (!want.size) return out;
  const excluded = excludedPeopleFor(userId, share);
  for (const ep of listEpisodes(userId, { limit: 100000 }) || []) {
    if (want.has(ep.id) && episodeVerdict(ep, share, excluded).verdict !== 'hide') out.add(ep.id);
  }
  return out;
}

/**
 * 按这份范围数一数（护照预览的那几个数）：它能读到几条、几条在它的范围外、几条你只对外面的 AI 关上了。
 * 「不让 AI 碰」的另算（调用方数）。只给护照页用——**不给外部 AI**（对它说「有几条没给你」就泄露了它们存在）。
 */
export function countShared(userId, share = Share.DEFAULT_SHARE) {
  const excluded = excludedPeopleFor(userId, share);
  let visible = 0;
  let withheld = 0;
  for (const ep of listEpisodes(userId, { limit: 100000 }) || []) {
    if (isClosedOutside(ep) && !Share.isWorldShare(share)) continue;
    if (episodeVerdict(ep, share, excluded).verdict === 'hide') withheld += 1;
    else visible += 1;
  }
  return { visible, withheld, closed: closedCount(closedFor(userId, share)) };
}

// ── 画像按范围收窄 ────────────────────────────────────────────────────────────

/** 画像一段字的敏感类：字（关键词）∪ 它所在的维度（健康 / 财务维整维算，画像从不打标）。 */
/** 模型打过的标（memory/profile-share-tags.mjs）：没打过的文字回空数组，照旧只凭关键词。 */
const NO_TAGS = () => [];
const profileSensitive = (text, dims = [], tagOf = NO_TAGS) => [...new Set([
  ...Share.sensitiveOfOwn(text), ...Share.sensitiveOfDims(dims), ...tagOf(text),
])];

/** 一段画像文字按范围：'show' 原样、'summary' 换成一句、'hide' 拿掉。上下文认不出时按「混合」处理。 */
function textVerdict(share, excluded, text, dims = [], tagOf = NO_TAGS) {
  const sensitive = profileSensitive(text, dims, tagOf);
  const context = Share.contextOf({ text, dims });
  const excludedPerson = Share.mentionsExcluded(excluded, { text });
  return { verdict: Share.verdictOf(share, { context, sensitive, dims, excludedPerson }), sensitive };
}

/** 不分生活工作的一段（价值观、性格特质、北极星）：只看敏感类与点名的人。 */
function generalVerdict(share, excluded, text, tagOf = NO_TAGS) {
  return Share.verdictOf({ ...share, context: 'all' }, {
    context: null,
    sensitive: [...new Set([...Share.sensitiveOfOwn(text), ...tagOf(text)])],
    excludedPerson: Share.mentionsExcluded(excluded, { text }),
  });
}

const keepText = (share, excluded, list, tagOf = NO_TAGS) => (Array.isArray(list)
  ? list.filter((t) => generalVerdict(share, excluded, t, tagOf) === 'show')
  : list);

const headOf = (t) => String(t || '').replace(/\s+/g, ' ').trim().slice(0, 120);

/**
 * 生活偏好（`identity.extra.life_preferences`，G18）按范围。它本来就是给 AI 用的（按预算带挑住宿、按忌口排菜），
 * 所以照给，只拿掉范围不让给的：
 *   · 受控值本身是敏感类的（过敏 / 轮椅 / 走不了太多 / 清真 / 洁食，Share.sensitiveOfPreference）：
 *     不给＝整项拿掉；只给概括＝只给受控值、不给原话（「有过敏」就是那一句概括，过敏原只写在原话里）；给＝原样。
 *     健康类的值也跟着勾掉的健康维走。
 *   · 原话与底线是你自己的话，跟画像别的字一样现判敏感类、看点名的人：原话给不出去就拿掉原话（受控值照给）；
 *     底线那一行给不出去整条拿掉，只是原话给不出去就只拿掉原话。
 * 全拿光了返回 null。
 */
function shapeLifePreferences(prefs, share, excluded, tagOf = NO_TAGS) {
  const textOk = (t) => !t || generalVerdict(share, excluded, t, tagOf) === 'show';
  const withoutQuote = (e) => {
    const rest = { ...e };
    delete rest.quote;
    return rest;
  };
  const out = {};
  for (const [key, e] of Object.entries(prefs || {})) {
    if (key === 'never') {
      const lines = (Array.isArray(e) ? e : [])
        .filter((x) => textOk(x?.value))
        .map((x) => (textOk(x.quote) ? x : withoutQuote(x)));
      if (lines.length) out.never = lines;
      continue;
    }
    if (!e || typeof e !== 'object') continue;
    const sensitive = Share.sensitiveOfPreference(key, e.value);
    const dims = Object.keys(Share.SENSITIVE_DIMS).filter((d) => sensitive.includes(Share.SENSITIVE_DIMS[d]));
    const v = Share.verdictOf({ ...share, context: 'all' }, { context: null, sensitive, dims });
    if (v === 'hide') continue;
    out[key] = v === 'show' && textOk(e.quote) ? e : withoutQuote(e);
  }
  return Object.keys(out).length ? out : null;
}

/**
 * 里程碑与失败教训是**照抄情节原文**的（consolidation：`event` / `lesson`＝那条情节 content_raw 的前 200 字）。
 * 那条情节有模型打的敏感标、有「不让 AI 碰」、可能只对外面的 AI 关上了；抄件只凭字判，就绕过了这几道。按开头认回原情节：
 * 同开头的情节里有一条给不出去（不是 'show'，或不让 AI 碰），抄件也不给。认不出原情节的照旧只凭字判。
 * 情节到用时才读（画像里没有这两类就不读）。
 */
function sourceGate(userId, share, excluded, closed) {
  let okByHead = null;
  return (text) => {
    const head = headOf(text);
    if (!head) return true;
    if (!okByHead) {
      okByHead = new Map();
      let eps = [];
      try { eps = listEpisodes(userId, { limit: 100000, includeExcluded: true, includeSuperseded: true }) || []; } catch { eps = []; }
      for (const ep of eps) {
        const h = headOf(ep.content_raw);
        if (!h) continue;
        const ok = ep.ai_excluded !== true && !closed.ids.has(ep.id) && episodeVerdict(ep, share, excluded).verdict === 'show';
        okByHead.set(h, (okByHead.get(h) ?? true) && ok);
      }
    }
    return okByHead.get(head) ?? true;
  };
}

/**
 * 画像按范围收窄（identity + semantic 两份，GMP 形状不变：八维的键都在，看不到的维是空对象）。
 *   · 只给工作：画像只留事业与成长两维、身份里的职业与专长；生活偏好、人际关系拿掉；
 *   · 只给生活：拿掉事业维、职业、专长、工作上的人际关系；
 *   · 勾掉的维度空掉；点名的人从人际关系里拿掉，提到他们的段落也拿掉；
 *   · 敏感类：不给＝那一段拿掉；只给概括＝换成一句；给＝原样。健康 / 财务两维整维算敏感（字认不出也算），
 *     带这两维的跨维模式与里程碑同样；照抄情节的里程碑与失败教训跟着原情节走（sourceGate）；
 *   · 长期小结是拿八维小结与里程碑写的：其中有一段没给出去，小结整段不给（转述关键词认不出）；
 *   · 生活偏好：敏感的受控值按档、原话与底线现判（shapeLifePreferences）。
 * 画像本身就是概括，「原话 / 概括」这一档不动它。
 */
function shapeProfile(identity, semantic, share, excluded, sourceOk = () => true, tagOf = NO_TAGS) {
  const s = share;
  const id = { ...identity };
  const sem = { ...semantic };
  const hiddenDims = new Set(s.exclude_dims);
  if (s.context === 'work') for (const d of LIFE_DIMENSIONS) if (!Share.WORK_DIMS.includes(d)) hiddenDims.add(d);
  if (s.context === 'life') hiddenDims.add('career');

  // ── identity
  if (s.context === 'life') { delete id.profession; delete id.expertise; }
  if (id.extra?.life_preferences) {
    const rest = { ...id.extra };
    const prefs = s.context === 'work' ? null : shapeLifePreferences(rest.life_preferences, s, excluded, tagOf);
    if (prefs) rest.life_preferences = prefs; else delete rest.life_preferences;
    if (Object.keys(rest).length) id.extra = rest; else delete id.extra;
  }
  const relOk = (r) => {
    if (Share.mentionsExcluded(excluded, { text: r?.name })) return false;
    // 重要的人要是人（G11）：存量画像里模型写进去的公司、学校、产品，对外不当人给（只看词，不查卡）
    if (isNonPersonRelationship(r)) return false;
    const work = Share.looksLikeWork(r?.role);
    if (s.context === 'work') return work;
    if (s.context === 'life') return !work;
    return true;
  };
  if (Array.isArray(id.key_relationships)) {
    id.key_relationships = id.key_relationships.filter(relOk);
    if (!id.key_relationships.length) delete id.key_relationships;
  }
  if (id.values) {
    const v = { ...id.values };
    v.top_priorities = keepText(s, excluded, v.top_priorities, tagOf);
    v.non_negotiables = keepText(s, excluded, v.non_negotiables, tagOf);
    for (const k of ['top_priorities', 'non_negotiables']) if (Array.isArray(v[k]) && !v[k].length) delete v[k];
    if (Object.keys(v).length) id.values = v; else delete id.values;
  }
  if (id.north_star && generalVerdict(s, excluded, id.north_star, tagOf) !== 'show') delete id.north_star;
  if (Array.isArray(id.traits)) {
    id.traits = keepText(s, excluded, id.traits, tagOf);
    if (!id.traits.length) delete id.traits;
  }

  // ── semantic：八维
  let withheldInput = false; // 长期小结的原料（八维小结、里程碑）有没给出去的
  if (sem.dimensions) {
    const dims = {};
    for (const [dim, body] of Object.entries(sem.dimensions)) {
      if (!body || !Object.keys(body).length) { dims[dim] = {}; continue; }
      if (hiddenDims.has(dim)) { dims[dim] = {}; withheldInput = true; continue; }
      const parts = [body.summary, body.recent_insight, ...(body.patterns || []), ...(body.key_traits || []), ...(body.skills || [])]
        .filter(Boolean);
      const all = parts.join('\n');
      // 模型标按片段记（整合改写的句子是一段一段的），并起来
      const sensitive = [...new Set([...profileSensitive(all, [dim]), ...parts.flatMap((t) => tagOf(t))])];
      // 维度已经决定了生活 / 工作，这里只看敏感类与点名的人
      const v = Share.verdictOf({ ...s, context: 'all', exclude_dims: [] }, {
        context: null,
        sensitive,
        dims: [dim],
        excludedPerson: Share.mentionsExcluded(excluded, { text: all }),
      });
      if (v === 'hide') dims[dim] = {};
      else if (v === 'summary') dims[dim] = { summary: Share.withheldLine('note', sensitive) };
      else dims[dim] = body;
      if (v !== 'show') withheldInput = true;
    }
    sem.dimensions = dims;
  }
  // 带维度的条目：任一维被藏就不给；不带维度的按字判
  const dimItemOk = (text, dims) => {
    const d = Array.isArray(dims) ? dims : [];
    if (d.some((x) => hiddenDims.has(x))) return false;
    return textVerdict(s, excluded, text, d, tagOf).verdict === 'show';
  };
  if (Array.isArray(sem.cross_dimension_patterns)) {
    sem.cross_dimension_patterns = sem.cross_dimension_patterns.filter((p) => dimItemOk(p.pattern, p.dimensions));
    if (!sem.cross_dimension_patterns.length) delete sem.cross_dimension_patterns;
  }
  if (Array.isArray(sem.milestone_events)) {
    const before = sem.milestone_events.length;
    sem.milestone_events = sem.milestone_events.filter((m) => dimItemOk(m.event, m.dimensions) && sourceOk(m.event));
    if (sem.milestone_events.length < before) withheldInput = true;
    if (!sem.milestone_events.length) delete sem.milestone_events;
  }
  if (Array.isArray(sem.failure_learnings)) {
    sem.failure_learnings = sem.failure_learnings.filter((f) => textVerdict(s, excluded, `${f.lesson} ${f.context || ''}`, [], tagOf).verdict === 'show'
      && sourceOk(f.lesson) && sourceOk(f.context));
    if (!sem.failure_learnings.length) delete sem.failure_learnings;
  }
  if (Array.isArray(sem.relationship_map)) {
    sem.relationship_map = sem.relationship_map.filter(relOk);
    if (!sem.relationship_map.length) delete sem.relationship_map;
  }
  // 长期小结什么都写：只给工作 / 只给生活时拆不开，整段不给；它的原料（八维小结、里程碑）有一段没给出去的，
  // 转述里就可能带着它（「膝伤后放慢了跑量」认不出是健康）——也整段不给；其余按敏感类与点名的人判
  if (Array.isArray(sem.long_term_summaries)) {
    sem.long_term_summaries = s.context === 'all' && !withheldInput
      ? sem.long_term_summaries.filter((x) => textVerdict(s, excluded, x.summary, [], tagOf).verdict === 'show')
      : [];
    if (!sem.long_term_summaries.length) delete sem.long_term_summaries;
  }
  return { identity: id, semantic: sem };
}

/**
 * `profile_get` 的实现体。
 *
 * ⚠ 画像**不受 `pause_memory` 影响**，与情节层不同。这是既有行为（暂停开关管的是
 * 「不再回忆也不再学习新对话」，不是「把画像藏起来」），在这里显式写一句，是因为
 * 预览页会把两者摆在一起，读代码的人很容易以为漏了一道判断。
 *
 * 生活偏好（`identity.extra.life_preferences`，契约 1.3）住在画像上，跟画像走同一条规矩（shapeLifePreferences）。
 * 原话与底线照常过脱敏；来源记录 id 不过（见 REDACT_SKIP_KEYS）。共享范围先收窄再脱敏。
 */
export function readProfile(userId, { redactPii = true, marks = false, share = Share.DEFAULT_SHARE, wakeUp = false } = {}) {
  const profile = getProfile(userId) || {};
  const excluded = excludedPeopleFor(userId, share);
  const closed = closedFor(userId, share);
  const shaped = withoutClosedInProfile(shapeProfile(
    pcpProfileToGmpIdentity(profile),
    pcpProfileToGmpSemantic(profile),
    share,
    excluded,
    sourceGate(userId, share, excluded, closed),
    profileTagLookup(userId, { awaitsTag: awaitsTag(share) }),
  ), closed, judgeClosed(userId, closed));
  const hide = hiderFor(userId, redactPii, marks);
  const identity = hide(shaped.identity);
  return {
    schema: 'gmp/v0.2#identity+semantic',
    identity,
    semantic: hide(shaped.semantic),
    // 1.6：开场摘要（只有要的调用方才算：导出 / 扩展那几处不用）
    ...(wakeUp ? { wake_up: buildWakeUp(userId, identity, { share, excluded, hide, closed }) } : {}),
  };
}

/** 分身对访客说的那几样，从画像原件里取（分身自己再按「谁能知道」筛）。只对外面的 AI 关上过东西的，那几格可能少一点。 */
export function visitorProfile(userId) {
  const closed = closedFor(userId);
  return withoutClosedForVisitors(getProfile(userId), closed, judgeClosed(userId, closed));
}

// ── 开场摘要（MEMPALACE_COMPARISON_2026-10 §4 第 8 条，契约 1.6）────────────────────────────
// MemPalace 常驻上下文 600–900 token；外部 agent 开场调一次 profile_get，拿到的是整份画像（八维 + 小结），
// 却没有一条记忆。这里给一段「醒来就够用」的短文：核心身份几行 + 几条最经久的记忆，约 600 token 以内。
// **不另开一道门**：身份行读的是上面已经按范围收窄、已经脱敏的那份 identity；记忆逐条过 memory_search 的
// 同一道判定（episodeVerdict）与塑形 / 脱敏（shapeEpisode）。「只给概括」的那类不进开场——一句
// 「有一条健康相关的记忆」占名额又不带信息。暂停记忆时只有身份行（与情节层同语义；画像本来不受暂停影响）。

/** 开场摘要的体量上限（保守估：中日文一字 1.5 token、其余四字符一 token，比 estimateTokens 严）。 */
export const WAKE_UP_TOKEN_BUDGET = 600;
const WAKE_UP_MAX_MEMORIES = 8;
// 经久的类型：人设 / 要紧事 / 里程碑 / 关键事件 / 决定 / 关系 / 教训。日期提醒是一次性的，不进开场
const WAKE_UP_TYPES = new Set(['personal_trait', 'important_info', 'milestone', 'key_event', 'decision', 'relationship_event', 'failure_learning']);
const WAKE_UP_AUTHORITY_BONUS = { user_authored: 0.2, user_confirmed: 0.15, auto_saved: 0, external: -0.1, provisional: -0.2 };

function wakeUpTokens(text) {
  let n = 0;
  for (const ch of String(text || '')) n += /[\u3000-\u30ff\u3400-\u9fff\uff00-\uffef\uac00-\ud7af]/.test(ch) ? 1.5 : 0.25;
  return Math.ceil(n);
}
const clipLine = (s, n) => {
  const t = String(s ?? '').replace(/\s+/g, ' ').trim();
  return t.length > n ? `${t.slice(0, n - 1)}…` : t;
};

/** 哪条记忆最经久：重要度 + 谁说的（你亲笔 / 你确认过的在前）+ 一点被用到的次数；同分新的在前。 */
function durableScore(ep) {
  const impact = typeof ep.impact_score === 'number' ? ep.impact_score : 0.5;
  const bonus = WAKE_UP_AUTHORITY_BONUS[ep.authority] ?? 0;
  return impact + bonus + Math.min(0.1, (ep.usage_count || 0) / 50);
}

function wakeUpIdentityLines(id = {}) {
  const lines = [];
  const head = [id.name, id.profession].filter(Boolean).join(' · ');
  if (head) lines.push(`Who: ${clipLine(head, 160)}`);
  if (id.north_star) lines.push(`North star: ${clipLine(id.north_star, 200)}`);
  if (id.values?.top_priorities?.length) lines.push(`Priorities: ${clipLine(id.values.top_priorities.slice(0, 5).join('; '), 220)}`);
  if (id.values?.non_negotiables?.length) lines.push(`Non-negotiables: ${clipLine(id.values.non_negotiables.slice(0, 5).join('; '), 220)}`);
  if (id.traits?.length) lines.push(`Traits: ${clipLine(id.traits.slice(0, 6).join(', '), 160)}`);
  const comm = [
    id.communication?.preferred_tone ? `tone ${id.communication.preferred_tone}` : null,
    id.communication?.languages?.length ? `languages ${id.communication.languages.join(', ')}` : null,
  ].filter(Boolean);
  if (comm.length) lines.push(`Communication: ${comm.join(' · ')}`);
  const prefs = id.extra?.life_preferences;
  if (prefs) {
    const bits = [];
    for (const [k, e] of Object.entries(prefs)) {
      if (k === 'never') {
        const vs = (Array.isArray(e) ? e : []).map((x) => x?.value).filter(Boolean).slice(0, 5);
        if (vs.length) bits.push(`never again: ${vs.join(', ')}`);
      } else if (e?.value) bits.push(`${k}: ${e.value}`);
    }
    if (bits.length) lines.push(`Life preferences: ${clipLine(bits.join('; '), 240)}`);
  }
  if (id.key_relationships?.length) {
    lines.push(`People: ${clipLine(id.key_relationships.slice(0, 6).map((r) => `${r.name} (${r.role})`).join('; '), 200)}`);
  }
  if (id.expertise?.domains?.length) lines.push(`Expertise: ${clipLine(id.expertise.domains.slice(0, 5).map((d) => d.domain).join(', '), 160)}`);
  return lines;
}

/**
 * @param {string} userId
 * @param {object} identity 已按范围收窄、已脱敏的 identity（readProfile 给出去的那份）
 * @returns {{ budget_tokens: number, tokens: number, text: string, memory_ids: string[] }}
 */
function buildWakeUp(userId, identity, { share, excluded, hide, closed }) {
  const lines = wakeUpIdentityLines(identity);
  while (lines.length && wakeUpTokens(lines.join('\n')) > WAKE_UP_TOKEN_BUDGET) lines.pop();
  const memoryIds = [];
  if (!isMemoryPaused(userId)) {
    const candidates = (listEpisodes(userId, { limit: 500 }) || [])
      .filter((ep) => WAKE_UP_TYPES.has(ep.type))
      .sort((a, b) => durableScore(b) - durableScore(a) || String(b.created_at || '').localeCompare(String(a.created_at || '')));
    const memLines = [];
    for (const ep of candidates) {
      if (memLines.length >= WAKE_UP_MAX_MEMORIES) break;
      const v = episodeVerdict(ep, share, excluded);
      if (v.verdict !== 'show') continue;
      const shaped = shapeEpisode(userId, ep, v, share, hide, closed);
      const day = String(shaped.created_at || '').slice(0, 10);
      const line = `- ${day ? `(${day}) ` : ''}${clipLine(shaped.content_raw, 200)}`;
      const next = [...lines, 'Key memories:', ...memLines, line].join('\n');
      if (wakeUpTokens(next) > WAKE_UP_TOKEN_BUDGET) break;
      memLines.push(line);
      memoryIds.push(shaped.id);
    }
    if (memLines.length) lines.push('Key memories:', ...memLines);
  }
  const text = lines.join('\n');
  return { budget_tokens: WAKE_UP_TOKEN_BUDGET, tokens: wakeUpTokens(text), text, memory_ids: memoryIds };
}

// ── 目标与今天的待办（此前不过滤、不脱敏、不看「不让 AI 碰」——§7.1）────────────────

/** 一条目标 / 待办按范围怎么出去：标题现判敏感类，生活 / 工作看它自己的标、它所在的维度。 */
function planItemVerdict(share, excluded, { title, context, dims }) {
  const sensitive = Share.sensitiveOfOwn(title); // 目标和待办从不打标：只有字面这一边
  const ctx = Share.contextOf({ tagged: context, text: title, dims });
  const excludedPerson = Share.mentionsExcluded(excluded, { text: title });
  return { verdict: Share.verdictOf(share, { context: ctx, sensitive, dims, excludedPerson }), sensitive };
}

/** `goals_list` 的实现体（形状与此前一致）。 */
export function listGoalsShared(userId, { status, share = Share.DEFAULT_SHARE, redactPii = true, marks = false } = {}) {
  const excluded = excludedPeopleFor(userId, share);
  const hide = hiderFor(userId, redactPii, marks);
  let goals = (store.listGoals(userId) || []).filter((g) => g.ai_excluded !== true);
  if (status) goals = goals.filter((g) => g.status === String(status));
  const out = [];
  for (const g of goals) {
    const dims = g.life_wheel_dimension ? [g.life_wheel_dimension] : [];
    const v = planItemVerdict(share, excluded, { title: g.title, context: g.context, dims });
    if (v.verdict === 'hide') continue;
    out.push({
      id: g.id,
      title: v.verdict === 'summary' ? Share.withheldLine('goal', v.sensitive) : hide(String(g.title || '')),
      status: g.status,
      dimension: g.life_wheel_dimension,
      progress: g.progress || 0,
      // 目标的期限字段是 end_date（待办才叫 due_date）；对外这一格的名字不变
      due_date: g.end_date || null,
    });
    if (out.length >= 50) break;
  }
  return { count: out.length, goals: out };
}

/** `tasks_today` 的实现体（形状与此前一致）。挂在目标下的待办跟着目标走：目标藏了，它也藏。 */
export function listTodayTasksShared(userId, { share = Share.DEFAULT_SHARE, redactPii = true } = {}) {
  const excluded = excludedPeopleFor(userId, share);
  const hide = hiderFor(userId, redactPii);
  const goals = new Map((store.listGoals(userId) || []).map((g) => [g.id, g]));
  const out = [];
  for (const t of store.listTodayTasks(userId) || []) {
    const goal = t.goal_id ? goals.get(t.goal_id) : null;
    if (goal?.ai_excluded === true) continue;
    const dims = goal?.life_wheel_dimension ? [goal.life_wheel_dimension] : [];
    const v = planItemVerdict(share, excluded, { title: t.title, context: t.metadata?.context || goal?.context, dims });
    if (v.verdict === 'hide') continue;
    if (goal && planItemVerdict(share, excluded, { title: goal.title, context: goal.context, dims }).verdict === 'hide') continue;
    out.push({
      id: t.id,
      title: v.verdict === 'summary' ? Share.withheldLine('to-do', v.sensitive) : hide(String(t.title || '')),
      status: t.status,
      priority: t.priority,
      due_date: t.due_date || null,
    });
  }
  return { count: out.length, tasks: out };
}
