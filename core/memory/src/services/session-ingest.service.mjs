// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (c) 2026 GEDO PTE. LTD.
/**
 * 外部会话写入（记忆即服务方案 §3）：别的 AI 把它和你的整段对话交给 Gedo——`POST /v1/memory/sessions`。
 *
 * 一批 = 一段会话里的若干条消息（≤ 50 条）。到达时同步做三件事：认出连接与会话、把消息落成对话行（收调用方的 id 与
 * 事件时刻，重发跳过）、记一行批次账本；然后把处理排进这个人的串行队列（lib/user-serial.mjs）。处理怎么做由主人
 * 按连接选（store.getConnectionPrefs().sessions）：
 *
 *   candidates（缺省，只当候选）  按消息边界切块，逐块用导入的会话提示抽候选——一律进待确认（外来恒 review）、
 *                                与 memory_capture 共用每人 100 条 / 天与待确认 500 的上限；原文不进原文层，
 *                                Gedo 回答时不会参考它（对话行本身留着，给主人看、给这条连接读回）。
 *   as_own（当成我自己的对话）    每个用户轮走 _postProcessTurn（与自家对话同一套分级：核心直落可撤、一般未确认、
 *                                低分冷藏），原文进原文层（带连接键），批末跑一次会话复盘；时间按消息自己的时刻（B3 的 now）。
 *                                每条连接每天有轮数上限（按档），超出的那几轮降为候选，不丢。
 *   off                          到达即 409，什么都不落。
 *
 * 幂等的真相是账本：(user_id, request_id) 唯一，跨重启。重启时 recoverUnfinished 把没做完的按先来后到重新排上，
 * 每处理完一个单元（一轮 / 一块）就记游标，重跑不重复。
 *
 * 评测（evals/aml-adapter）走的就是这一条：每个评测用户一个账号 + 一枚 PAT，连接档设成 as_own，`wait:'extracted'`。
 */

import { createHash } from 'node:crypto';
import { Store, SESSION_POLICIES } from '../lib/store.mjs';
import { runSerial } from '../lib/user-serial.mjs';
import { runAsUser } from '../lib/request-user.mjs';
import { ensureJobUnlocked } from '../lib/vault-jobs.mjs';
import { createBillingService } from './billing.service.mjs';
import { createExtractMeter, extractAllowance, recordExtractUsage } from '../lib/ingest-budget.mjs';
import { aiSharingDeclined } from '../lib/ai-consent.mjs';
import { getLLMRouter } from '../llm/router.mjs';
import { _postProcessTurn } from './conversation.service.mjs';
import { reviewConversationWindow, reviewBudgetForUser } from './review-extract.service.mjs';
import { extractFromChunk } from './source-pipeline.service.mjs';
import { captureCapCheck } from '../mcp/memory-mcp-server.mjs';
import { removeRawForConversation, ingestTurnRaw, listRawEntries } from '../memory/raw-layer.mjs';
import { scrubFields } from '../memory/secret-scrub.mjs';
import { isNearDuplicate } from '../lib/dedup.mjs';
import { EPISODE_TYPES } from '../memory/types.mjs';
import { canonicalFactKey, cleanRelationValue, entityFactValue } from '../memory/entity-relation.mjs';
import { getMemoryStore } from '../memory/store/index.mjs';
import * as Metrics from '../lib/metrics.mjs';

const store = Store();
const memStore = getMemoryStore();
const billing = createBillingService(store);

// ── 契约上限 ──────────────────────────────────────────────────────────────────
export const MAX_MESSAGES_PER_BATCH = 50;
export const MAX_CHARS_PER_MESSAGE = 16_000;
export const MAX_CHARS_PER_BATCH = 200_000;
const MAX_ID_CHARS = 200;
const ROLES = new Set(['user', 'assistant', 'human']);
/** 每人排着没做完的批次上限：再多就 429（别让一条连接把一个人的队列塞成几小时）。 */
const QUEUE_MAX_PENDING = () => envInt('SESSION_QUEUE_MAX_PENDING', 200);
/** wait:'extracted' 最多等多久（AML 契约单请求 30 分钟），过了回 202 + queued。 */
const WAIT_MAX_MS = () => envInt('SESSION_WAIT_MAX_MS', 25 * 60_000);
/** 「当成我自己的对话」每条连接每天的轮数上限（按档）；超出的降为候选。SESSION_AS_OWN_DAILY_TURNS 统一覆盖（隔离部署的评测、测试）。 */
const AS_OWN_DAILY_TURNS = { free: 100, pro: 500, ultra: 2000 };
export function asOwnDailyCap(tier) {
  const forced = Number(process.env.SESSION_AS_OWN_DAILY_TURNS);
  if (Number.isInteger(forced) && forced >= 0) return forced;
  return AS_OWN_DAILY_TURNS[tier] ?? AS_OWN_DAILY_TURNS.free;
}
const DAY_MS = 24 * 3600 * 1000;
/** 候选那一档：每块多大（导入的会话提示 6000 字封顶，留余量给说话人标签）。 */
const CANDIDATE_CHUNK_CHARS = 5000;
const MIN_CONFIDENCE = 0.6;
const DEDUP_SCAN_LIMIT = 300;
/** 拿不到钥匙 / 额度用完时多久再试。 */
const DEFER_MS = 10 * 60_000;

