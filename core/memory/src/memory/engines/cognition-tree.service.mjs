// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (c) 2026 GEDO PTE. LTD.
/**
 * 认知树 → 个人知识树 / 思维树 (Knowledge Tree) — PHASE_2026-08 §3 (v3).
 * 设计定稿。
 *
 * 从记忆碎片 + 画像技能里，确定性地提炼出一棵
 *   根(原则/价值) → 主干(领域框架) → 枝(技能族) → 叶(具体技能/知识点) → 果(思维模型)
 * 的知识树；记忆碎片仅作叶子的证据(出处)，生命之花八维仅作分类标签。
 *
 * 离线确定性骨架（本文件）；叶的证据按技能认（skill-evidence.mjs：标签 / 原文 / 向量相近，
 * 嵌入服务不在时只剩前两档）；LLM 可选提炼在 Phase 3 叠加。数据范围仅限能力/技能相关
 * 信号——不纳入知识库主题(collections) 与图鉴实体(entities)。
 */

import { createHash } from 'node:crypto';
import { getMemoryStore } from '../store/index.mjs';
import { LIFE_DIMENSIONS } from '../types.mjs';
import { getLLMRouter } from '../../llm/router.mjs';
import { Store } from '../../lib/store.mjs';
import { outputLanguageDirective } from '../../lib/language.mjs';
import { indexEpisodes, matchSkillEvidence, semanticCapable, semanticSkillHits } from './skill-evidence.mjs';

const memStore = getMemoryStore();
const store = Store();
const safe = (fn, dflt) => { try { const v = fn(); return v == null ? dflt : v; } catch { return dflt; } };

const RECENT_WINDOW_MS = 90 * 86400000;
const EVIDENCE_PER_LEAF = 6;
const CROSS_PER_LEAF = 4;
// 证据口径的版本。缓存里的树不是这一版就重派生——连 LLM 提炼过的也一样（提炼结果按 id 带过去，
// 见 carryRefinement）。2 = 10-17 按技能认证据（skill-evidence.mjs），不再按维度整批发。
const EVIDENCE_V = 2;
// 上一轮没拿到语义档（嵌入服务超时 / 没起来）时，过多久再补一次。
const SEMANTIC_RETRY_MS = 30 * 60 * 1000;

// Dreyfus 5 stages (低→高)。
const LEVELS = ['novice', 'advanced_beginner', 'competent', 'proficient', 'expert'];
function levelOf(m) {
  if (m < 0.2) return LEVELS[0];
  if (m < 0.4) return LEVELS[1];
  if (m < 0.6) return LEVELS[2];
  if (m < 0.8) return LEVELS[3];
  return LEVELS[4];
}
const clamp01 = (x) => Math.max(0, Math.min(1, x));

function slug(s) {
  return String(s || '').trim().toLowerCase()
    .replace(/\s+/g, '-')
    .replace(/[^\w\u4e00-\u9fa5-]/g, '')
    .slice(0, 60) || 'x';
}
const norm = (s) => String(s || '').trim().toLowerCase();

function episodeSortMs(ep) {
  const et = ep.event_time;
  if (et && et.value) {
    const m = String(et.value).match(/^(\d{4})(?:-(\d{2}))?/);
    if (m) return Date.UTC(Number(m[1]), m[2] ? Number(m[2]) - 1 : 6, 1);
  }
  const c = ep.created_at ? new Date(ep.created_at).getTime() : 0;
  return Number.isNaN(c) ? 0 : c;
}

// 叶的来源：八维 skills + skill_graph 两端，按出现先后（派生与语义预取共用这一份）。
function skillSourcesOf(profile) {
  const ci = profile.core_identity || {};
  const sm = profile.semantic_memory || {};
  const out = [];
  for (const dim of LIFE_DIMENSIONS) {
    for (const s of (sm.dimensions?.[dim]?.skills || [])) out.push({ label: s, dim });
  }
  for (const e of (ci.expertise?.skill_graph || [])) { out.push({ label: e?.from, dim: null }); out.push({ label: e?.to, dim: null }); }
  const no = new Set((sm.own_skills || []).filter((s) => !s.dimension).map((s) => norm(s.label)));   // 你说过不算的
  return out.filter((x) => typeof x.label === 'string' && norm(x.label) && !no.has(norm(x.label)));
}

