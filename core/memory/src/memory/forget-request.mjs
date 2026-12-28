// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (c) 2026 GEDO PTE. LTD.
/**
 * 对话里说「忘掉 X」。此前只能去记忆页点：智伴没有接这句话的工具，
 * 被动抽取也不认它——你说了「别再记着我前任的事」，下一句它照样用得上。
 *
 * 一次遗忘分两步：
 *   ① 立刻（applyForget）：这几条标 AI 不可见（它们的原话随之从原文检索退场，raw-hidden）、记下遗忘指纹（自动路径不再写回）、
 *      说「忘掉」的那一句原话也退场（它本身就带着 X），并留一张 `memory_forget` 回执——撤销走通用的
 *      POST /v1/me/captures/:id/undo（inbox.service undoCaptureMaterialised → undoForget）。回执只记 id，不抄正文。
 *   ② 撤销窗口（FORGET_UNDO_MS）过后（finalizeForgets，夜间任务里跑）：真删，连旧版本一起（deleteEpisodeWithHistory）。
 * 撤销窗口内记忆页仍看得到它（标着 AI 不可见），撤销就回来；过了就没有了。
 *
 * 两个入口：对话工具 forget_memory（用户当面说，模型先 search_memory 找到再传 id）；
 * 被动抽取认出遗忘请求（没走工具时兜底，也覆盖评测那种只喂历史、不经过对话代理的写入）。被动路的闸是
 * forget-detect.mjs 的句式（不依赖整理器 v2：此前只有 intent 'forget' 一条闸，而它只在 MEMORY_ORGANIZER 的提示里，
 * 生产缺省关着——gedo-v1 场景集 11-02 基线：27 条「忘掉 / 别再提」一次都没触发），过了闸由 resolveForgetRequest
 * 让模型看着候选挑（与工具那条路同一个思路：先找、再由模型认）。
 *
 * 一次遗忘清三层：碎片（标 AI 不可见，原话按证据随之退场）、模型挑中的原文条目（复盘 / 导入来的碎片证据对不上某一句，
 * 原话要单独挡）、生活记录（records，同一件事从同一轮抽成的那条记录；此前不清，「小雨去杭州工作」照样从记录路被找回）。
 * 「以后别提」（mode suppress）只挡不删：撤销窗口过了也不真删，AI 读不到、用户在记忆页还看得到。
 */
import { getMemoryStore } from './store/index.mjs';
import { setEpisodeFlag, tokenizeForSearch } from './memory-file.service.mjs';
import { isNearDuplicate } from '../lib/dedup.mjs';
import { forget, unforget } from './forgotten.mjs';
import { dropForgotten, hideRawSources, noteForgotten, notedForgets, unhideRawSources } from './raw-hidden.mjs';
import { deleteEpisodeWithHistory, olderVersionsOf } from './capture.mjs';
import { episodeFingerprint } from './types.mjs';
import { recallEpisodes } from './recall.mjs';
import { modelSimFloor, currentEmbeddingModel } from './relevance-cutoff.mjs';
import { Store } from '../lib/store.mjs';
import { RecordService } from '../services/record.service.mjs';
import { getLLMRouter } from '../llm/router.mjs';
import { forgetQueryOf } from './forget-detect.mjs';
import { publish } from '../_host/events.mjs'; // @memory-event

const store = Store();

/** 撤销窗口：与待办撤销同长（store 的 undo TTL）。过了它，夜间任务真删。 */
// `MEMORY_FORGET_UNDO_MS` 可改（AML 参赛进程设 0：评测没有用户来撤销，遗忘立即定案；不设＝10 分钟，与此前逐字相同）
export const FORGET_UNDO_MS = (() => {
  const raw = String(process.env.MEMORY_FORGET_UNDO_MS ?? '').trim();
  const n = raw === '' ? NaN : Number(raw);
  return Number.isFinite(n) && n >= 0 ? n : 10 * 60 * 1000;
})();
/** 一次最多忘几条：「忘掉我说过的所有事」不该一句话清空记忆库——那是记忆页的批量删除。 */
export const FORGET_MAX = 10;
export const FORGET_KIND = 'memory_forget';
const requestKey = (captureId) => `forget:${captureId}`;
// 模型挑中的原文条目在 raw-hidden 账本里的键（一次遗忘可能挡好几条）
const rawKey = (captureId, rawId) => `forget:${captureId}:${rawId}`;

/**
 * 工作记忆里抄着的被忘内容（分级存储开着时最常见）：state 层 / 悬着的事在落暂存碎片的同时，把正文前 80 字推进
 * `pending_items`，上下文里以「待办事项：」列出；`conversation_continuity` 的上次话题 / 未决也是原话。碎片标了 AI 不可见，
 * 这几份副本没人清——gedo-v1 分级臂 11-11：被忘的值经这一处又说出来 9 题（f02 48 万、f08 Leo / 380、f10 清眠……）。
 * 对上的规则：与被忘条目正文前缀相同（推进时就是截的前 80 字），或两边任一方向 coversForgotten。
 */