function envInt(name, dflt) {
  const n = Number(process.env[name]);
  return Number.isInteger(n) && n > 0 ? n : dflt;
}

/** 在飞的批次：batchId → Promise（wait 与重放接上同一个）。 */
const inflight = new Map();
/** 延期的批次：batchId → timer。 */
const timers = new Map();

// ── 校验 ──────────────────────────────────────────────────────────────────────

/** 时刻：毫秒数 / 秒数（< 1e12）/ ISO 串 → epoch 毫秒；认不出 null。 */
function toMs(v) {
  if (typeof v === 'number' && Number.isFinite(v) && v > 0) return v < 1e12 ? Math.round(v * 1000) : Math.round(v);
  if (typeof v === 'string' && v.trim()) {
    if (/^\d+(\.\d+)?$/.test(v.trim())) return toMs(Number(v));
    const t = Date.parse(v);
    return Number.isFinite(t) ? t : null;
  }
  return null;
}

const cleanId = (v) => (typeof v === 'string' && v.trim() ? v.trim().slice(0, MAX_ID_CHARS) : null);

/**
 * 请求体 → 规整后的一批，或 { error }。
 * @returns {{ ok: true, requestId: string, sessionId: string, title: string|null, wait: 'stored'|'extracted', messages: object[] } | { ok: false, error: string, detail?: string }}
 */
export function normalizeBatch(body) {
  if (!body || typeof body !== 'object') return { ok: false, error: 'invalid_input', detail: 'body must be an object' };
  const requestId = cleanId(body.request_id);
  const sessionId = cleanId(body.session_id);
  if (!requestId) return { ok: false, error: 'invalid_input', detail: 'request_id is required' };
  if (!sessionId) return { ok: false, error: 'invalid_input', detail: 'session_id is required' };
  const list = body.messages;
  if (!Array.isArray(list) || !list.length) return { ok: false, error: 'invalid_input', detail: 'messages must be a non-empty array' };
  if (list.length > MAX_MESSAGES_PER_BATCH) return { ok: false, error: 'too_many_messages', detail: `at most ${MAX_MESSAGES_PER_BATCH} messages per request` };
  const wait = body.wait === 'extracted' ? 'extracted' : 'stored';
  if (body.wait !== undefined && body.wait !== 'stored' && body.wait !== 'extracted') {
    return { ok: false, error: 'invalid_input', detail: "wait must be 'stored' or 'extracted'" };
  }
  const defaultName = typeof body.counterpart?.name === 'string' ? body.counterpart.name.trim().slice(0, 80) : '';
  let total = 0;
  const messages = [];
  for (const [i, m] of list.entries()) {
    if (!m || typeof m !== 'object') return { ok: false, error: 'invalid_input', detail: `messages[${i}] must be an object` };
    const role = String(m.role || '');
    if (!ROLES.has(role)) return { ok: false, error: 'invalid_role', detail: `messages[${i}].role must be user, assistant or human` };
    const content = typeof m.content === 'string' ? m.content : '';
    if (!content.trim()) return { ok: false, error: 'invalid_input', detail: `messages[${i}].content is required` };
    if (content.length > MAX_CHARS_PER_MESSAGE) return { ok: false, error: 'message_too_long', detail: `messages[${i}] exceeds ${MAX_CHARS_PER_MESSAGE} characters` };
    total += content.length;
    if (total > MAX_CHARS_PER_BATCH) return { ok: false, error: 'batch_too_large', detail: `at most ${MAX_CHARS_PER_BATCH} characters per request` };
    const at = m.timestamp === undefined || m.timestamp === null ? null : toMs(m.timestamp);
    if (m.timestamp !== undefined && m.timestamp !== null && at === null) {
      return { ok: false, error: 'invalid_input', detail: `messages[${i}].timestamp is not a time` };
    }
    const name = role === 'human' ? (typeof m.name === 'string' && m.name.trim() ? m.name.trim().slice(0, 80) : defaultName || 'Someone') : null;
    messages.push({ clientId: cleanId(m.id), role, name, content, at });
  }
  return { ok: true, requestId, sessionId, title: typeof body.title === 'string' && body.title.trim() ? body.title.trim().slice(0, 120) : null, wait, messages };
}