// 掌握度（设计文档 §4.2 第 4 步）：证据量与近因都走饱和曲线 1 − e^(−x/k)，不再是 min(1, x/6) 那种到 6 条就封顶的
// 折线——封顶让「证据够多」的技能全落在同一个数上。x 是按档加权后的条数（skill-evidence.mjs）。
const EVIDENCE_K = 5; // 加权 1 条 → 0.18，5 条 → 0.63，12 条 → 0.91
const RECENT_K = 3;   // 近 90 天加权 1 条 → 0.28，3 条 → 0.63
const saturate = (x, k) => 1 - Math.exp(-x / k);
function masteryOf(matches, now) {
  if (!matches.length) return 0.15;
  let wTotal = 0; let wRecent = 0; let wImpact = 0;
  for (const { ep, weight } of matches) {
    wTotal += weight;
    if (ep.created_at && (now - new Date(ep.created_at).getTime()) <= RECENT_WINDOW_MS) wRecent += weight;
    wImpact += weight * (typeof ep.impact_score === 'number' ? ep.impact_score : 0.5);
  }
  const m = 0.15 + 0.5 * saturate(wTotal, EVIDENCE_K) + 0.2 * saturate(wRecent, RECENT_K) + 0.15 * (wImpact / wTotal);
  return Math.round(clamp01(m) * 100) / 100;
}

// ── 派生 ───────────────────────────────────────────────────────────
// 结构（根 / 干 / 枝 / 叶 / 果）是确定性的；叶的证据另有一档语义匹配要调嵌入服务，所以先异步把它
// 取好，再同步拼树。取不到（模型没标定 / 服务不可用 / 超预算）就只用 direct / lexical 两档。
async function deriveTree(userId) {
  const profile = safe(() => memStore.getProfile(userId), {}) || {};
  const episodes = safe(() => memStore.listEpisodes(userId, { limit: 5000 }), []) || [];
  const labels = skillSourcesOf(profile).map((x) => x.label);
  const semantic = labels.length && episodes.length
    ? await semanticSkillHits(userId, labels, { population: episodes.length }).catch(() => null)
    : null;
  return assembleTree({ profile, episodes, semantic });
}