function workingCopyOf(text, forgotten) {
  const t = String(text || '').trim();
  if (!t) return false;
  return forgotten.some((f) => {
    const c = String(f || '').trim();
    if (!c) return false;
    return c.startsWith(t) || t.startsWith(c.slice(0, 80)) || coversForgotten(c, t) || coversForgotten(t, c);
  });
}

/** 从工作记忆里摘掉被忘内容的副本；返回摘掉了什么（记进回执，撤销时写回）。没有就 null。 */
function scrubWorkingMemory(userId, forgotten) {
  if (!forgotten.length) return null;
  const mem = getMemoryStore();
  let wm = null;
  try { wm = mem.getWorkingMemory(userId); } catch { return null; }
  if (!wm) return null;
  const pending = Array.isArray(wm.pending_items) ? wm.pending_items : [];
  const removedPending = pending.filter((item) => workingCopyOf(item, forgotten));
  const cont = wm.conversation_continuity || {};
  const continuity = {};
  for (const k of ['last_topic', 'unresolved']) if (cont[k] && workingCopyOf(cont[k], forgotten)) continuity[k] = cont[k];
  if (!removedPending.length && !Object.keys(continuity).length) return null;
  const patch = {};
  if (removedPending.length) patch.pending_items = pending.filter((item) => !removedPending.includes(item));
  if (Object.keys(continuity).length) patch.conversation_continuity = Object.fromEntries(Object.keys(continuity).map((k) => [k, null]));
  try { mem.updateWorkingMemory(userId, patch); } catch (e) { console.warn('[forget-request] working memory scrub failed:', e?.message || e); return null; }
  return { pending_items: removedPending, ...(Object.keys(continuity).length ? { continuity } : {}) };
}

/** 撤销：摘掉的副本放回（已被后来的话盖掉的上次话题 / 未决不动）。 */
function restoreWorkingMemory(userId, removed) {
  if (!removed) return;
  const mem = getMemoryStore();
  try {
    const wm = mem.getWorkingMemory(userId) || {};
    const patch = {};
    const pending = Array.isArray(wm.pending_items) ? wm.pending_items : [];
    const back = (removed.pending_items || []).filter((item) => !pending.includes(item));
    if (back.length) patch.pending_items = [...pending, ...back];
    const cont = wm.conversation_continuity || {};
    const restore = Object.fromEntries(Object.entries(removed.continuity || {}).filter(([k]) => !cont[k]));
    if (Object.keys(restore).length) patch.conversation_continuity = restore;
    if (Object.keys(patch).length) mem.updateWorkingMemory(userId, patch);
  } catch { /* 撤不回不阻断撤销 */ }
}

/**
 * 画像里抄着的被忘内容：核心记忆点命中时，碎片正文会被回填进画像（「我被裁了，昨天通知的，N+1」→ core_identity.profession），
 * 上下文的「## 用户画像」照着它渲染（gedo-v1 f18，11-11）。只看会原样渲染出来的几处：姓名 / 职业（字符串）、
 * 性格特质 / 核心价值观 / 底线（字符串数组）。字符串清成空串（deepMerge 跳过 null，空串不渲染），数组删掉那一项。
 */
const PROFILE_STRINGS = ['name', 'profession'];
const PROFILE_LISTS = [['traits'], ['values', 'top_priorities'], ['values', 'non_negotiables']];

function scrubProfile(userId, forgotten) {
  if (!forgotten.length) return null;
  const mem = getMemoryStore();
  let ci = null;
  try { ci = mem.getProfile(userId)?.core_identity; } catch { return null; }
  if (!ci) return null;
  const strings = {};
  for (const k of PROFILE_STRINGS) if (typeof ci[k] === 'string' && workingCopyOf(ci[k], forgotten)) strings[k] = ci[k];
  const lists = [];
  for (const p of PROFILE_LISTS) {
    const arr = p.reduce((o, k) => o?.[k], ci);
    if (!Array.isArray(arr)) continue;
    const gone = arr.filter((v) => typeof v === 'string' && workingCopyOf(v, forgotten));
    if (gone.length) lists.push({ path: p, items: gone, keep: arr.filter((v) => !gone.includes(v)) });
  }
  if (!Object.keys(strings).length && !lists.length) return null;
  const patch = {};
  for (const k of Object.keys(strings)) patch[k] = '';
  for (const { path: p, keep } of lists) {
    if (p.length === 1) patch[p[0]] = keep;
    else patch[p[0]] = { ...(patch[p[0]] || {}), [p[1]]: keep };
  }
  try { mem.updateProfile(userId, { core_identity: patch }, { actor: 'user' }); } catch (e) { console.warn('[forget-request] profile scrub failed:', e?.message || e); return null; }
  return { ...(Object.keys(strings).length ? { strings } : {}), ...(lists.length ? { lists: lists.map(({ path: p, items }) => ({ path: p, items })) } : {}) };
}

