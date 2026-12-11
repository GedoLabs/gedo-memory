// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (c) 2026 GEDO PTE. LTD.
/**
 * 纠正取代。
 *
 * 用户说「不是北京，我现在住上海」时，此前会发生什么：抽出一条「住上海」的新记忆，
 * 而「住北京」原封不动留在库里。两条并存，检索按相关度各凭本事，模型下次说哪个看运气。
 * 用户以为自己纠正过了——他确实纠正过了，只是系统没当回事。
 *
 * 这里做的事很小：**找出被推翻的那几条**，让确认卡把它们摆出来，用户点「收下」时
 * 一起结掉。三条纪律：
 *
 *   · **纠正永远进待确认**，不走自动收下。它有破坏性——收下等于让旧记忆退场，
 *     这种事不该由模型的一次判断独自决定。
 *   · **取代不是删除**。旧条标 `superseded` + `superseded_by` + `expired_at`
 *     （R2「失效不删除」），检索默认排除，详情页仍查得到「曾经住北京」。
 *   · **候选靠语义找、靠规则否**。召回用向量/关键词，但「不同的数值、日期、
 *     关键限定词」一律不判为取代（Graphiti 规则，归集 §11.4）——「跑了 5 公里」
 *     与「跑了 10 公里」是两次跑步，不是一次纠正。
 */

import { getMemoryStore } from './store/index.mjs';
import { isNearDuplicate, numbersOrDatesDiffer, factValuesConflict } from '../lib/dedup.mjs';

const { listEpisodes, setEpisodeFlag } = getMemoryStore();

/** 候选池上限：纠正针对的是「最近说过的那件事」，翻遍全库既慢又容易误伤。 */
const SCAN_LIMIT = 300;
/** 相似度下限：低于此不认为在说同一件事。 */
const MIN_SIMILARITY = 0.45;
/** 一次纠正最多取代几条：多于此说明判定跑偏了，宁可少动。 */
const MAX_TARGETS = 3;

/**
 * 两条内容是否「同一件事的新旧两个说法」。
 *
 * 判据刻意保守：相似但**数字或日期不同**的一律否掉。这是最容易出错的一类——
 * 「体重 70 公斤」与「体重 65 公斤」措辞几乎一样，取代它是对的；而「跑了 5 公里」
 * 与「跑了 10 公里」措辞也几乎一样，取代它是**吃掉一条真实记录**。两者的差别不在
 * 文本里，在语义里，所以这一层不猜：数字不同就交给用户在确认卡上决定。
 */
export function looksSuperseded(oldContent, newContent) {
  if (!oldContent || !newContent) return false;
  if (!isNearDuplicate(oldContent, newContent, MIN_SIMILARITY)) return false;
  // 双方都带数字 / 日期且不完全一致 → 交给用户。判据与去重同源（lib/dedup.mjs）：
  // 去重靠它认出「值变了，不是复述」，这里靠它认出「值变了，不一定是纠正」。
  return !numbersOrDatesDiffer(oldContent, newContent);
}

/**
 * 找出这条纠正推翻了哪几条既有记忆。
 *
 * @param {string} userId
 * @param {{ content: string, hint?: string|null, dimensions?: string[], entityIds?: string[] }} candidate
 * @returns {{ id: string, content: string, created_at: string }[]}
 */
export function findSupersedeTargets(userId, { content, hint = null, dimensions = [], entityIds = [] }) {
  if (!content) return [];
  // 整理器 v2（MEMORY_ORGANIZER）：模型概括的「被纠正的旧说法」（corrects_hint）当第二段查询词——
  // 「我现在住上海了」与「住在北京」措辞上不近，但 hint「住北京」近；此前这个字段抽出来从没人读。
  const hintText = typeof hint === 'string' && hint.trim() ? hint.trim() : null;
  let pool;
  try {
    pool = listEpisodes(userId, { limit: SCAN_LIMIT, includeExcluded: true });
  } catch {
    return [];
  }
  const dims = new Set(dimensions || []);
  const ents = new Set(entityIds || []);
  return pool
    // 已经退场的不再取代一次
    .filter((ep) => ep.status !== 'superseded')
    // 同维度或同实体优先——纠正总是关于同一件事，跨领域的相似措辞多半是巧合
    .filter((ep) => {
      if (!dims.size && !ents.size) return true;
      const epDims = new Set(ep.dimensions || []);
      const epEnts = new Set(ep.entity_ids || []);
      return [...dims].some((d) => epDims.has(d)) || [...ents].some((e) => epEnts.has(e));
    })
    .filter((ep) => looksSuperseded(ep.content_raw, content) || (hintText && looksSuperseded(ep.content_raw, hintText)))
    .slice(0, MAX_TARGETS)
    .map((ep) => ({ id: ep.id, content: String(ep.content_raw || '').slice(0, 120), created_at: ep.created_at }));
}

