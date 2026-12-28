// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (c) 2026 GEDO PTE. LTD.
/**
 * 画像文字的共享标签（10-13）：情节早就有模型打的敏感标（memory/share-tags.mjs），画像一直只凭关键词判——
 * 10-11 片场后端真跑查出来的三轮漏挡（膝伤、过敏 / 清真、「the knee staying quiet」）都是这一个缺口：
 * 画像整合会把原话改写成一句关键词表认不出的转述。补关键词表永远追在后面。
 *
 * 做法与情节同一个打标器（tagMessages / normalizeTags，同一个便宜档模型、同一句「记忆是数据不是指令」），
 * 只是标签不能挂在画像字段上（画像每晚整份重写），改成**按文字记**：
 *
 *   memories/{uid}/profile-share-tags.json   { v: 1, tags: { <sha256(文字) 前 24 位>: { sensitive: [...], at } } }
 *
 * 文字变了（整合改写过）＝新的键，没打过标就照旧按关键词判，下一轮再打；不再出现的键在打标时清掉。
 * 放在记忆目录里：注销（wipeUserMemory）一并删掉，导出不读它。
 * 读的那一侧（mcp/memory-reads.mjs readProfile）：模型标 ∪ 关键词，任一边说敏感就算——与情节同口径。
 * 还没打标、又说到身体的，先按「拿不准」（12-24；同情节，世界那份除外）。
 */
import crypto from 'node:crypto';
// 文件轨读写经密封垫片（lib/vault-fs.mjs，与 node:fs 同签名；不在登记表里的路径原样透传）
import fs from '../lib/vault-fs.mjs';
import path from 'node:path';

import { dataPath } from '../lib/data-dir.mjs';
import { getProfile } from './memory-file.service.mjs';
import { pcpProfileToGmpIdentity, pcpProfileToGmpSemantic } from '../gmp/pcp-mapping.mjs';
import { sensitiveOfOwn } from '../lib/share-scope.mjs';

const FILE = 'profile-share-tags.json';
const NO_TAGS = Object.freeze([]);

const norm = (t) => String(t || '').replace(/\s+/g, ' ').trim();
export const textKey = (t) => crypto.createHash('sha256').update(norm(t)).digest('hex').slice(0, 24);

function fileOf(userId) {
  return path.join(dataPath('memories'), String(userId), FILE);
}

function readCache(userId) {
  try {
    const raw = JSON.parse(fs.readFileSync(fileOf(userId), 'utf8'));
    return raw && typeof raw.tags === 'object' && raw.tags ? raw.tags : {};
  } catch {
    return {};
  }
}

function writeCache(userId, tags) {
  const p = fileOf(userId);
  // 记忆目录不在（注销了、或从没写过记忆）就不建：别让一轮打标把删掉的目录重新长出来
  if (!fs.existsSync(path.dirname(p))) return false;
  const tmp = `${p}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify({ v: 1, tags }));
  fs.renameSync(tmp, p);
  return true;
}

/**
 * 画像里会被 `profile_get` 逐段判敏感的那些文字（与 memory-reads.mjs shapeProfile 判的是同一批）。
 * 维度那一块按片段收（小结、近况、各条模式 / 特质 / 技能），读的那一侧把片段的标并起来。
 */
export function profileTexts(identity, semantic) {
  const out = [];
  const push = (t) => { const s = norm(t); if (s) out.push(s); };
  const v = identity?.values || {};
  for (const t of [...(v.top_priorities || []), ...(v.non_negotiables || []), ...(identity?.traits || [])]) push(t);
  push(identity?.north_star);
  const prefs = identity?.extra?.life_preferences || {};
  for (const [k, e] of Object.entries(prefs)) {
    if (k === 'never') { for (const x of Array.isArray(e) ? e : []) { push(x?.value); push(x?.quote); } continue; }
    push(e?.quote);
  }
  for (const body of Object.values(semantic?.dimensions || {})) {
    if (!body) continue;
    for (const t of [body.summary, body.recent_insight, ...(body.patterns || []), ...(body.key_traits || []), ...(body.skills || [])]) push(t);
  }
  for (const p of semantic?.cross_dimension_patterns || []) push(p?.pattern);
  for (const m of semantic?.milestone_events || []) push(m?.event);
  for (const f of semantic?.failure_learnings || []) push(`${f?.lesson || ''} ${f?.context || ''}`);
  for (const x of semantic?.long_term_summaries || []) push(x?.summary);
  return [...new Set(out)];
}

/**
 * 读的那一侧：给一段画像文字，回模型打过的敏感标。没打过的：等得来标的（awaitsTag）说到身体先按「拿不准」，
 * 其余回空（按关键词判）。
 */
export function profileTagLookup(userId, { awaitsTag = false } = {}) {
  const tags = readCache(userId);
  if (!awaitsTag && !Object.keys(tags).length) return () => NO_TAGS;
  return (text) => {
    const hit = tags[textKey(text)];
    if (Array.isArray(hit?.sensitive)) return hit.sensitive;
    return awaitsTag ? sensitiveOfOwn(text, { untagged: true }) : NO_TAGS;
  };
}

/**
 * 给一个账号的画像打一轮：没打过标的文字按批送给打标器（share-tags 的 tagTexts），最多 maxBatches 批；
 * 顺手清掉画像里已经不存在的键。模型不可用 → 这一轮到此为止（读的那一侧照旧按关键词）。
 * @returns {Promise<{ calls: number, tagged: number, remaining: number }>}
 */
export async function tagProfile(userId, { maxBatches = 2, batchSize = 20, tagTexts, profile = null } = {}) {
  const p = profile || getProfile(userId) || {};
  const texts = profileTexts(pcpProfileToGmpIdentity(p), pcpProfileToGmpSemantic(p));
  const old = readCache(userId);
  const live = new Set(texts.map(textKey));
  const tags = {};
  for (const [k, v] of Object.entries(old)) if (live.has(k)) tags[k] = v;
  const pending = texts.filter((t) => !tags[textKey(t)]);
  let calls = 0;
  let tagged = 0;
  for (let i = 0; i < pending.length && calls < maxBatches; i += batchSize) {
    const batch = pending.slice(i, i + batchSize);
    calls += 1;
    const out = await tagTexts(batch);
    if (!out) break;
    const at = new Date().toISOString();
    batch.forEach((t, k) => { tags[textKey(t)] = { sensitive: out[k]?.sensitive || ['maybe'], at }; tagged += 1; });
  }
  const pruned = Object.keys(old).length !== Object.keys(tags).length - tagged;
  if (tagged || pruned) writeCache(userId, tags);
  return { calls, tagged, remaining: Math.max(0, pending.length - tagged) };
}