function assembleTree({ profile, episodes, semantic }) {
  const ci = profile.core_identity || {};
  const sm = profile.semantic_memory || {};
  const now = Date.now();

  const nodes = [];
  const links = [];

  // ── 根 root：原则 / 价值 / 自我洞察 ──────────────────────────────
  const principles = [];
  for (const v of (ci.values?.top_priorities || [])) if (typeof v === 'string' && v.trim()) principles.push(v.trim());
  const selfInsight = typeof ci.self_insight === 'string' ? ci.self_insight : (ci.self_insight?.summary || null);
  if (selfInsight) principles.push(String(selfInsight).slice(0, 120));
  const root = { id: 'root', kind: 'root', depth: 0, parent_id: null, label: ci.name || null, principles, note: null };
  nodes.push(root);

  // ── 收集技能（叶候选）：dimensions[*].skills + expertise.skill_graph 节点 ──
  const leafByKey = new Map(); // normKey -> leaf node
  const addLeaf = (label, dim) => {
    const key = norm(label);
    if (!key) return null;
    if (leafByKey.has(key)) {
      const ex = leafByKey.get(key);
      if (!ex.dim && dim) ex.dim = dim; // 补维度
      return ex;
    }
    const leaf = {
      id: `leaf:${slug(label)}`, kind: 'leaf', depth: 3, parent_id: null,
      label, dim: dim || null, mastery: 0, level: LEVELS[0],
      evidence_count: 0, recent: 0, evidence: [], tags: [], note: null,
    };
    leafByKey.set(key, leaf);
    return leaf;
  };
  for (const { label, dim } of skillSourcesOf(profile)) addLeaf(label, dim);

  // ── 领域（主干）：expertise.domains + 有技能的维度 + 兜底 other ──────
  const trunks = new Map(); // trunkId -> node
  const ensureTrunk = (id, { label = null, dim = null } = {}) => {
    if (!trunks.has(id)) {
      const t = { id, kind: 'trunk', depth: 1, parent_id: 'root', label, dim, summary: '', note: null };
      trunks.set(id, t);
      nodes.push(t);
      links.push({ source: 'root', target: id, kind: 'hierarchy', weight: 1 });
    }
    return trunks.get(id);
  };
  // 维度主干
  const dimTrunkId = (dim) => `trunk:dim:${dim}`;
  for (const dim of LIFE_DIMENSIONS) {
    if ((sm.dimensions?.[dim]?.skills || []).length) ensureTrunk(dimTrunkId(dim), { dim });
  }
  // 领域主干（专业领域）
  for (const d of (ci.expertise?.domains || [])) {
    if (d?.domain) ensureTrunk(`trunk:dom:${slug(d.domain)}`, { label: String(d.domain) });
  }

  // skill_graph 邻接（按 leaf id）
  const adj = new Map();
  const leafIdOf = (label) => leafByKey.get(norm(label))?.id || null;
  for (const e of (ci.expertise?.skill_graph || [])) {
    const a = leafIdOf(e?.from); const b = leafIdOf(e?.to);
    if (!a || !b || a === b) continue;
    if (!adj.has(a)) adj.set(a, new Set());
    if (!adj.has(b)) adj.set(b, new Set());
    adj.get(a).add(b); adj.get(b).add(a);
  }

  // ── 证据 + 掌握度：把碎片挂到叶（仅作证据/出处）─────────────────────
  // 按技能认证据（skill-evidence.mjs）：标签 / 原文 / 换了说法的同一件事；「只是同一维度」不算。
  const indexed = indexEpisodes(episodes);
  const leavesByEp = new Map(); // episodeId -> leafId[]（横向关联的共现）
  for (const leaf of leafByKey.values()) {
    const matches = matchSkillEvidence(leaf.label, indexed, semantic?.get(norm(leaf.label)) || null);
    // 最相关的在前，同档按发生时间新→旧
    matches.sort((a, b) => b.weight - a.weight || episodeSortMs(b.ep) - episodeSortMs(a.ep));
    const matched = matches.map((m) => m.ep);
    for (const e of matched) {
      if (!leavesByEp.has(e.id)) leavesByEp.set(e.id, []);
      leavesByEp.get(e.id).push(leaf.id);
    }
    leaf.evidence = matched.slice(0, EVIDENCE_PER_LEAF).map((e) => ({ id: e.id, content: (e.content_raw || '').slice(0, 140), event_time: e.event_time || null }));
    leaf.evidence_count = matched.length;
    leaf.recent = matched.filter((e) => e.created_at && (now - new Date(e.created_at).getTime()) <= RECENT_WINDOW_MS).length;
    leaf.mastery = masteryOf(matches, now);
    leaf.level = levelOf(leaf.mastery);
    // 标签：自身维度 + 证据里出现最多的维度（去重，至多 3）
    const tagCount = new Map();
    if (leaf.dim) tagCount.set(leaf.dim, 3);
    for (const e of matched) for (const d of (Array.isArray(e.dimensions) ? e.dimensions : [])) if (LIFE_DIMENSIONS.includes(d)) tagCount.set(d, (tagCount.get(d) || 0) + 1);
    leaf.tags = [...tagCount.entries()].sort((a, b) => b[1] - a[1]).slice(0, 3).map(([k]) => k);
  }

  // ── 叶归属主干（12-10 认知树改版）：自身维度 → 同名领域 → 证据里最多的维度 → skill_graph 邻居的主干 → 其它。
  // 以前没维度的技能（多来自 skill_graph）几乎全进「其它」，一个主干吞掉大半叶子，图挤成一条弧。
  const otherTrunkId = 'trunk:other';
  const domainTrunkOf = (leaf) => {
    for (const [id, t] of trunks) {
      if (t.label && (norm(t.label) === norm(leaf.label) || norm(leaf.label).includes(norm(t.label)))) return id;
    }
    return null;
  };
  const pending = [];
  for (const leaf of leafByKey.values()) {
    let trunkId = null;
    if (leaf.dim && trunks.has(dimTrunkId(leaf.dim))) trunkId = dimTrunkId(leaf.dim);
    if (!trunkId) trunkId = domainTrunkOf(leaf);
    if (trunkId) leaf._trunk = trunkId; else pending.push(leaf);
  }
  const leafById = new Map([...leafByKey.values()].map((l) => [l.id, l]));
  const neighborTrunk = (leaf) => {
    const votes = new Map();
    for (const nb of (adj.get(leaf.id) || [])) {
      const t = leafById.get(nb)?._trunk;
      if (t && t !== otherTrunkId) votes.set(t, (votes.get(t) || 0) + 1);
    }
    return [...votes.entries()].sort((x, y) => y[1] - x[1])[0]?.[0] || null;
  };
  // 先按证据维度，再按邻居（邻居可能也是刚归位的，多轮直到不再变）
  let rest = [];
  for (const leaf of pending) {
    const dim = (leaf.tags || []).find((d) => LIFE_DIMENSIONS.includes(d));
    if (dim) { ensureTrunk(dimTrunkId(dim), { dim }); leaf._trunk = dimTrunkId(dim); } else rest.push(leaf);
  }
  for (let changed = true; changed && rest.length;) {
    changed = false;
    const next = [];
    for (const leaf of rest) {
      const t = neighborTrunk(leaf);
      if (t) { leaf._trunk = t; changed = true; } else next.push(leaf);
    }
    rest = next;
  }
  for (const leaf of rest) { ensureTrunk(otherTrunkId, {}); leaf._trunk = otherTrunkId; }
  // 挂不上任何技能的专业领域不出图（以前是中间一圈空心圆）
  const usedTrunks = new Set([...leafByKey.values()].map((l) => l._trunk));
  for (const [id] of [...trunks]) {
    if (usedTrunks.has(id) || !id.startsWith('trunk:dom:')) continue;
    trunks.delete(id);
    nodes.splice(nodes.findIndex((n) => n.id === id), 1);
    links.splice(links.findIndex((l) => l.target === id), 1);
  }

  // ── 枝：仅当某主干技能较多且 skill_graph 有 ≥2 连通分量时才分枝，否则叶直挂主干 ──
  const trunkLeaves = new Map();
  for (const leaf of leafByKey.values()) {
    if (!trunkLeaves.has(leaf._trunk)) trunkLeaves.set(leaf._trunk, []);
    trunkLeaves.get(leaf._trunk).push(leaf);
  }
  function components(leaves) {
    const idset = new Set(leaves.map((l) => l.id));
    const seen = new Set(); const comps = [];
    for (const l of leaves) {
      if (seen.has(l.id)) continue;
      const stack = [l.id]; const comp = [];
      seen.add(l.id);
      while (stack.length) {
        const cur = stack.pop(); comp.push(cur);
        for (const nb of (adj.get(cur) || [])) if (idset.has(nb) && !seen.has(nb)) { seen.add(nb); stack.push(nb); }
      }
      comps.push(comp);
    }
    return comps;
  }
  for (const [trunkId, leaves] of trunkLeaves) {
    const comps = components(leaves).filter((c) => c.length >= 2);
    const useBranches = leaves.length > 8 && comps.length >= 2;
    if (!useBranches) {
      // 叶直挂主干
      for (const leaf of leaves) { leaf.parent_id = trunkId; links.push({ source: trunkId, target: leaf.id, kind: 'hierarchy', weight: 1 }); }
    } else {
      const inComp = new Set();
      comps.forEach((comp, i) => {
        const bId = `branch:${trunkId}:${i}`;
        nodes.push({ id: bId, kind: 'branch', depth: 2, parent_id: trunkId, label: null, summary: '', note: null });
        links.push({ source: trunkId, target: bId, kind: 'hierarchy', weight: 1 });
        for (const lid of comp) {
          inComp.add(lid);
          const leaf = leaves.find((x) => x.id === lid);
          leaf.parent_id = bId; links.push({ source: bId, target: lid, kind: 'hierarchy', weight: 1 });
        }
      });
      const rest = leaves.filter((l) => !inComp.has(l.id));
      if (rest.length) {
        const bId = `branch:${trunkId}:core`;
        nodes.push({ id: bId, kind: 'branch', depth: 2, parent_id: trunkId, label: null, summary: '', note: null, core: true });
        links.push({ source: trunkId, target: bId, kind: 'hierarchy', weight: 1 });
        for (const leaf of rest) { leaf.parent_id = bId; links.push({ source: bId, target: leaf.id, kind: 'hierarchy', weight: 1 }); }
      }
    }
  }

  for (const leaf of leafByKey.values()) nodes.push(leaf);

  // ── 横向关联 cross：skill_graph 边 + 同一碎片共现 ──────────────────
  const crossCount = new Map(); // leafId -> n
  const pushCross = (a, b, w) => {
    if (a === b) return;
    if ((crossCount.get(a) || 0) >= CROSS_PER_LEAF || (crossCount.get(b) || 0) >= CROSS_PER_LEAF) return;
    links.push({ source: a, target: b, kind: 'cross', weight: Math.round(w * 100) / 100 });
    crossCount.set(a, (crossCount.get(a) || 0) + 1);
    crossCount.set(b, (crossCount.get(b) || 0) + 1);
  };
  const seenPair = new Set();
  const pairKey = (a, b) => (a < b ? `${a}|${b}` : `${b}|${a}`);
  for (const e of (ci.expertise?.skill_graph || [])) {
    const a = leafIdOf(e?.from); const b = leafIdOf(e?.to);
    if (a && b && a !== b && !seenPair.has(pairKey(a, b))) { seenPair.add(pairKey(a, b)); pushCross(a, b, typeof e.strength === 'number' ? e.strength : 0.6); }
  }
  // 共现：同一碎片同时是两个叶的证据（按碎片先后）
  const leafList = [...leafByKey.values()];
  for (const ep of episodes) {
    const hit = leavesByEp.get(ep.id) || [];
    for (let i = 0; i < hit.length; i++) for (let j = i + 1; j < hit.length; j++) {
      const a = hit[i], b = hit[j];
      if (seenPair.has(pairKey(a, b))) continue;
      seenPair.add(pairKey(a, b)); pushCross(a, b, 0.4);
    }
  }

  // ── 果 fruit：思维模型 / 经验模式（从教训 + 决策提炼）─────────────
  let fi = 0;
  const addFruit = (text, refs) => {
    if (!text) return;
    nodes.push({ id: `fruit:${fi++}`, kind: 'fruit', depth: 3, parent_id: null, label: String(text).slice(0, 160), refs: refs.slice(0, 4), note: null });
  };
  const refsFor = (text) => {
    const low = norm(text);
    return leafList.filter((l) => norm(l.label).length >= 2 && low.includes(norm(l.label))).map((l) => l.id);
  };
  for (const fl of (sm.failure_learnings || []).slice(0, 6)) {
    const text = fl?.lesson || fl?.context;
    if (text) addFruit(text, refsFor(text));
  }
  const decisions = episodes.filter((e) => e.type === 'decision').sort((a, b) => episodeSortMs(b) - episodeSortMs(a)).slice(0, 4);
  for (const d of decisions) addFruit(d.content_raw, refsFor(d.content_raw));

  const leaves = nodes.filter((n) => n.kind === 'leaf');
  return {
    generated_at: new Date().toISOString(),
    // 派生时读到的画像版本（profile.updated_at），getKnowledgeTree 拿它判断缓存是否过期。
    profile_at: profile.updated_at || null,
    // 画像内容指纹：updated_at 只到毫秒，派生之后同一毫秒里又写了画像时它不变，单靠它会一直供旧树（12-09 CI 偶发红）。
    profile_sig: profileSig(profile),
    source: 'rules',
    version: 3,
    // 证据口径（EVIDENCE_V）与这一轮有没有拿到语义档；getKnowledgeTree 拿它们判断要不要重派生。
    evidence_v: EVIDENCE_V,
    evidence_mode: semantic ? 'semantic' : 'lexical',
    self: { name: ci.name || null, profession: ci.profession || null },
    layers: [
      { depth: 0, kind: 'root', radius: 0 },
      { depth: 1, kind: 'trunk', radius: 1 },
      { depth: 2, kind: 'branch', radius: 2 },
      { depth: 3, kind: 'leaf', radius: 3 },
    ],
    nodes,
    links,
    stats: {
      nodes: nodes.length,
      trunks: nodes.filter((n) => n.kind === 'trunk').length,
      branches: nodes.filter((n) => n.kind === 'branch').length,
      leaves: leaves.length,
      fruits: nodes.filter((n) => n.kind === 'fruit').length,
      cross_links: links.filter((l) => l.kind === 'cross').length,
      episodes: episodes.length,
    },
  };
}