/**
 * 消息行：确定性 id（调用方给了就按它，没给按「角色 + 时刻 + 正文 + 第几次出现」）——重发同一批落不出第二份。
 * 时刻：缺的接上一条 +1ms（第一条缺就用此刻）、未来的钳到此刻、不许倒退（同刻的 +1ms，排序稳定）。
 */
function toRows(conversationId, norm, { requestId, nowMs = Date.now() }) {
  const seen = new Map();
  let prev = null;
  const rows = [];
  for (const m of norm.messages) {
    let at = m.at ?? (prev !== null ? prev + 1 : nowMs);
    if (at > nowMs) at = nowMs;
    if (prev !== null && at <= prev) at = prev + 1;
    prev = at;
    const sig = `${m.role}|${m.name || ''}|${m.at ?? ''}|${m.content}`;
    const n = (seen.get(sig) || 0) + 1;
    seen.set(sig, n);
    const basis = m.clientId ? `id|${m.clientId}` : `h|${sig}|${n}`;
    const id = `xm_${createHash('sha256').update(`${conversationId}|${basis}`).digest('hex').slice(0, 24)}`;
    rows.push({
      id,
      role: m.role === 'user' ? 'user' : 'assistant',
      content: m.content,
      created_at: new Date(at).toISOString(),
      metadata: { request_id: requestId, ...(m.clientId ? { client_id: m.clientId } : {}), ...(m.name ? { speaker: m.name } : {}) },
    });
  }
  return rows;
}

// ── 到达 ──────────────────────────────────────────────────────────────────────

/**
 * 一批到达。同步落库、排进串行队列；wait:'extracted' 时等处理完（最多 WAIT_MAX_MS）。
 * @param {object} principal  services/memory-access 的主体
 * @param {object} conn       connectionOf(store, principal)
 * @param {object} body       请求体
 * @returns {Promise<{ status: number, body: object, headers?: object }>}
 */
export async function ingestBatch(principal, conn, body) {
  const userId = principal.user_id;
  const norm = normalizeBatch(body);
  if (!norm.ok) return { status: 400, body: { error: norm.error, ...(norm.detail ? { detail: norm.detail } : {}) } };
  if (store.getSettings(userId)?.privacy_settings?.pause_memory === true) {
    return { status: 409, body: { error: 'memory_paused', detail: 'the owner paused memory; nothing was stored' } };
  }
  const policy = SESSION_POLICIES.includes(conn.prefs?.sessions) ? conn.prefs.sessions : 'candidates';
  if (policy === 'off') {
    return { status: 409, body: { error: 'sessions_off', detail: 'the owner does not accept conversations from this connection' } };
  }

  // 重放：账本里有这个 request_id 就回它（等处理完的话接上在飞的那一次）
  const known = store.getSessionBatch(userId, norm.requestId);
  if (known) return replay(known, norm.wait);

  const pending = store.listUnfinishedSessionBatches().filter((b) => b.user_id === userId).length;
  if (pending >= QUEUE_MAX_PENDING()) {
    return { status: 429, body: { error: 'queue_full', detail: 'too many conversations are still being processed; retry later' }, headers: { 'retry-after': '60' } };
  }

  const conv = store.upsertExternalSession(userId, {
    sourceKey: conn.key, sessionId: norm.sessionId, label: conn.source.label, host: conn.source.host || null, title: norm.title, policy,
  });
  const rows = toRows(conv.id, norm, { requestId: norm.requestId });
  const { added, deduped } = store.appendExternalMessages(conv.id, userId, rows);
  const batch = store.addSessionBatch(userId, {
    request_id: norm.requestId, conversation_id: conv.id, source_key: conn.key, policy,
    // 助手那一半怎么抽（§3.8 Q10），随批记下：处理时按到达那一刻的设置
    assistant: conn.prefs?.assistant === 'none' ? 'none' : 'adopted',
    // 只处理这一次真新落下的：重发、与别的批次重叠的那几条已经处理过（或正在排队）
    message_ids: added.map((m) => m.id),
    user_turns: added.filter((m) => m.role === 'user').length,
    first_at: added[0]?.created_at || null, last_at: added[added.length - 1]?.created_at || null,
    status: added.length ? 'stored' : 'extracted',
  });
  // 并发的同一个 request_id：另一个请求先记上了账本，这一份就当重放
  if (batch._existing) return replay(batch, norm.wait);
  if (!added.length) {
    store.updateSessionBatch(batch.id, { finished_at: new Date().toISOString(), result: { user_turns: 0, candidates: 0, raw_entries: 0, reviewed: false, nothing_new: true } });
  }
  Metrics.incr(`memory_session_batches_${policy}_total`);
  const stored = { messages: added.length, deduped };
  const base = { success: true, request_id: norm.requestId, session_id: norm.sessionId, conversation_id: conv.id, policy, stored };
  if (!added.length) return { status: 200, body: { ...base, extracted: snapshotResult(store.getSessionBatchById(batch.id)) } };

  const p = enqueue(batch.id, userId);
  if (norm.wait !== 'extracted') return { status: 200, body: { ...base, extracted: 'queued' } };
  const done = await waitFor(p);
  if (!done) return { status: 202, body: { ...base, extracted: 'queued' } };
  const fresh = store.getSessionBatchById(batch.id);
  if (fresh?.status === 'failed') return { status: 500, body: { ...base, success: false, error: 'processing_failed', extracted: 'failed' } };
  return { status: 200, body: { ...base, extracted: snapshotResult(fresh) } };
}