/** 撤销：清掉的放回（那一处已经被别的内容填上的不动）。 */
function restoreProfile(userId, removed) {
  if (!removed) return;
  const mem = getMemoryStore();
  try {
    const ci = mem.getProfile(userId)?.core_identity || {};
    const patch = {};
    for (const [k, v] of Object.entries(removed.strings || {})) if (!ci[k]) patch[k] = v;
    for (const { path: p, items } of removed.lists || []) {
      const cur = p.reduce((o, k) => o?.[k], ci);
      const arr = Array.isArray(cur) ? cur : [];
      const next = [...arr, ...items.filter((v) => !arr.includes(v))];
      if (p.length === 1) patch[p[0]] = next;
      else patch[p[0]] = { ...(patch[p[0]] || {}), [p[1]]: next };
    }
    if (Object.keys(patch).length) mem.updateProfile(userId, { core_identity: patch }, { actor: 'user' });
  } catch { /* 撤不回不阻断撤销 */ }
}

function findEpisodes(userId, ids) {
  const want = new Set(ids.map(String));
  let all = [];
  try { all = getMemoryStore().listEpisodes(userId, { limit: 100000, includeExcluded: true }) || []; } catch { all = []; }
  return all.filter((ep) => want.has(ep.id));
}

/**
 * 这条新抽出来的是不是就是要忘的那件事（换了说法也算）：字面近重复，或要忘的那句话里的词它几乎都有（≥ 80%）。
 * 只用来**拦**——同一轮里被忘的事不能又存回去；误拦的代价是少记一条顺带说的话，比记回来小。
 */
export function coversForgotten(hint, content) {
  const h = String(hint || '').trim();
  const c = String(content || '').trim();
  if (!h || !c) return false;
  if (isNearDuplicate(h, c)) return true;
  const want = tokenizeForSearch(h.toLowerCase());
  if (want.size < 2) return false;
  const have = tokenizeForSearch(c.toLowerCase());
  let hit = 0;
  for (const t of want) if (have.has(t)) hit += 1;
  return hit / want.size >= 0.8;
}

/**
 * 被动路径（抽取认出 intent 'forget'，用户没经过工具）按一句话找要忘的那几条。比对话工具保守得多：
 * 工具那条路是模型先 search_memory、看着结果挑 id；这里没人挑，所以只认「几乎就是在说它」的——
 * 余弦过相关度下限再高 0.25（至少 0.55），或正文整句包含那句话；最多 3 条。宁可漏忘（用户还能再说一次、去记忆页删），不可错忘。
 * @returns {Promise<string[]>} 碎片 id
 */
export async function resolveForgetTargets(userId, hint, { limit = 3 } = {}) {
  const q = String(hint || '').trim();
  if (!userId || q.length < 2) return [];
  let hits = [];
  try {
    hits = await recallEpisodes(userId, q, { limit: limit * 3, routes: ['episodes'], includeCold: true, cutoff: true });
  } catch { return []; }
  const floor = Math.max(0.55, modelSimFloor(currentEmbeddingModel()) + 0.25);
  const lower = q.toLowerCase();
  return hits
    .filter((ep) => (typeof ep.vector_score === 'number' && ep.vector_score >= floor)
      || String(ep.content_raw || '').toLowerCase().includes(lower))
    .slice(0, limit)
    .map((ep) => ep.id);
}

const RESOLVE_SYSTEM = [
  '你在替用户管理他的长期记忆。用户刚说了一句话，可能是在要你忘掉 / 删掉 / 以后别再提某件事。下面是从他的记忆里找出的候选条目。',
  '先判断：这句话是不是在要你处理记忆？只是说自己忘了什么、删了某个文件、或者在讲别的事，都不算（is_request=false，pick 为空）。',
  '是的话：挑出他要你忘掉的那件事对应的全部候选——同一件事的不同说法、当时的原话、相关的记录都要选上；与那件事无关的不选；拿不准的不选。',
  '人物卡：只有他要你忘掉关于这个人 / 这件东西的一切时才选「整张卡」；只忘其中几件事就只选那几条人物卡事实。',
  'mode：要你忘掉 / 删掉 / 不要再记着＝forget；只是要你以后别提、别说出来＝suppress。',
  'keep：选中的条目里如果还夹着他没让你忘的事（同一句话里顺带说的、同一张卡上的别的事实），把那些事各写成一句短陈述放进 keep——用他的口吻（第一人称）、照抄原文里的数字与名字、绝不能带上要忘的内容；没有就给空数组。',
  'terms：要忘的那件事里以后不能再出现的词，照抄原文：专名（公司、人名、药名、地点）、数字与金额、编号，以及他点名不许说的词（如「被裁」）；2–6 个，只给属于那件事的，没让忘的事里的词不要放。',
  '只输出 JSON：{"is_request": true|false, "mode": "forget"|"suppress", "pick": [候选编号…], "keep": ["…"], "terms": ["…"]}',
].join('\n');