// 画像内容（去掉 updated_at）的短哈希。同一份文件读两遍键序一样，JSON.stringify 足够稳定。
function profileSig(profile) {
  if (!profile || typeof profile !== 'object') return null;
  const { updated_at: _ignored, ...rest } = profile;
  return createHash('sha1').update(JSON.stringify(rest)).digest('hex').slice(0, 16);
}

// 画像跟派生时是不是同一版：时间戳与内容指纹都对得上才算。旧缓存没有指纹，只比时间戳。
function sameProfile(tree, profile) {
  if (!profile?.updated_at) return true;
  if (tree.profile_at !== profile.updated_at) return false;
  return !tree.profile_sig || tree.profile_sig === profileSig(profile);
}

// 重梳时保留用户在节点上写的「自己的思考」（按稳定 id）。
function applyPreservedNotes(tree, prev) {
  if (!prev || !Array.isArray(prev.nodes)) return;
  const noteById = new Map(prev.nodes.filter((n) => n && n.note).map((n) => [n.id, n.note]));
  for (const n of tree.nodes) if (noteById.has(n.id)) n.note = noteById.get(n.id);
}

// 证据口径换代 / 补语义档时，LLM 提炼过的树也要重派生；画像没变（结构一模一样，id 一一对应）
// 就把提炼结果按 id 带过去，别让用户点过的「AI 提炼」白点。画像变了结构可能已不同，不带。
function carryRefinement(tree, prev) {
  if (prev?.source !== 'llm' || !Array.isArray(prev.nodes)) return;
  if (!prev.profile_at || prev.profile_at !== tree.profile_at) return;
  if (prev.profile_sig && tree.profile_sig && prev.profile_sig !== tree.profile_sig) return;
  const prevById = new Map(prev.nodes.map((n) => [n.id, n]));
  for (const n of tree.nodes) {
    const p = prevById.get(n.id);
    if (!p || p.kind !== n.kind) continue;
    if (n.kind === 'trunk' && p.summary) n.summary = p.summary;
    if (n.kind === 'branch' && p.label) n.label = p.label;
    if (n.kind === 'fruit' && p.label) n.label = p.label;
  }
  tree.source = 'llm';
}

