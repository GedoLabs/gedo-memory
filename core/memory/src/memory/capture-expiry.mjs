// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (c) 2026 GEDO PTE. LTD.
/**
 * 待确认候选过期 → 转冷藏碎片。
 *
 * 此前：chat 候选 14 天没人点 → `expired`，从此没有任何地方留着那句话；记录草稿同样 14 天（它没有 source_id，
 * 走的是 chat 的机会式过期），数字跟着一起没了。现在（`MEMORY_TIERED_WRITE=on`）：
 *   · memory / entity_fact / task 候选过期 → 以 provisional 态落一条冷藏碎片（原话在 evidence 里，正文照候选）；
 *   · record_suggest 90 天才过期（lib/store `_expireStaleCaptures` 按 kind 给期限），过期也转冷：正文用当时的原话
 *     （带数字的那一句），**不建记录**——记录要人点头，这是「出卡 ≠ 落库」那条纪律；
 *   · 候选本身仍标 `expired`，但记下 `episode_id` 与 `cold_converted_at`：记忆页「未确认 / 冷藏」筛选里能找到它。
 *
 * 开关关着时什么都不做（候选照旧过期即消失）。幂等：已转过的（有 episode_id）不再转。
 * 调用点：收件箱快照（用户打开时顺手清一遍）、夜间 tier-maintenance（M5）。
 */

import { Store } from '../lib/store.mjs';
import { captureMemory } from './capture.mjs';
import { tieredWriteEnabled, salienceOf, specificityOf } from './tiering.mjs';
import * as Metrics from '../lib/metrics.mjs';
import { getMemoryStore } from './store/index.mjs';

const CONVERTIBLE_KINDS = new Set(['memory', 'entity_fact', 'task', 'record_suggest']);

/** 过期候选 → 冷藏碎片的正文与类型。 */
export function coldContentOf(capture) {
  const p = capture.payload || {};
  const excerpt = Array.isArray(capture.evidence) ? capture.evidence.find((e) => e?.excerpt)?.excerpt : null;
  switch (capture.kind) {
    case 'entity_fact':
      return { type: 'important_info', content: p.content || (p.entity_name && p.k ? `${p.entity_name}：${p.k} = ${p.v}` : null) };
    case 'task':
      return { type: 'important_info', content: p.content || p.title || null };
    case 'record_suggest': {
      // 原话优先：它带着数字和单位；没有原话时用标题 + 字段拼一句
      if (excerpt) return { type: 'important_info', content: excerpt };
      const fields = Object.entries(p.fields || {}).map(([k, v]) => `${k}: ${v}`).join(' · ');
      return { type: 'important_info', content: p.title ? `${p.title}${fields ? ` · ${fields}` : ''}` : null };
    }
    default:
      return { type: p.type || 'important_info', content: p.content || null };
  }
}

/**
 * 把这个人已过期、还没转过的候选落成冷藏碎片。返回 { expired, converted, skipped }。
 * `listCaptures` 的机会式过期已经把到期的标成 expired；这里只管「expired 且还没有 episode_id」的。
 */
export function convertExpiredCaptures(userId, { store = Store(), now = new Date() } = {}) {
  if (!tieredWriteEnabled()) return { expired: 0, converted: 0, skipped: 0 };
  // 触发一次过期清扫（listCaptures 的副作用），再取 expired
  store.listCaptures(userId, { status: 'pending', limit: 1 });
  const expired = store.listCaptures(userId, { status: 'expired', limit: 100000, maxAgeDays: 36500 });
  let converted = 0;
  let skipped = 0;
  let liveEpisodeIds = null; // 懒加载：只有配过对的草稿过期时才要查
  for (const c of expired) {
    if (!CONVERTIBLE_KINDS.has(c.kind) || c.episode_id || c.cold_converted_at) { skipped += 1; continue; }
    // 数值双写（§4.2）：同轮配过对的记录草稿，数字已经在那条碎片里——再落一条冷碎片就是复述。
    // 只把候选指向它（记忆页「未确认 / 冷藏」筛选据此找得到）；那条碎片被删了才照常转冷。
    if (c.kind === 'record_suggest' && c.unit_id && Array.isArray(c.payload?.episode_ids) && c.payload.episode_ids.length) {
      if (!liveEpisodeIds) {
        try { liveEpisodeIds = new Set((getMemoryStore().listEpisodes(userId, { limit: 100000, includeExcluded: true, includeSuperseded: true }) || []).map((e) => e.id)); }
        catch { liveEpisodeIds = new Set(); }
      }
      const linked = c.payload.episode_ids.find((id) => liveEpisodeIds.has(id));
      if (linked) {
        store.updateCapture(userId, c.id, { episode_id: linked, inbox: false, cold_converted_at: now.toISOString() });
        Metrics.incr('memory_route_record_suggest_expired_linked');
        skipped += 1;
        continue;
      }
    }
    const { type, content } = coldContentOf(c);
    if (!content) { skipped += 1; continue; }
    const p = c.payload || {};
    const tags = [...(Array.isArray(p.tags) ? p.tags : []), 'expired_candidate'];
    const specificity = specificityOf(content, { entityNames: p.entity_name ? [p.entity_name] : [] });
    const unit = {
      importance: c.importance || 'normal', confidence: typeof c.confidence === 'number' ? c.confidence : 0.5,
      confidence_explicit: c.confidence_explicit === true, authority: 'provisional', decay_class: 'year',
      content_struct: { specificity }, created_at: now.toISOString(),
    };
    try {
      const { item, episode } = captureMemory({
        store, userId, type, contentRaw: content, tags, source: 'auto_extract',
        contentStruct: { summary: content.slice(0, 80), specificity, expired_candidate_id: c.id },
        confidence: unit.confidence, impactScore: 0.3,
        importance: unit.importance, confidenceExplicit: unit.confidence_explicit,
        tier: 'cold', salience: salienceOf(unit, { now }), decayClass: 'year',
        entityIds: Array.isArray(p.entity_ids) ? p.entity_ids : (p.entity_id ? [p.entity_id] : []),
        writeOrigin: 'chat_provisional', status: 'provisional', evidence: c.evidence,
        embed: false,
      });
      if (!item) { skipped += 1; continue; } // 遗忘指纹
      store.updateCapture(userId, c.id, {
        episode_id: episode?.id || null, memory_item_id: item.id,
        tier: 'cold', inbox: false, cold_converted_at: now.toISOString(),
      });
      converted += 1;
      Metrics.incr(`memory_route_${c.kind}_expired_to_cold`);
    } catch (e) {
      console.warn('[capture-expiry] convert failed:', e?.message || e);
      skipped += 1;
    }
  }
  return { expired: expired.length, converted, skipped };
}

export default { convertExpiredCaptures, coldContentOf };
