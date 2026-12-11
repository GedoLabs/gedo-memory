// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (c) 2026 GEDO PTE. LTD.
/**
 * 记忆的回合后钩子。
 * 运行时的形状：(turn, outcome, ctx) => Promise<void>；失败只记日志，不影响别的模块。
 *
 * 第一件（11-03 chat 车道交过来）：引用率与「被引用的情节各记一笔」，搬自旧 domains/chat/orchestrator.mjs 的 done 段：
 *   · 分母是注入了情节层的轮次：turn.hints.memory 里 chat 预取的那份 context.build 结果，items 带 ref（M1、M2…）与 id；
 *   · 正文里有 [M#] 就记一次「引用了」；开着分级存储扫描时，被引用的那几条各记一笔 incrementEpisodeCitation
 *    （只认本轮真注入过的编号，编出来的号丢掉）。
 * 第二件：回合后的记忆抽取（旧 conversation.service _postProcessTurn，原样搬在 src/services/conversation.service.mjs）。
 *   · 只跑文字回合（channel 'text'）里正常结束的（outcome.status 'done'）——旧树里中途断开 / 出错的流走不到这一步，
 *     通话与后台工作单也从不走它；
 *   · 旧编排器在工具环里收的三样（本轮工具建过的标题、capture_memory 存下的原文、forget_memory 忘掉的内容）
 *     这里从 outcome.toolCalls 重收，口径同旧 6100–6116 行；助手正文、两条消息 id 来自 outcome.text / outcome.persisted；
 *   · 出的候选经 ctx.emit('memory_candidate', { memory_candidate }) 在 done 帧之前流给还开着的连接（线上形状同旧 SSE）。
 * 第三件：每日一问的守卫落盘（上下文块 context.mjs 出过一问、这一轮正常走完才写 settings.daily_probe）；
 *   MEMORY_ASK_V2=on 时换成顺带一问：回复里真问了才记一笔问答账（src/memory/asks.service.mjs settleChatAsk）。
 * 三件互不牵连：一件失败只记日志，别的照跑。
 */
import { bindHost } from './src/_host/binding.mjs';
import * as Metrics from './src/lib/metrics.mjs';
import { normalizeForDedup } from './src/lib/dedup.mjs';
import { _postProcessTurn } from './src/services/conversation.service.mjs';
import { Store } from './src/lib/store.mjs';
import { takePendingDailyProbe } from './context.mjs';
import { askV2Enabled, settleChatProbe } from './src/memory/asks.service.mjs';
import { CITATION_RE } from './src/memory/context-builder.mjs';
import { tierSweepEnabled, citedEpisodeIds } from './src/memory/tier-maintenance.mjs';
import { getMemoryStore } from './src/memory/store/index.mjs';

/** 这一轮注入过的情节（带 ref / id）：chat 预取的 context.build 结果在 hints.memory.context.layers.episodic.items；直接给 items 的也认。 */
function injectedItems(hint) {
  if (Array.isArray(hint?.items)) return hint.items;
  const items = hint?.context?.layers?.episodic?.items;
  return Array.isArray(items) ? items : [];
}

export function countCitations(turn, outcome, log = console) {
  const items = injectedItems(turn?.hints?.memory);
  if (!items.length) return { eligible: false, cited: false, ids: [] };
  const text = String(outcome?.text ?? '');
  Metrics.incr('memory_citation_eligible_total');
  const cited = CITATION_RE.test(text);
  if (cited) Metrics.incr('memory_citation_cited_total');
  let ids = [];
  if (tierSweepEnabled()) {
    try {
      ids = citedEpisodeIds(text, items);
      for (const id of ids) getMemoryStore().incrementEpisodeCitation(turn.userId, id);
      if (ids.length) Metrics.incr('memory_cited_total', ids.length);
    } catch (e) { log.warn?.('[memory] citation count failed:', e?.message || e); }
  }
  return { eligible: true, cited, ids };
}