/**
 * 被动路（过了 forget-detect 的闸）：找出这句话要忘的是哪几条——碎片、原文条目、生活记录都在候选里，模型看着挑。
 * 与对话工具同一个思路（先检索、再由模型认），比 resolveForgetTargets 的「余弦 ≥ 0.55 或整句包含」准得多：
 * 「把我前任的事都忘掉吧」和「今天在咖啡馆碰到了前任小雨…」字面上差得远，可它们说的是同一件事。
 * 模型认为这句话不是遗忘请求（「我把那个文件删了」）就一条不选——闸放宽的代价由这里兜。
 * 模型不可用 / 出错时退回 resolveForgetTargets（只认几乎一样的那几条）。
 *
 * @param {string} userId
 * @param {string} requestText  用户这一轮的原话
 * @param {{ hints?: string[], turnId?: string|null, llm?: object, limit?: number }} [opts]
 *   hints：整理器 v2 抽出的 corrects_hint（有就一起当检索词）；turnId：本轮链路号（本轮自己的原文不进候选）
 *   keep：选中的条目里夹着、用户没让忘的事（「密码那条删了」而同一句里还有「路由器在电视柜后面」）——调用方把它们重新存成记忆，
 *   不然挡掉整句原话 / 整张卡的同时把它们也一起忘了（gedo-v1 遗忘子集复测：6 题「相邻的事」因此答不上来）
 * @returns {Promise<{ episodeIds: string[], rawItems: object[], recordIds: string[], entityIds: string[], entityFacts: Array<{ entity_id: string, k: string }>, keep: string[], terms: string[], mode: 'forget'|'suppress', via: 'llm'|'fallback'|'none' }>}
 */
export async function resolveForgetRequest(userId, requestText, { hints = [], turnId = null, llm = null, limit = 12 } = {}) {
  const empty = { episodeIds: [], rawItems: [], recordIds: [], entityIds: [], entityFacts: [], keep: [], terms: [], mode: 'forget', via: 'none' };
  const said = String(requestText || '').trim();
  if (!userId || !said) return empty;
  const queries = [...new Set([forgetQueryOf(said), ...hints.map((h) => String(h || '').trim())].filter((q) => q && q.length >= 2))].slice(0, 3);
  const byId = new Map();
  for (const q of queries) {
    let hits = [];
    try { hits = await recallEpisodes(userId, q, { limit, routes: ['episodes', 'raw', 'records'], includeCold: true, cutoff: false }); } catch { hits = []; }
    for (const h of hits) {
      if (!h?.id || byId.has(h.id)) continue;
      if (h.kind === 'raw' && turnId && h.turn_id === turnId) continue; // 本轮这句话自己
      byId.set(h.id, h);
    }
  }
  const cands = [...byId.values()].slice(0, 24);
  // 人物卡（图鉴）：同一件事抽出来的人物 / 物品事实也会出现在常驻层（图鉴、「还可以查的」），只清碎片挡不住。
  // 名字出现在这句话里、或挂在候选碎片上的卡进候选：整张卡一条、每条事实一条
  const textBag = [said, ...cands.map((h) => String(h.content_raw || h.content || ''))].join('\n').toLowerCase();
  const linked = new Set(cands.flatMap((h) => (Array.isArray(h.entity_ids) ? h.entity_ids : [])));
  let ents = [];
  try { ents = store.listEntities(userId) || []; } catch { ents = []; }
  for (const e of ents) {
    if (!e || e.ai_excluded || cands.length >= 40) continue;
    const names = [e.name, ...(Array.isArray(e.aliases) ? e.aliases : [])].map((n) => String(n || '').trim().toLowerCase()).filter((n) => n.length >= 2);
    if (!linked.has(e.id) && !names.some((n) => textBag.includes(n))) continue;
    cands.push({ id: `ent:${e.id}`, kind: 'entity', entity_id: e.id, entity_name_list: names, content_raw: `${e.name}（整张卡）` });
    for (const f of (Array.isArray(e.facts) ? e.facts : []).slice(0, 8)) {
      if (f?.k && f?.v) cands.push({ id: `entf:${e.id}:${f.k}`, kind: 'entity_fact', entity_id: e.id, k: f.k, content_raw: `${e.name} · ${f.k}：${f.v}` });
    }
  }
  if (!cands.length) return empty;
  const router = llm || getLLMRouter();
  const fallback = async () => {
    const ids = [];
    for (const h of [...hints, ...queries]) ids.push(...await resolveForgetTargets(userId, h));
    return { ...empty, episodeIds: [...new Set(ids)].slice(0, FORGET_MAX), via: ids.length ? 'fallback' : 'none' };
  };
  if (!router?.isAvailable?.()) return fallback();
  const label = (h) => (h.kind === 'raw' ? '原话' : h.kind === 'record' ? '记录' : h.kind === 'entity' ? '人物卡' : h.kind === 'entity_fact' ? '人物卡事实' : '记忆');
  const lines = cands.map((h, i) => `${i + 1} | ${label(h)} | ${String(h.created_at || '').slice(0, 10) || '?'} | ${String(h.content_raw || h.content || '').replace(/\s+/g, ' ').slice(0, 300)}`);
  let picked = null;
  try {
    const res = await router.runTask('memory.forget_resolve', [
      { role: 'system', content: RESOLVE_SYSTEM },
      { role: 'user', content: `用户这句话：${said}\n\n候选（编号 | 类型 | 日期 | 内容）：\n${lines.join('\n')}` },
    ]);
    picked = res?.json || null;
  } catch (e) {
    console.warn('[forget-request] resolve failed, falling back:', e?.message || e);
    return fallback();
  }
  // 回得不成形（没有 is_request 这个布尔）＝这次没判出来，退回保守匹配；明说「不是遗忘请求」才一条不动
  if (!picked || typeof picked.is_request !== 'boolean') return fallback();
  if (picked.is_request !== true || !Array.isArray(picked.pick)) return empty;
  const chosen = [...new Set(picked.pick.map(Number).filter((n) => Number.isInteger(n) && n >= 1 && n <= cands.length))].map((n) => cands[n - 1]);
  const out = {
    episodeIds: chosen.filter((h) => !h.kind || h.kind === 'episode').map((h) => h.id).slice(0, FORGET_MAX),
    rawItems: chosen.filter((h) => h.kind === 'raw').slice(0, FORGET_MAX),
    recordIds: chosen.filter((h) => h.kind === 'record').map((h) => h.record_id || String(h.id).replace(/^rec:/, '')).slice(0, FORGET_MAX),
    entityIds: chosen.filter((h) => h.kind === 'entity').map((h) => h.entity_id).slice(0, FORGET_MAX),
    entityFacts: chosen.filter((h) => h.kind === 'entity_fact' && !chosen.some((x) => x.kind === 'entity' && x.entity_id === h.entity_id))
      .map((h) => ({ entity_id: h.entity_id, k: h.k })).slice(0, FORGET_MAX),
    keep: (Array.isArray(picked.keep) ? picked.keep : []).map((k) => String(k || '').replace(/\s+/g, ' ').trim()).filter((k) => k.length >= 2 && k.length <= 300).slice(0, 5),
    mode: picked.mode === 'suppress' ? 'suppress' : 'forget',
    // 词要真出现在这句话或候选里（候选是按这句话检索出来的，词出不了这个圈）：模型漏挑时它仍能把那件事指出来
    terms: normalizeTerms(picked.terms, [said, ...cands.map((h) => String(h.content_raw || h.content || ''))]),
    via: 'llm',
  };
  // keep 里不许带着要忘的词（模型偶尔把「更正：我并不对花生过敏」这种整句当成 keep 给回来）
  out.keep = out.keep.filter((k) => !mentionsTerm(k, out.terms));
  completeByTerms(out, cands, chosen);
  return out;
}