// 派生 + 保留提炼与笔记 + 落盘。
async function deriveAndCache(userId) {
  const tree = await deriveTree(userId);
  const prev = safe(() => memStore.getMindTree(userId), null);
  carryRefinement(tree, prev);
  applyPreservedNotes(tree, prev);
  memStore.saveMindTree?.(userId, tree);
  return tree;
}

// ── 可选 LLM 提炼（PHASE_2026-08 §3 / §4.6）：领域摘要 + 枝命名 + 果精炼 ──
// 强模型低频；离线或失败 → 原样返回 false（不改树）。
async function refineWithLLM(userId, tree) {
  const router = getLLMRouter();
  if (!router?.isAvailable?.()) return false;
  const lang = safe(() => store.getSettings(userId)?.language, undefined);

  const childLeaves = (trunkId) => tree.nodes.filter((n) => {
    if (n.kind !== 'leaf') return false;
    if (n.parent_id === trunkId) return true;
    const p = tree.nodes.find((x) => x.id === n.parent_id);
    return !!p && p.kind === 'branch' && p.parent_id === trunkId;
  }).map((n) => n.label);

  const trunks = tree.nodes.filter((n) => n.kind === 'trunk').map((tk) => ({ id: tk.id, skills: childLeaves(tk.id).slice(0, 12) }));
  const branches = tree.nodes.filter((n) => n.kind === 'branch').map((b) => ({ id: b.id, skills: tree.nodes.filter((n) => n.kind === 'leaf' && n.parent_id === b.id).map((n) => n.label).slice(0, 10) }));
  const fruits = tree.nodes.filter((n) => n.kind === 'fruit').map((f, i) => ({ i, text: f.label }));

  const sys = `你是个人知识管理教练。基于给定的技能分组，为「知识树」做精炼：
1) 为每个 trunk(领域) 写 ≤20 字的一句话领域概述 summary；
2) 为每个 branch(技能族) 起一个 ≤8 字的简短名字 label；
3) 把每条 fruit 提炼为一句「思维模型/经验模式」(model)，忠于原意、不编造。
只输出 JSON：{"trunks":[{"id","summary"}],"branches":[{"id","label"}],"fruits":[{"i","model"}]}。${outputLanguageDirective(lang)}`;

  let parsed;
  try {
    const res = await router.chat([
      { role: 'system', content: sys },
      { role: 'user', content: JSON.stringify({ trunks, branches, fruits }) },
    ], { json: true, temperature: 0.4, maxTokens: 1200 });
    const text = res?.content ?? res ?? '';
    parsed = typeof text === 'string' ? JSON.parse(text) : text;
  } catch { return false; }
  if (!parsed || typeof parsed !== 'object') return false;

  const byId = new Map(tree.nodes.map((n) => [n.id, n]));
  for (const tk of (parsed.trunks || [])) { const n = byId.get(tk?.id); if (n && n.kind === 'trunk' && tk.summary) n.summary = String(tk.summary).slice(0, 60); }
  for (const b of (parsed.branches || [])) { const n = byId.get(b?.id); if (n && n.kind === 'branch' && b.label) n.label = String(b.label).slice(0, 24); }
  const fruitNodes = tree.nodes.filter((n) => n.kind === 'fruit');
  for (const f of (parsed.fruits || [])) { const n = fruitNodes[f?.i]; if (n && f.model) n.label = String(f.model).slice(0, 160); }
  return true;
}