async function replay(batch, wait) {
  const conv = store.getExternalSession(batch.user_id, batch.conversation_id);
  const base = {
    success: true, request_id: batch.request_id, session_id: conv?.external_session_id || null, conversation_id: batch.conversation_id,
    policy: batch.policy, stored: { messages: batch.message_ids.length, deduped: 0 }, replayed: true,
  };
  if (batch.status === 'extracted') return { status: 200, body: { ...base, extracted: snapshotResult(batch) } };
  if (batch.status === 'failed') return { status: 500, body: { ...base, success: false, error: 'processing_failed', extracted: 'failed' } };
  if (wait !== 'extracted') return { status: 200, body: { ...base, extracted: 'queued' } };
  const p = inflight.get(batch.id) || enqueue(batch.id, batch.user_id);
  const done = await waitFor(p);
  const fresh = store.getSessionBatchById(batch.id);
  if (!done || !fresh || (fresh.status !== 'extracted' && fresh.status !== 'failed')) return { status: 202, body: { ...base, extracted: 'queued' } };
  if (fresh.status === 'failed') return { status: 500, body: { ...base, success: false, error: 'processing_failed', extracted: 'failed' } };
  return { status: 200, body: { ...base, extracted: snapshotResult(fresh) } };
}

/** 等处理完（true）或等到上限（false）。处理失败也算完——结果从账本读。 */
async function waitFor(p) {
  let timer = null;
  const timeout = new Promise((resolve) => { timer = setTimeout(() => resolve(false), WAIT_MAX_MS()); });
  try {
    return await Promise.race([p.then(() => true, () => true), timeout]);
  } finally {
    clearTimeout(timer);
  }
}

/** 给调用方的处理结果：只有计数与状态，不带任何内部 id 与内容。 */
function snapshotResult(batch) {
  const r = batch?.result || {};
  return {
    user_turns: r.user_turns ?? 0,
    candidates: r.candidates ?? 0,
    raw_entries: r.raw_entries ?? 0,
    reviewed: !!r.reviewed,
    ...(r.notice ? { notice: r.notice } : {}),
  };
}

function enqueue(batchId, userId) {
  if (inflight.has(batchId)) return inflight.get(batchId);
  const p = runSerial(userId, () => runAsUser(userId, () => processBatch(batchId)))
    .catch((e) => { console.error('[session-ingest] batch failed:', e?.message || e); })
    .finally(() => { inflight.delete(batchId); });
  inflight.set(batchId, p);
  return p;
}

function deferBatch(batch, ms, reason) {
  const notBefore = new Date(Date.now() + ms).toISOString();
  store.updateSessionBatch(batch.id, { status: 'deferred', not_before: notBefore, error: reason });
  schedule({ ...batch, status: 'deferred', not_before: notBefore });
}

function schedule(batch) {
  if (timers.has(batch.id) || inflight.has(batch.id)) return;
  const wait = batch.not_before ? Date.parse(batch.not_before) - Date.now() : 0;
  if (!(wait > 0)) { enqueue(batch.id, batch.user_id); return; }
  const t = setTimeout(() => { timers.delete(batch.id); enqueue(batch.id, batch.user_id); }, wait);
  t.unref?.();
  timers.set(batch.id, t);
}