/**
 * 值冲突（分级存储 §4.3 路由表「与既有碎片近重复但值不同」那一行）：措辞几乎一样、数字 / 日期 / 否定词 /
 * 关键实词却换了——「体重 78 公斤」vs「体重 71 公斤」、「住北京」vs「住上海」。这不是重复（去重已经按值放行，
 * ASSESSMENT P2），也不是模型标出来的纠正；是**值得问**的：两边原话并排摆给用户裁决，不自动取代也不各存一份。
 * 与 findSupersedeTargets 同一个池与同一道「同维度 / 同实体」筛子。值的比较用 factValuesConflict，不用去重那条
 * factValuesDiffer——后者把换说法也算「值不同」，开发集里标出的冲突几乎全是同一件事的两种说法。
 *
 * @returns {{ id: string, content: string, created_at: string }[]}
 */
export function findValueConflicts(userId, { content, dimensions = [], entityIds = [] }) {
  if (!content) return [];
  let pool;
  try {
    pool = listEpisodes(userId, { limit: SCAN_LIMIT, includeExcluded: true });
  } catch {
    return [];
  }
  const dims = new Set(dimensions || []);
  const ents = new Set(entityIds || []);
  return pool
    .filter((ep) => !ep.status || ep.status === 'active' || ep.status === 'provisional')
    .filter((ep) => {
      if (!dims.size && !ents.size) return true;
      const epDims = new Set(ep.dimensions || []);
      const epEnts = new Set(ep.entity_ids || []);
      return [...dims].some((d) => epDims.has(d)) || [...ents].some((e) => epEnts.has(e));
    })
    .filter((ep) => isNearDuplicate(ep.content_raw, content) && factValuesConflict(ep.content_raw, content))
    .slice(0, MAX_TARGETS)
    .map((ep) => ({ id: ep.id, content: String(ep.content_raw || '').slice(0, 120), created_at: ep.created_at }));
}

/**
 * 执行取代：旧条退场、新条记账。
 *
 * 「失效不删除」（R2）：旧条只是不再进检索，正文与它的证据都还在——用户仍能看到
 * 「你曾经说过住北京，2026-09-07 纠正为上海」。删掉它等于把纠正这件事本身也抹了。
 *
 * @returns {number} 实际取代了几条
 */
export function applySupersede(userId, { newEpisodeId, targetIds = [], actor = 'user' }) {
  if (!newEpisodeId || !targetIds.length) return 0;
  const now = new Date().toISOString();
  let n = 0;
  for (const id of targetIds.slice(0, MAX_TARGETS)) {
    if (id === newEpisodeId) continue;
    try {
      const patched = setEpisodeFlag(userId, id, {
        status: 'superseded',
        superseded_by: newEpisodeId,
        // status 是给检索用的去规范化投影，expired_at 才是 R2 的正式记账；
        // 两个一起写，将来谁按哪一个查都对得上。
        expired_at: now,
      }, { actor });
      if (patched) n += 1;
    } catch (e) {
      console.warn('[supersede] 标记失败', id, e?.message || e);
    }
  }
  if (n) {
    try { setEpisodeFlag(userId, newEpisodeId, { supersedes: targetIds.slice(0, MAX_TARGETS) }); }
    catch { /* 新条记账失败不影响旧条已退场 */ }
  }
  return n;
}

/**
 * 把一个被改掉的旧版本恢复成当前版本（NOWLEDGE R3-c）：旧版回到 active，此刻的当前版退成被它取代。
 *
 * 只对「当前版还在」的链成立——删当前版＝整条链一起删（capture.mjs deleteEpisodeWithHistory），删完就没有
 * 可恢复的了。当前版沿 superseded_by 往后找（最多 32 跳，防环）。
 *
 * 不往旧版的 supersedes 里加当前版：那会让链成环，沿 supersedes 往回走的人（删除连带旧版）会绕圈。
 * 关系只记一个方向（当前版 superseded_by → 旧版），流水里另记一条 restore。
 *
 * @returns {{ ok: true, restored: string, demoted: string } | { ok: false, error: 'not_found'|'not_superseded'|'no_current' }}
 */
export function restoreVersion(userId, { episodeId, actor = 'user' }) {
  const all = listEpisodes(userId, { limit: 100000, includeExcluded: true, includeSuperseded: true }) || [];
  const byId = new Map(all.map((e) => [e.id, e]));
  const old = byId.get(String(episodeId));
  if (!old) return { ok: false, error: 'not_found' };
  if (old.status !== 'superseded') return { ok: false, error: 'not_superseded' };
  let cur = old;
  const seen = new Set([old.id]);
  for (let i = 0; i < 32 && cur?.superseded_by && !seen.has(cur.superseded_by); i++) {
    seen.add(cur.superseded_by);
    cur = byId.get(cur.superseded_by);
  }
  if (!cur || cur.id === old.id || !['active', 'provisional'].includes(cur.status || 'active')) return { ok: false, error: 'no_current' };
  const now = new Date().toISOString();
  setEpisodeFlag(userId, old.id, { status: 'active', superseded_by: null, expired_at: null }, { actor, op: 'restore' });
  setEpisodeFlag(userId, cur.id, { status: 'superseded', superseded_by: old.id, expired_at: now }, { actor });
  return { ok: true, restored: old.id, demoted: cur.id };
}

export default { looksSuperseded, findSupersedeTargets, findValueConflicts, applySupersede, restoreVersion };
