// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (c) 2026 GEDO PTE. LTD.
/**
 * 以 provisional 态落一条碎片——活跃层或冷藏层（记忆模块优化方案 2026-10 §4.3 路由表）。
 *
 * 单轮抽取（services/conversation.service `_postProcessTurn`）与会话复盘（services/review-extract.service
 * `runReview`）共用。两条路此前各有一组 `continue`：置信不到线、importance 判 low、模型漏给 confidence，
 * 一律无声丢掉，不留账。分级存储把这些件改成「落冷藏层 + 计数」——在哪条路都不该丢，所以写法只能有一份；
 * 否则复盘路迟早又长出自己的一套门槛（capture-band 文件头说过同样的话）。
 *
 * 落什么：
 *   · 一条碎片：`captureMemory`（双写唯一入口，遗忘指纹 / 凭据清洗 / 临时产物闸都在那里），
 *     `writeOrigin: 'chat_provisional'`、`status: 'provisional'`、`tier` 按调用方给的层、`salience` 按公式算一次；
 *   · 一条候选当把手：`status: 'provisional', inbox: false`——收件箱不显示，记忆页「未确认 / 冷藏」筛选显示，
 *     「转正 / 删除」走既有 processCaptureDecisions；`route_reason` 记下为什么落到这一层。
 *
 * 重复的不再落第二条：在既有候选上 `touchCapture`（再提起＝升格信号，夜间 tier-maintenance 读 seen_count）。
 * 冷层有每人每天上限（`MEMORY_COLD_MAX_PER_DAY`）：超出只计数 `*_cold_overflow`——这是唯一仍会「丢」的口，
 * 而且有账。
 */

import { captureMemory } from './capture.mjs';
import { episodeAnnotations } from './types.mjs';
import { salienceOf, specificityOf, IMPACT_BY_IMPORTANCE } from './tiering.mjs';
import { markDirty as markEntitySummaryDirty } from './entity-summary.service.mjs';
import * as Metrics from '../lib/metrics.mjs';

/** 写入去向计数（§4.6）：`memory_route_<kind>_<outcome>`。计数失败不影响主流程。 */
export function routeCount(kind, outcome) {
  try { Metrics.incr(`memory_route_${kind}_${outcome}`); } catch { /* 计数不该让抽取失败 */ }
}

/**
 * 当天冷层已用额度（按 UTC 日历日；`countCaptures` 只数不取，便宜）。返回可变对象，写入方自己 `used += 1`。
 * `perDay <= 0` 表示不限。
 */
export function coldBudgetFor(store, userId, { perDay, now = new Date() } = {}) {
  const dayStartMs = Date.parse(`${now.toISOString().slice(0, 10)}T00:00:00.000Z`);
  const used = perDay > 0
    ? store.countCaptures(userId, { status: 'provisional', tier: 'cold', sinceMs: dayStartMs })
    : 0;
  return { perDay: Math.max(0, Number(perDay) || 0), used };
}

/**
 * @param {object} p
 * @param {object} p.store                    lib/store 实例
 * @param {string} p.userId
 * @param {'memory'|'entity_fact'|'task'|'record_suggest'} p.kind  计数用的件类（候选 kind 一律 'memory'：它落的是碎片）
 * @param {string} [p.type]                   碎片类型，缺省 important_info
 * @param {string} p.content                  正文（数值句就是原话本身）
 * @param {'active'|'cold'} p.tier
 * @param {string} p.reason                   route_reason（normal / low_confidence / no_confidence / low_importance …）
 * @param {string} [p.importance]             四档，缺省 normal
 * @param {number} p.confidence
 * @param {boolean} p.confidenceExplicit
 * @param {string[]} [p.tags]
 * @param {string[]} [p.entityIds]
 * @param {string[]} [p.dimensions]
 * @param {object|null} [p.eventTime]
 * @param {object|null} [p.lifeEvent]
 * @param {object|null} [p.payload]           候选 payload；不给就按上面几项拼
 * @param {object[]} [p.evidence]             证据（单轮：turn 摘录；复盘：chunk 片段）
 * @param {string|null} [p.conversationId]
 * @param {string|null} [p.turnId]
 * @param {string} [p.source]                 碎片 / 记忆项的 source（单轮 auto_extract，复盘 review）
 * @param {string} [p.captureSource]          候选的 source（复盘传 'review'；单轮不传＝chat）
 * @param {string} [p.decayClass]             缺省 year；state 层的调用方传 week
 * @param {string|null} [p.invalidAt]         这件事不再成立的时刻（ISO）；state 层现在不用它，用 coldAt
 * @param {string|null} [p.coldAt]            state 层「悬着的事」从这一刻起读作冷藏（ISO；10-22 拍板：到期转冷藏，不排除）
 * @param {object} [p.contentStruct]          额外的 content_struct 键（quote / record_hint …）
 * @param {{perDay:number, used:number}|null} [p.coldBudget]  冷层当日额度（coldBudgetFor）；null＝不限
 * @param {Date} [p.now]                     这条话发生的时刻（B3：导入的旧聊天、回放）；碎片的记下时间与显著度按它算，缺省此刻
 * @param {boolean} [p.embed=true]            false＝不在这里嵌入，调用方拿返回的 episode 自己合批（单轮回合末一次）
 * @param {(e: Error) => void} [p.onEpisodeError]
 * @returns {{ capture: object|null, episode: object|null, item: object|null, outcome: string }}
 *   outcome ∈ provisional_<tier> | dup_touched | cold_overflow | dropped_empty | dropped_forgotten | error
 */