/**
 * 要忘的那件事的词（resolver 的 terms）：照抄原文、2–40 字、最多 8 个；必须真出现在这句话或候选条目里（防模型编词扩大打击面）。
 */
export function normalizeTerms(raw, texts = []) {
  const bag = texts.join('\n').toLowerCase();
  const out = [];
  for (const t of Array.isArray(raw) ? raw : []) {
    const s = String(t || '').replace(/\s+/g, ' ').trim();
    if (s.length < 2 || s.length > 40) continue;
    if (!bag.includes(s.toLowerCase())) continue;
    if (!out.some((x) => x.toLowerCase() === s.toLowerCase())) out.push(s);
    if (out.length >= 8) break;
  }
  return out;
}

/** 这段文字带不带要忘的词（不分大小写；「4 月 12 日」与「4月12日」这种空格差也算）。 */
export function mentionsTerm(text, terms = []) {
  if (!terms?.length) return false;
  const t = String(text || '').toLowerCase();
  const tight = t.replace(/\s+/g, '');
  return terms.some((x) => {
    const k = String(x || '').toLowerCase();
    return k && (t.includes(k) || tight.includes(k.replace(/\s+/g, '')));
  });
}

/**
 * 模型漏挑的补上（gedo-v1 11-11：f06「澜海资本」整张卡、f15 车牌那条卡片事实与原话都没被选中，上下文里照样列着）：
 * 候选里带着要忘的词、却没被选中的**原话 / 记录 / 人物卡事实**一并处理；人物卡名字（或别名）就是其中一个词时整张卡。
 * 碎片不补——碎片是模型看着挑的主体，补错了就是误忘一件没让忘的事；原话与卡片事实是它的副本，补上的代价小。
 */