/** 启动时：账本里没做完的按先来后到重新排上（处理中被打断的从游标续）。 */
export function recoverUnfinished() {
  let n = 0;
  for (const b of store.listUnfinishedSessionBatches()) { schedule(b); n += 1; }
  if (n) console.log(`[session-ingest] recovered ${n} unfinished batch(es)`);
  return n;
}

// ── 处理 ──────────────────────────────────────────────────────────────────────

/**
 * 本批消息按「用户一句 + 其后非用户的几句」成轮。开头的非用户句挂到这段会话里上一个用户轮上（续上一轮的回复）。
 * @returns {Array<{ user: object|null, replies: object[], prevUser: object|null }>}
 */
function turnsOf(allMessages, ids) {
  const want = new Set(ids);
  const turns = [];
  let cur = null;
  let lastUser = null;
  for (const m of allMessages) {
    if (!want.has(m.id)) {
      if (m.role === 'user') lastUser = m;
      continue;
    }
    if (m.role === 'user') {
      cur = { user: m, replies: [], prevUser: null };
      turns.push(cur);
      lastUser = m;
    } else if (cur) {
      cur.replies.push(m);
    } else {
      cur = { user: null, replies: [m], prevUser: lastUser };
      turns.push(cur);
    }
  }
  return turns;
}

const speakerOf = (m) => (m.role === 'user' ? 'user' : (m.metadata?.speaker || null));

async function processBatch(batchId) {
  const batch = store.getSessionBatchById(batchId);
  if (!batch || batch.status === 'extracted' || batch.status === 'failed') return;
  const userId = batch.user_id;
  const user = store.getUserById(userId);
  const conv = user ? store.getExternalSession(userId, batch.conversation_id) : null;
  if (!user || !conv) {
    store.updateSessionBatch(batch.id, { status: 'failed', error: 'session_deleted', finished_at: new Date().toISOString() });
    return;
  }
  const unlock = await ensureJobUnlocked(userId, 'session_ingest', { jobId: 'session-ingest' });
  if (!unlock?.ok) { deferBatch(batch, DEFER_MS, 'vault_locked'); return; }
  store.updateSessionBatch(batch.id, { status: 'processing', not_before: null, error: null });

  const result = { ...(batch.result || {}) };
  result.user_turns ??= 0; result.candidates ??= 0; result.raw_entries ??= 0; result.turns_by_policy ??= {};
  const finish = (patch = {}) => store.updateSessionBatch(batch.id, {
    status: 'extracted', finished_at: new Date().toISOString(), result: { ...result, ...patch }, error: null, cursor: null,
  });

  if (store.getSettings(userId)?.privacy_settings?.pause_memory === true) { finish({ notice: 'memory_paused' }); return; }

  const all = store.getConversationMessages(conv.id) || [];
  const turns = turnsOf(all, batch.message_ids);
  const cursor = Number.isInteger(batch.cursor) ? batch.cursor : 0;
  const todo = turns.slice(cursor);
  const tier = billing.resolveUserTier(userId);

  // 「当成我自己的对话」每天的轮数上限：超出的那几轮这一批按候选处理。
  // 候选那一档已经做了一半（上次延期）的：剩下的照旧按候选做完，不按当天的余量重新切——块的编号要对得上
  let ownTurns = [];
  let candidateTurns = todo;
  if (batch.policy === 'as_own' && !(result.candidate_chunks_done > 0)) {
    const cap = asOwnDailyCap(tier);
    const used = store.countSessionTurns(userId, { sourceKey: batch.source_key, sinceMs: Date.now() - DAY_MS });
    const room = Math.max(0, cap - used);
    const userTurnsTodo = todo.filter((t) => t.user);
    const allowOwn = Math.min(room, userTurnsTodo.length);
    const cutAt = allowOwn >= userTurnsTodo.length ? todo.length : todo.indexOf(userTurnsTodo[allowOwn]);
    ownTurns = todo.slice(0, cutAt);
    candidateTurns = todo.slice(cutAt);
    if (candidateTurns.some((t) => t.user)) result.notice = 'as_own_daily_cap';
  }

  try {
    if (ownTurns.length) {
      const r = await processOwnTurns({ user, conv, batch, turns: ownTurns, all, tier, cursor, result });
      if (r.deferred) { store.updateSessionBatch(batch.id, { result }); deferBatch(store.getSessionBatchById(batch.id), r.deferred, 'extract_budget'); return; }
    }
    if (candidateTurns.length) {
      const r = await processCandidateTurns({ user, conv, batch, turns: candidateTurns, tier, result });
      if (r.deferred) { store.updateSessionBatch(batch.id, { result }); deferBatch(store.getSessionBatchById(batch.id), r.deferred, 'extract_budget'); return; }
    }
    finish();
  } catch (e) {
    store.updateSessionBatch(batch.id, { status: 'failed', error: String(e?.message || e).slice(0, 200), finished_at: new Date().toISOString(), result });
    throw e;
  }
}