export function writeProvisionalFragment({
  store, userId, kind, type, content, tier, reason, importance, confidence, confidenceExplicit,
  tags = [], entityIds = [], dimensions = [], eventTime = null, lifeEvent = null, payload = null,
  evidence = [], conversationId = null, turnId = null, source = 'auto_extract', captureSource = undefined,
  decayClass = 'year', invalidAt = null, coldAt = null, contentStruct = {}, coldBudget = null, now = new Date(), embed = true,
  // 抽取 v2 的标注（性质 / 主语 / 地点）：不给就从 payload 取（types.mjs episodeAnnotations）
  annotations = null,
  onEpisodeError = (e) => console.error('[provisional-write] addEpisode error:', e),
} = {}) {
  const text = String(content || '').trim();
  if (!text) { routeCount(kind, 'dropped_empty'); return { capture: null, episode: null, item: null, outcome: 'dropped_empty' }; }
  const imp = importance || 'normal';
  const body = payload || {
    type: type || 'important_info', content: text, tags, entity_ids: entityIds, dimensions, event_time: eventTime, life_event: lifeEvent,
  };

  const dup = store.findDuplicateCapture(userId, { kind: 'memory', payload: body });
  if (dup) {
    try { store.touchCapture(userId, dup.id); } catch { /* 计数失败不影响主流程 */ }
    routeCount(kind, 'dup_touched');
    return { capture: dup, episode: null, item: null, outcome: 'dup_touched' };
  }
  if (tier === 'cold' && coldBudget && coldBudget.perDay > 0 && coldBudget.used >= coldBudget.perDay) {
    routeCount(kind, 'cold_overflow');
    return { capture: null, episode: null, item: null, outcome: 'cold_overflow' };
  }

  const specificity = specificityOf(text, { entityNames: entityIds.length ? ['_'] : [] });
  const unit = {
    importance: imp, confidence, confidence_explicit: confidenceExplicit, authority: 'provisional',
    decay_class: decayClass, content_struct: { specificity }, created_at: now.toISOString(),
  };
  try {
    const { item, episode } = captureMemory({
      store, userId, type: type || 'important_info', contentRaw: text, tags, source,
      contentStruct: { summary: text.slice(0, 80), specificity, ...contentStruct },
      confidence, impactScore: IMPACT_BY_IMPORTANCE[imp] ?? 0.5,
      importance: imp, confidenceExplicit, tier, salience: salienceOf(unit, { now }), decayClass,
      entityIds, dimensions, eventTime, lifeEvent, invalidAt, coldAt,
      annotations: annotations || episodeAnnotations(body),
      writeOrigin: 'chat_provisional', status: 'provisional', evidence, createdAt: now.toISOString(),
      embed, onEpisodeError,
    });
    if (!item) { routeCount(kind, 'dropped_forgotten'); return { capture: null, episode: null, item: null, outcome: 'dropped_forgotten' }; }
    if (episode) for (const eid of entityIds) markEntitySummaryDirty(userId, eid);
    const capture = store.createCapture(userId, {
      kind: 'memory', status: 'provisional', payload: body,
      confidence, confidence_explicit: confidenceExplicit, importance: imp,
      episode_id: episode?.id || null, memory_item_id: item.id,
      conversation_id: conversationId, turn_id: turnId, evidence,
      ...(captureSource ? { source: captureSource } : {}),
      tier, inbox: false, route_reason: reason,
    });
    if (tier === 'cold' && coldBudget) coldBudget.used += 1;
    routeCount(kind, `provisional_${tier}`);
    return { capture, episode: episode || null, item, outcome: `provisional_${tier}` };
  } catch (e) {
    console.error('[provisional-write] error:', e);
    return { capture: null, episode: null, item: null, outcome: 'error' };
  }
}

export default { writeProvisionalFragment, coldBudgetFor, routeCount };