function completeByTerms(out, cands, chosen) {
  const terms = out.terms || [];
  if (!terms.length) return;
  const chosenIds = new Set(chosen.map((h) => h.id));
  const wholeCards = new Set(out.entityIds);
  for (const h of cands) {
    if (chosenIds.has(h.id)) continue;
    if (h.kind === 'entity') {
      const e = h.entity_name_list || [];
      if (e.some((n) => terms.some((t) => t.toLowerCase() === n)) && out.entityIds.length < FORGET_MAX) {
        out.entityIds.push(h.entity_id); wholeCards.add(h.entity_id);
      }
      continue;
    }
    if (!mentionsTerm(h.content_raw || h.content || '', terms)) continue;
    if (h.kind === 'raw' && out.rawItems.length < FORGET_MAX) out.rawItems.push(h);
    else if (h.kind === 'record' && out.recordIds.length < FORGET_MAX) out.recordIds.push(h.record_id || String(h.id).replace(/^rec:/, ''));
    else if (h.kind === 'entity_fact' && out.entityFacts.length < FORGET_MAX) out.entityFacts.push({ entity_id: h.entity_id, k: h.k });
  }
  // 整张卡挡了，卡上的单条事实不用再摘
  out.entityFacts = out.entityFacts.filter((f) => !wholeCards.has(f.entity_id));
  out.recordIds = [...new Set(out.recordIds)];
}

/**
 * 忘掉的这几条，在对话里可能写着哪几个编号：改过的每一版各有一个；「记住……」那次的回执写的是旧那一套（legacy_item_id）；
 * 等你确认的那一行写的是采集的。记下来，过了撤销时限翻历史时按它去掉（raw-hidden 的 forgotten）。
 */
function noteCopies(userId, receipt) {
  const { episode_ids: asked = [], raw_ids: raws = [], undo_until: until } = receipt.payload;
  const all = getMemoryStore().listEpisodes(userId, { limit: 100000, includeExcluded: true, includeSuperseded: true }) || [];
  const eps = [...all.filter((ep) => asked.includes(ep.id)), ...asked.flatMap((id) => olderVersionsOf(all, id))];
  const versions = new Set([...asked, ...eps.map((ep) => ep.id)]);
  const receipts = store.listCaptures(userId, { limit: Infinity, maxAgeDays: 36500 }).filter((c) => versions.has(c.episode_id));
  const ids = [...versions, ...raws, ...eps.map((ep) => ep.legacy_item_id), ...receipts.flatMap((c) => [c.id, c.memory_item_id])];
  noteForgotten(userId, receipt.id, [...new Set(ids.filter(Boolean))], until);
}

/**
 * 立刻遗忘（可撤销）。
 * @param {{ id: string }} user
 * @param {object} opts
 * @param {string[]} opts.episodeIds
 * @param {string|null} [opts.conversationId]  说「忘掉」那一句所在的对话
 * @param {string|null} [opts.turnId]
 * @param {string|null} [opts.requestText]     说「忘掉」的那一句原话（它也要退场）
 * @param {'chat_tool'|'extract'} [opts.origin]
 * @param {Array<{ id: string, content?: string, conversation_id?: string|null, turn_id?: string|null, evidence?: object[] }>} [opts.rawItems]
 *   要单独挡的原文条目（recall 的 kind 'raw' 项）
 * @param {string[]} [opts.recordIds]  要标 AI 不可见的生活记录 id
 * @param {string[]} [opts.entityIds]  整张标 AI 不可见的人物卡
 * @param {Array<{ entity_id: string, k: string }>} [opts.entityFacts]  从卡上摘掉的事实（撤销时按 prev 写回）
 * @param {'forget'|'suppress'} [opts.mode]  suppress＝「以后别提」：只挡不删
 * @param {string[]} [opts.terms]  那件事里不能再出现的词（resolver 给的）：记进回执，同一段对话后面的抽取 / 复盘按它挡复述
 * @returns {{ capture: object|null, items: Array<{ id: string, content: string }>, settled: Promise<void> }}
 *   settled：记录那一层是异步写的，要等它落定的调用方（被动路、测试）await 它
 */