/**
 * 「当成我自己的对话」：每个用户轮走 _postProcessTurn（与自家对话同一套分级），原文进原文层（带连接键）；批末复盘一次。
 * 每轮做完记游标；抽取额度不够时记下停在哪、延期。
 */
async function processOwnTurns({ user, conv, batch, turns, all, tier, cursor, result }) {
  const userTurns = turns.filter((x) => x.user).length;
  const allowance = extractAllowance(user.id, userTurns, { tier });
  if (userTurns && allowance.allow === 0) return { deferred: allowance.retryAfterMs || DEFER_MS };
  let done = 0;
  let budgetLeft = allowance.allow;
  for (const [i, turn] of turns.entries()) {
    if (turn.user && budgetLeft <= 0) {
      store.updateSessionBatch(batch.id, { cursor: cursor + i, result });
      if (done) recordExtractUsage(user.id, done, { billing, sourceId: batch.id });
      return { deferred: allowance.retryAfterMs || DEFER_MS };
    }
    const replies = turn.replies;
    const assistantText = replies.map((m) => m.content).join('\n\n');
    const human = replies.find((m) => m.metadata?.speaker);
    if (!turn.user) {
      // 只有回复（续上一轮，或会话以对方开口）：只进原文层，不抽
      if (assistantText.trim()) {
        await ingestTurnRaw(user.id, {
          conversationId: conv.id, turnId: turn.prevUser?.id || replies[0].id,
          userText: '', assistantText, assistantMessageId: replies[0].id,
          createdAt: replies[0].created_at, sourceKey: batch.source_key,
        });
      }
    } else {
      const idx = all.findIndex((m) => m.id === turn.user.id);
      const history = all.slice(Math.max(0, idx - 10), idx).map((m) => ({ role: m.role, content: m.content, metadata: m.metadata || {} }));
      await _postProcessTurn(user, turn.user.content, history, {
        now: turn.user.created_at,
        conversationId: conv.id,
        turnId: turn.user.id,
        userMessageId: turn.user.id,
        assistantMessageId: replies[0]?.id || null,
        assistantText,
        sourceKey: batch.source_key,
        adoptAssistant: batch.assistant !== 'none',
        captureGate: { source: sourceOfBatch(conv, batch), decision: 'session', reasons: ['session_as_own'] },
        ...(human ? { counterpart: { name: human.metadata.speaker, text: assistantText } } : {}),
      });
      done += 1;
      budgetLeft -= 1;
      result.user_turns += 1;
      result.turns_by_policy.as_own = (result.turns_by_policy.as_own || 0) + 1;
    }
    store.updateSessionBatch(batch.id, { cursor: cursor + i + 1, result });
  }
  // 行上带会话批次 id（导入成本，12-06）；这一路每轮走 _postProcessTurn，那几次模型调用的用量记在它自己那边，这里只有块数
  if (done) recordExtractUsage(user.id, done, { billing, sourceId: batch.id });
  // 批末复盘一次（游标只读新消息）：跨轮才看得出来的事——计划、决定、采纳的方案——靠它
  if (llmReady()) {
    try {
      const last = turns[turns.length - 1];
      const lastAt = last?.replies?.slice(-1)[0]?.created_at || last?.user?.created_at || null;
      const r = await reviewConversationWindow({
        userId: user.id, conversationId: conv.id, now: lastAt, trigger: 'session', budget: reviewBudgetForUser(user.id),
        adoptAssistant: batch.assistant !== 'none',
      });
      result.reviewed = !!r?.ran;
    } catch (e) {
      console.warn('[session-ingest] review failed:', e?.message || e);
    }
  }
  result.raw_entries = listRawEntries(user.id, { conversationId: conv.id, includeHidden: true }).length;
  return {};
}

/** 候选上挂的来源（收件箱「来自 X」）：与接收门 sourceOf 同形，只记类型、键与名字。 */
function sourceOfBatch(conv, batch) {
  const [type] = String(batch.source_key || '').split(':');
  return {
    type: type === 'oauth' ? 'oauth' : type === 'pat' ? 'pat' : type, key: batch.source_key,
    label: conv.label || null, ...(conv.host ? { host: conv.host } : {}), session: true,
  };
}

function llmReady() {
  try { return getLLMRouter().isAvailable?.() !== false; } catch { return false; }
}