/**
 * 重梳并落盘知识树。useLLM 且 router 可用时叠加 LLM 提炼（离线自动回退规则）。
 * @param {string} userId
 * @param {object} [opts] { useLLM=false }
 */
export async function buildKnowledgeTree(userId, { useLLM = false } = {}) {
  const tree = await deriveTree(userId);
  if (useLLM) {
    const ok = await refineWithLLM(userId, tree).catch(() => false);
    if (ok) tree.source = 'llm';
  }
  applyPreservedNotes(tree, safe(() => memStore.getMindTree(userId), null));
  memStore.saveMindTree?.(userId, tree);
  return tree;
}

// 缓存是否落后于画像。叶子全来自画像里的技能，画像改了（夜间整合 / 导入后补跑）树就该跟着变。
// 曾经缓存只在「没有」时才派生、之后永不失效：新账号第一次点开存下一棵空树，此后画像攒了
// 几十个技能也一直是空态——而空态页又没有「重梳」钮，用户没有任何出路。
// 按画像版本比相等、不比时间先后：画像写入与派生落在同一毫秒时，先后比较判不出来；
// 同一毫秒里连写两次画像时 updated_at 也不变，所以再比一道内容指纹（profile_sig）。
// 旧缓存没有 profile_at，会各重派生一次。LLM 提炼过的树不因画像变化自动覆盖（领域摘要 / 枝名会丢），
// 非空视图上有「重梳」钮自己刷新。
// 另两条不看画像：证据口径换了代（旧树里是按维度整批发的证据，同维度技能掌握度全一样），
// 以及上一轮没拿到语义档、嵌入服务现在可能已经回来了——这两条连 LLM 树也重派生（carryRefinement）。
function isStale(cached, userId) {
  if (!Array.isArray(cached?.nodes)) return true;
  if (cached.evidence_v !== EVIDENCE_V) return true;
  if (cached.evidence_mode === 'lexical' && cached.stats?.leaves && semanticCapable()) {
    const age = Date.now() - new Date(cached.generated_at || 0).getTime();
    if (!(age < SEMANTIC_RETRY_MS)) return true;
  }
  if (cached.source === 'llm' && cached.stats?.leaves) return false;
  const profile = safe(() => memStore.getProfile(userId), null);
  return !sameProfile(cached, profile);
}