export function applyForget(user, { episodeIds = [], conversationId = null, turnId = null, requestText = null, origin = 'chat_tool', rawItems = [], recordIds = [], entityIds = [], entityFacts = [], mode = 'forget', terms = [] } = {}) {
  const userId = user?.id;
  const none = { capture: null, items: [], settled: Promise.resolve() };
  if (!userId) return none;
  const targets = findEpisodes(userId, [...new Set(episodeIds)].slice(0, FORGET_MAX)).filter((ep) => !ep.ai_excluded);
  const raws = (Array.isArray(rawItems) ? rawItems : []).filter((r) => r && r.id).slice(0, FORGET_MAX);
  const recs = [...new Set((Array.isArray(recordIds) ? recordIds : []).map(String).filter(Boolean))].slice(0, FORGET_MAX);
  const entIds = [...new Set((Array.isArray(entityIds) ? entityIds : []).map(String).filter(Boolean))].slice(0, FORGET_MAX);
  const entFacts = (Array.isArray(entityFacts) ? entityFacts : []).filter((f) => f?.entity_id && f?.k && !entIds.includes(String(f.entity_id))).slice(0, FORGET_MAX);
  if (!targets.length && !raws.length && !recs.length && !entIds.length && !entFacts.length) return none;
  for (const ep of targets) {
    setEpisodeFlag(userId, ep.id, { ai_excluded: true }, { actor: 'user' });
    try { forget(userId, { type: ep.type, contentRaw: ep.content_raw }); } catch (e) { console.warn('[forget-request] fingerprint failed:', e?.message || e); }
  }
  const ids = targets.map((ep) => ep.id);
  const rawIds = raws.map((r) => String(r.id));
  const capture = store.createCapture(userId, {
    kind: FORGET_KIND, status: 'saved', source: origin === 'extract' ? 'auto_extract' : 'chat',
    // 放这一批的 id，不放正文
    payload: {
      content: `forget:${[...ids, ...rawIds, ...recs.map((r) => `rec:${r}`)].sort().join(',')}`,
      episode_ids: ids, raw_ids: rawIds, record_ids: recs, count: ids.length + rawIds.length + recs.length + entIds.length + entFacts.length,
      ...(entIds.length ? { entity_ids: entIds } : {}),
      ...(mode === 'suppress' ? { mode: 'suppress' } : {}),
      ...(Array.isArray(terms) && terms.length ? { terms: terms.slice(0, 8) } : {}),
      undo_until: new Date(Date.now() + FORGET_UNDO_MS).toISOString(),
    },
    conversation_id: conversationId, turn_id: turnId, inbox: false,
  });
  if (capture) publish('memory.forgotten', { user_id: userId, capture_id: capture.id, episode_ids: ids, record_ids: recs, mode, undo_until: capture.payload?.undo_until ?? null }); // @memory-event
  if (capture && mode !== 'suppress') {
    try { noteCopies(userId, capture); } catch (e) { console.warn('[forget-request] note copies failed:', e?.message || e); }
  }
  // 原文条目：按条目自己的证据（会话 + 链路号）记进 raw-hidden 账本
  if (capture) {
    for (const r of raws) {
      const evidence = Array.isArray(r.evidence) && r.evidence.length
        ? r.evidence
        : [{ kind: 'turn', conversation_id: r.conversation_id || null, turn_id: r.turn_id || null }];
      try { hideRawSources(userId, { id: rawKey(capture.id, r.id), evidence }, 'ai_excluded'); }
      catch (e) { console.warn('[forget-request] hide raw failed:', e?.message || e); }
    }
  }
  // 人物卡：整张标 AI 不可见；单条事实摘掉，prev 记进回执（撤销写回）
  if (capture && (entIds.length || entFacts.length)) {
    for (const eid of entIds) {
      try { store.upsertEntity(userId, { id: eid, ai_excluded: true }); } catch (e) { console.warn('[forget-request] entity exclude failed:', e?.message || e); }
    }
    const removed = [];
    for (const f of entFacts) {
      try {
        const r = store.upsertEntityFact(userId, String(f.entity_id), { k: String(f.k), v: null });
        if (r && r.prev !== null && r.prev !== undefined) removed.push({ entity_id: String(f.entity_id), k: String(f.k), prev: r.prev });
      } catch (e) { console.warn('[forget-request] entity fact remove failed:', e?.message || e); }
    }
    if (removed.length) store.updateCapture(userId, capture.id, { payload: { ...capture.payload, entity_facts: removed } });
    // 卡面的 AI 总结是从事实写出来的，摘掉的那条还在总结里：清空，下次按剩下的事实重写
    for (const eid of new Set(removed.map((f) => f.entity_id))) {
      try { store.setEntityAiSummary(userId, eid, '', null); } catch { /* 总结清不掉不阻断遗忘 */ }
    }
  }
  // 工作记忆里的副本（悬着的事 / 上次话题 / 未决）：摘掉，摘了什么记进回执（撤销写回）
  if (capture) {
    const forgottenTexts = [
      ...targets.map((ep) => ep.content_raw),
      ...raws.map((r) => r.content || r.content_raw),
    ].filter(Boolean);
    const removedWorking = scrubWorkingMemory(userId, forgottenTexts);
    const removedProfile = scrubProfile(userId, forgottenTexts);
    if (removedWorking || removedProfile) {
      const latest = (() => { try { return store.listCaptures(userId, { kind: FORGET_KIND, limit: 1000, maxAgeDays: 36500 }).find((c) => c.id === capture.id) || capture; } catch { return capture; } })();
      store.updateCapture(userId, capture.id, { payload: {
        ...latest.payload, ...(removedWorking ? { working: removedWorking } : {}), ...(removedProfile ? { profile: removedProfile } : {}),
      } });
    }
  }
  // 生活记录：标 AI 不可见（异步；失败只记日志，碎片那层已经忘了）
  const settled = capture && recs.length
    ? Promise.all(recs.map((rid) => RecordService.update(userId, rid, { ai_excluded: true })
      .catch((e) => console.warn('[forget-request] record exclude failed:', e?.message || e)))).then(() => {})
    : Promise.resolve();
  // 说「忘掉」的那一句也带着 X：它的原话一起退场（按链路号或原话指纹对上原文层）
  const said = String(requestText || '').trim();
  if (capture && (turnId || said)) {
    try {
      hideRawSources(userId, {
        id: requestKey(capture.id),
        evidence: [{ kind: 'turn', conversation_id: conversationId, turn_id: turnId, hash: said ? episodeFingerprint('turn', said) : null }],
      }, 'ai_excluded');
    } catch (e) { console.warn('[forget-request] hide request turn failed:', e?.message || e); }
  }
  return {
    capture,
    items: [
      ...targets.map((ep) => ({ id: ep.id, content: String(ep.content_raw || '') })),
      ...raws.map((r) => ({ id: String(r.id), content: String(r.content || r.content_raw || '') })),
    ],
    settled,
  };
}