/** 候选那一档的块：按消息边界装，说话人标「我 / AI / 对方名字」，每块记第一条消息的时刻。 */
function candidateChunks(turns) {
  const lines = [];
  for (const t of turns) {
    for (const m of [t.user, ...t.replies].filter(Boolean)) {
      const who = m.role === 'user' ? '我' : (m.metadata?.speaker || 'AI');
      lines.push({ text: `${who}: ${String(m.content).trim()}`, at: Date.parse(m.created_at) || null });
    }
  }
  const chunks = [];
  let cur = null;
  for (const l of lines) {
    const pieces = l.text.length > CANDIDATE_CHUNK_CHARS ? l.text.match(new RegExp(`[\\s\\S]{1,${CANDIDATE_CHUNK_CHARS}}`, 'g')) : [l.text];
    for (const piece of pieces) {
      if (cur && cur.text.length + 1 + piece.length <= CANDIDATE_CHUNK_CHARS) { cur.text += `\n${piece}`; continue; }
      cur = { text: piece, at: l.at };
      chunks.push(cur);
    }
  }
  return chunks;
}

async function processCandidateTurns({ user, conv, batch, turns, tier, result }) {
  const userId = user.id;
  // 选了不让第三方 AI 读的人：抽取要发模型，照实不做（对话行留着）
  if (aiSharingDeclined(userId)) { result.notice = 'ai_sharing_declined'; return {}; }
  if (!llmReady()) { result.notice = result.notice || 'extraction_unavailable'; return {}; }
  const chunks = candidateChunks(turns);
  const done = Number.isInteger(result.candidate_chunks_done) ? result.candidate_chunks_done : 0;
  const todo = chunks.slice(done);
  if (!todo.length) return {};
  const allowance = extractAllowance(userId, todo.length, { tier });
  if (allowance.allow === 0) return { deferred: allowance.retryAfterMs || DEFER_MS };
  const lang = store.getSettings(userId)?.language || 'en';
  const existing = (memStore.listEpisodes(userId, { limit: DEDUP_SCAN_LIMIT }) || []).map((e) => String(e.content_raw || '')).filter(Boolean);
  const produced = [];
  const coding = /^(claude_code|codex|cursor|vscode)$/.test(String(conv.host || ''));
  let used = 0;
  const meter = createExtractMeter();   // 导入成本（12-06）：每块调用的用量
  for (const [i, chunk] of todo.slice(0, allowance.allow).entries()) {
    const cap = captureCapCheck(store, userId);
    if (!cap.ok) { result.notice = cap.notice.split(' — ')[0]; break; }
    const sample = [...existing, ...produced].join('\n').slice(0, 6000);
    let items = [];
    try {
      items = await extractFromChunk('conversations', chunk.text, lang, sample, { coding, at: chunk.at, adopted: batch.assistant !== 'none', meter });
    } catch (e) {
      console.warn('[session-ingest] chunk extract failed:', e?.message || e);
    }
    used += 1;
    for (const it of items) {
      if (!it || typeof it !== 'object') continue;
      scrubFields(it, ['content', 'fact_value']);
      const rawConf = Number(it.confidence);
      const explicit = Number.isFinite(rawConf);
      const confidence = explicit ? rawConf : 0.8;
      if (confidence < MIN_CONFIDENCE) continue;
      // 证据指回这一批（turn_id ＝ session:<request_id>，消息行的 metadata.request_id 与它对得上）：
      // 这条记忆日后被忘掉 / 标 AI 不可见，原文账本按它把这一批的原话从读回里藏掉（§2 第 3 条）
      const turnRef = `session:${batch.request_id}`;
      const evidence = [{
        kind: 'turn', excerpt: String(chunk.text).trim().slice(0, 300), hash: null,
        conversation_id: conv.id, turn_id: turnRef, captured_at: new Date().toISOString(),
      }];
      const common = {
        source: 'mcp', source_trust: 'external', confidence, confidence_explicit: explicit,
        conversation_id: conv.id, turn_id: turnRef, evidence,
        gate: { source: sourceOfBatch(conv, batch), decision: 'pending', reasons: ['session_candidates'] },
      };
      if (it.kind === 'entity_fact') {
        const name = String(it.entity_name || '').trim();
        const k = canonicalFactKey(String(it.fact_key || '').trim());
        const rawV = String(it.fact_value || '').trim();
        const v = k === 'relation' ? cleanRelationValue(rawV) : rawV;
        if (!name || !k || !v) continue;
        const matched = store.matchEntityByName(userId, name);
        if (matched && entityFactValue(matched, k) !== null) continue;
        const c = store.createCapture(userId, {
          kind: 'entity_fact', ...common,
          payload: { entity_id: matched?.id || null, entity_name: name, entity_type: matched?.entity_type || it.entity_type || 'other', k, v },
        });
        if (c?.conversation_id === conv.id) result.candidates += 1;
        continue;
      }
      const content = String(it.content || '').trim().slice(0, 300);
      if (!content) continue;
      if (existing.some((x) => isNearDuplicate(x, content, 0.66)) || produced.some((x) => isNearDuplicate(x, content, 0.66))) continue;
      const c = store.createCapture(userId, {
        kind: 'memory', ...common,
        payload: {
          type: EPISODE_TYPES.includes(it.type) ? it.type : 'important_info', content, tags: ['session'],
          ...(chunk.at ? { said_at: new Date(chunk.at).toISOString() } : {}),
        },
      });
      if (c?.conversation_id === conv.id) { result.candidates += 1; produced.push(content); }
    }
    result.candidate_chunks_done = done + i + 1;
    store.updateSessionBatch(batch.id, { result });
  }
  if (used) recordExtractUsage(userId, used, { billing, meter, sourceId: batch.id });
  const userTurns = turns.filter((t) => t.user).length;
  result.user_turns += userTurns;
  result.turns_by_policy.candidates = (result.turns_by_policy.candidates || 0) + userTurns;
  if (result.notice) return {};
  if ((result.candidate_chunks_done || 0) < chunks.length) return { deferred: allowance.retryAfterMs || DEFER_MS };
  return {};
}