/** 旧 conversation.service 工具环里收的三样（6100–6116 行，原样口径）：只看成功的工具结果。 */
export function toolFacts(toolCalls) {
  const toolCreatedTitles = new Set();
  const toolCapturedMemories = [];
  const forgottenContents = [];
  for (const tc of Array.isArray(toolCalls) ? toolCalls : []) {
    const result = tc?.result;
    if (!result?.success) continue;
    const createdTitle = tc.name === 'create_goal' ? result.goal?.title
      : tc.name === 'plan_goal' ? result.goal_title
      : tc.name === 'create_task' ? result.task?.title
      : null;
    if (createdTitle) toolCreatedTitles.add(normalizeForDedup(createdTitle));
    for (const t of (Array.isArray(result.draft_titles) ? result.draft_titles : [])) {
      if (t) toolCreatedTitles.add(normalizeForDedup(t));
    }
    if (tc.name === 'capture_memory' && result.memory?.content_raw) toolCapturedMemories.push(String(result.memory.content_raw).slice(0, 200));
    if (tc.name === 'forget_memory' && Array.isArray(result.forgotten_contents)) forgottenContents.push(...result.forgotten_contents);
  }
  return { toolCreatedTitles, toolCapturedMemories, forgottenContents };
}

/** runtime 的 turn + outcome → 旧 _postProcessTurn 的第 4 个参数（旧 conversation.service.mjs:6251 那次调用）。 */
export function postProcessOpts(turn, outcome = {}) {
  const persisted = outcome?.persisted || null;
  return {
    ...toolFacts(outcome?.toolCalls),
    conversationId: turn?.conversationId || null,
    turnId: turn?.turnId || null,
    memoryMode: turn?.mode?.memory || 'standard',
    assistantText: typeof outcome?.text === 'string' ? outcome.text : '',
    userMessageId: persisted?.userMessageId || null,
    assistantMessageId: persisted?.assistantMessageId || null,
    assistantEphemeral: persisted?.ephemeral || null,
  };
}

/** 回合后抽记忆：出的候选交回（也经 ctx.emit 流出去）。不该抽的轮次回 []。 */
export async function extractAfterTurn(turn, outcome, ctx = {}) {
  if (!turn?.userId || turn.channel !== 'text' || outcome?.status !== 'done') return [];
  const candidates = await _postProcessTurn({ id: turn.userId }, turn.message?.text ?? '', Array.isArray(turn.history) ? turn.history : [], postProcessOpts(turn, outcome));
  if (typeof ctx?.emit === 'function') for (const candidate of candidates) ctx.emit('memory_candidate', { memory_candidate: candidate });
  return candidates;
}

/** now 只给测试换时钟（问答账记在哪一天），和 context.mjs createContextProvider 的 now 一样。 */
export function createAfterTurn(host, { now = () => new Date() } = {}) {
  bindHost(host);
  const log = host?.kernel?.log ?? console;
  return async function memoryAfterTurn(turn, outcome, ctx) {
    // 每日一问的守卫（旧 conversation.service.mjs:6197–6205）：上下文块出过一问就记在 context.mjs 里，这一轮正常走完才落进 settings，
    // 中断 / 报错 / abort 不消耗当天的机会。不管成没成都取走，免得留在表里。
    // 顺带一问（MEMORY_ASK_V2）的守卫带着 v2 与题号：不写 daily_probe，回复里真问了才记一笔问答账（§5.5 第 3 条）
    // 顺带一问（MEMORY_ASK_V2）：上一轮问的接没接、这一轮问没问 / 说没说「别问了」都在 settleChatProbe（生产的旧 conversation.service 用同一个）。
    // 旧的每日一问照旧：这一轮正常走完才写 settings.daily_probe，中断 / 报错 / abort 不消耗当天的机会。不管成没成都取走守卫，免得留在表里
    try {
      const guard = takePendingDailyProbe(turn);
      const done = outcome?.status === 'done';
      if (askV2Enabled() && turn.channel === 'text' && turn.mode?.memory !== 'temporary' && done) {
        settleChatProbe(turn.userId, { guard: guard?.v2 ? guard : null, conv: turn.conversationId || null, userText: turn.message?.text ?? '', replyText: outcome?.text ?? '', now: now() });
      } else if (guard && !guard.v2 && done) Store().updateSettings(turn.userId, { daily_probe: guard });
    } catch (e) { log.warn?.('[memory] daily probe guard write failed:', e?.message || e); }
    try { countCitations(turn, outcome, log); } catch (e) { log.warn?.('[memory] citation count failed:', e?.message || e); }
    try { await extractAfterTurn(turn, outcome, ctx); } catch (e) { log.warn?.('[memory] post-turn extraction failed:', e?.message || e); }
  };
}