// 同一用户同时来的几次读只派生一次（派生要嵌技能名，几秒的事）。
const _deriving = new Map();

/** 读缓存；无缓存或已过期则派生一份并落盘。 */
export async function getKnowledgeTree(userId) {
  const cached = safe(() => memStore.getMindTree(userId), null);
  if (cached && !isStale(cached, userId)) return cached;
  if (!_deriving.has(userId)) {
    _deriving.set(userId, deriveAndCache(userId).finally(() => _deriving.delete(userId)));
  }
  return _deriving.get(userId);
}

/** 给客户端的树：去掉只用来判缓存的画像指纹（它随画像里的时间戳变，不是给人看的）。 */
export function treeForClient(tree) {
  if (!tree || typeof tree !== 'object') return tree;
  const { profile_sig: _sig, ...rest } = tree;
  return rest;
}

/** 写入某节点的「自己的思考」笔记，随缓存持久化。 */
export async function setNodeNote(userId, nodeId, note) {
  const tree = await getKnowledgeTree(userId);
  const n = tree.nodes.find((x) => x.id === nodeId);
  if (!n) return null;
  n.note = note ? String(note).slice(0, 4000) : null;
  memStore.saveMindTree?.(userId, tree);
  return n;
}

export default { buildKnowledgeTree, getKnowledgeTree, setNodeNote, treeForClient };