// ── 主人与连接的读、删 ──────────────────────────────────────────────────────────

/** 一段外部会话的清单行（给连接自己、给主人）：只有元数据与计数。 */
function sessionRow(conv) {
  const msgs = store.getConversationMessages(conv.id) || [];
  return {
    session_id: conv.external_session_id,
    conversation_id: conv.id,
    title: conv.title || null,
    policy: conv.policy || 'candidates',
    created_at: conv.created_at || null,
    last_event_at: conv.last_event_at || null,
    messages: msgs.length,
    turns: msgs.filter((m) => m.role === 'user').length,
  };
}

/** 这条连接写进来的会话（或主人看全部）。 */
export function listSessions(userId, { sourceKey = null, limit = 50 } = {}) {
  return store.listExternalSessions(userId, { sourceKey }).slice(0, Math.min(200, Math.max(1, limit))).map(sessionRow);
}

/** 按对方的会话号找它写进来的那一段（只认这条连接自己的）。 */
export function findOwnSession(userId, sourceKey, sessionId) {
  const conv = store.listExternalSessions(userId, { sourceKey }).find((c) => c.external_session_id === sessionId);
  return conv ? sessionRow(conv) : null;
}

/** 一批的状态（只认这条连接自己交的）。 */
export function batchStatus(userId, sourceKey, requestId) {
  const b = store.getSessionBatch(userId, requestId);
  if (!b || (sourceKey && b.source_key !== sourceKey)) return null;
  return {
    request_id: b.request_id, status: b.status, policy: b.policy,
    stored: { messages: b.message_ids.length },
    ...(b.status === 'extracted' ? { extracted: snapshotResult(b) } : {}),
    ...(b.status === 'deferred' ? { retry_at: b.not_before } : {}),
  };
}

/**
 * 主人删一段外部会话：原文（条目 + 向量）、它提出来还没定的候选、批次账本、复盘游标、对话行一起删；
 * 已经收下 / 自动收下 / 未确认的碎片都留着——它们已经是你的记忆，在记忆页里管（§3.6）。
 */
export function deleteSession(userId, conversationId) {
  const conv = store.getExternalSession(userId, conversationId);
  if (!conv) return null;
  const raw = removeRawForConversation(userId, conversationId);
  const candidates = store.deleteCapturesByConversation(userId, conversationId);
  store.deleteSessionBatchesByConversation(userId, conversationId);
  store.deleteReviewCursor(userId, conversationId);
  store.deleteConversation(conversationId, userId);
  Metrics.incr('memory_session_deleted_total');
  return { raw_entries: raw, candidates };
}

/** 测试用。 */
export function _resetSessionIngest() {
  for (const t of timers.values()) clearTimeout(t);
  timers.clear();
  inflight.clear();
}

export default {
  normalizeBatch, ingestBatch, recoverUnfinished, listSessions, findOwnSession, batchStatus, deleteSession,
  MAX_MESSAGES_PER_BATCH, MAX_CHARS_PER_MESSAGE, MAX_CHARS_PER_BATCH,
};