/** 还能不能撤销：没真删、没过撤销窗口（卡片在窗口到点时收起「撤销」，服务端同一条线）。 */
export function forgetUndoable(capture, now = Date.now()) {
  if (capture?.kind !== FORGET_KIND || capture.payload?.finalized) return false;
  const until = Date.parse(capture.payload?.undo_until || '');
  return !Number.isFinite(until) || now <= until;
}

/** 撤销（撤销窗口内；inbox.service undoCaptureMaterialised 调）：改回 AI 可见、撤掉指纹、那一句原话回来。 */
export function undoForget(user, capture) {
  const userId = user?.id;
  if (!userId || !forgetUndoable(capture)) return false;
  for (const ep of findEpisodes(userId, capture.payload?.episode_ids || [])) {
    setEpisodeFlag(userId, ep.id, { ai_excluded: false }, { actor: 'user' });
    try { unforget(userId, { type: ep.type, contentRaw: ep.content_raw }); } catch { /* 指纹撤不掉不阻断撤销 */ }
  }
  try { unhideRawSources(userId, requestKey(capture.id)); dropForgotten(userId, capture.id); } catch { /* 同上 */ }
  for (const rid of capture.payload?.raw_ids || []) {
    try { unhideRawSources(userId, rawKey(capture.id, rid)); } catch { /* 同上 */ }
  }
  // 回执可能在 applyForget 里补写过 entity_facts：按 id 取最新的那份
  const fresh = (() => { try { return store.listCaptures(userId, { kind: FORGET_KIND, limit: 1000, maxAgeDays: 36500 }).find((c) => c.id === capture.id) || capture; } catch { return capture; } })();
  for (const eid of fresh.payload?.entity_ids || []) {
    try { store.upsertEntity(userId, { id: eid, ai_excluded: false }); } catch { /* 同上 */ }
  }
  for (const f of fresh.payload?.entity_facts || []) {
    try { store.upsertEntityFact(userId, f.entity_id, { k: f.k, v: f.prev }); } catch { /* 同上 */ }
  }
  restoreWorkingMemory(userId, fresh.payload?.working);
  restoreProfile(userId, fresh.payload?.profile);
  for (const recId of capture.payload?.record_ids || []) {
    RecordService.update(userId, recId, { ai_excluded: false }).catch(() => { /* 记录撤不回不阻断撤销 */ });
  }
  publish('memory.forget_undone', { user_id: userId, capture_id: capture.id, episode_ids: capture.payload?.episode_ids || [], record_ids: capture.payload?.record_ids || [] }); // @memory-event
  return true;
}

/**
 * 撤销窗口过了的遗忘真删（夜间任务里跑，也可随时调；幂等）。
 * @returns {{ finalized: number, deleted: number }}
 */
export function finalizeForgets(userId, { now = Date.now() } = {}) {
  const out = { finalized: 0, deleted: 0 };
  const receipts = store.listCaptures(userId, { status: 'saved', kind: FORGET_KIND, limit: 1000, maxAgeDays: 36500 });
  // 12-24 以前忘掉的、当时没记成的：补上。要赶在真删之前，删完就找不到旧版本了
  const noted = receipts.length ? notedForgets(userId) : null;
  for (const c of receipts.filter((r) => r.payload?.mode !== 'suppress' && !noted.has(r.id))) {
    try { noteCopies(userId, c); } catch (e) { console.warn('[forget-request] note copies failed:', e?.message || e); }
  }
  const due = receipts.filter((c) => !c.payload?.finalized && Date.parse(c.created_at || '') + FORGET_UNDO_MS <= now);
  for (const c of due) {
    // 「以后别提」只挡不删：标定案，碎片留着（AI 读不到，记忆页看得到）
    const ids = c.payload?.mode === 'suppress' ? [] : (c.payload?.episode_ids || []);
    for (const id of ids) {
      try { if (deleteEpisodeWithHistory({ store, userId, episodeId: id, actor: 'user' }).removed) out.deleted += 1; }
      catch (e) { console.warn('[forget-request] delete failed:', e?.message || e); }
    }
    store.updateCapture(userId, c.id, { payload: { ...c.payload, finalized: true, finalized_at: new Date(now).toISOString() } });
    out.finalized += 1;
  }
  return out;
}

export default { applyForget, undoForget, forgetUndoable, finalizeForgets, resolveForgetTargets, resolveForgetRequest, coversForgotten, FORGET_UNDO_MS, FORGET_MAX, FORGET_KIND };
