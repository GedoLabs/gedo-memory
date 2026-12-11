// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (c) 2026 GEDO PTE. LTD.
/**
 * 资料集（Collection）— 档案层的分组单元。
 *
 * 归集方案 §2.1 双层模型的档案层落地：资料集 = 一组 sources 的命名分组，
 * 成员来源照常走 source-pipeline（解析→分块→本地嵌入），但 purposes.extract=false
 * ——上传即可检索、默认不进提取漏斗，这是与「记忆」的分界线。
 *
 * 磁盘布局（随用户隔离，硬删/GMP 导出天然覆盖——不再有 data/knowledge-base 的漏删坑）：
 *   data/memories/{user_id}/collections.json
 *     – [{id, name, notes, created_at, updated_at}]
 *   成员关系记在 source meta 的 collection_id 字段（§3.2 风格的加法扩展）。
 *
 * ⟨09-07 D1⟩ 生命之花八维软标签（`dimensions`）已退役：八维是**关于人**的分类轴，
 * 资料是**关于世界**的——一份 Rust 教程归 career 还是 growth 本就无解，分类器猜出来
 * 的结果也没有任何消费方（唯一那个是「在认知树查看」假桥，同批删除）。存量字段留在
 * 磁盘上不读不写，不做删除迁移。。
 *
 * 分级（08-01 定案，entitlements.mjs 单一源）：资料集数 / 文件总数 / 存储字节
 * 三档容量制，不耗智能点；闸门在路由层（memory/ 不得依赖 billing）。
 */

// 文件轨读写经密封垫片（lib/vault-fs.mjs，与 node:fs 同签名；不在登记表里的路径原样透传）
import fs from '../lib/vault-fs.mjs';
import path from 'node:path';
import { writeJsonAtomic } from '../lib/vault-fs.mjs';
import { randomId, nowIso } from '../lib/crypto.mjs';
import { dataPath } from '../lib/data-dir.mjs';
import { listSources } from './source-store.mjs';
import { deliverableBytes } from '../services/deliverables.service.mjs';

function collectionsFile(userId) {
  return path.join(dataPath('memories'), userId, 'collections.json');
}

function readAll(userId) {
  try {
    const arr = JSON.parse(fs.readFileSync(collectionsFile(userId), 'utf8'));
    return Array.isArray(arr) ? arr : [];
  } catch {
    return [];
  }
}

function writeAll(userId, list) {
  // writeJsonAtomic 不建父目录；新用户首次建集时 memories/{uid}/ 可能还不存在
  fs.mkdirSync(path.dirname(collectionsFile(userId)), { recursive: true });
  writeJsonAtomic(collectionsFile(userId), list);
}

export function listCollections(userId) {
  return readAll(userId);
}

export function getCollection(userId, id) {
  return readAll(userId).find((x) => x.id === id) || null;
}

/**
 * @param {string} userId
 * @param {{name: string, notes?: string, system?: string}} fields
 *
 * `system` 是系统主题的稳定键（首个：`chat_attachments`）。系统主题不可删、
 * **不计入容量配额**——它装的是用户在聊天里随手发的东西，不是主动导入的行为，
 * 用配额惩罚发图是错的。
 */
export function createCollection(userId, fields) {
  const list = readAll(userId);
  const entry = {
    id: `col_${randomId()}`,
    name: String(fields.name || '').replace(/[\r\n]+/g, ' ').trim().slice(0, 80),
    notes: String(fields.notes || '').slice(0, 500),
    ...(fields.system ? { system: String(fields.system).slice(0, 40) } : {}),
    created_at: nowIso(),
    updated_at: nowIso(),
  };
  if (!entry.name) {
    const err = new Error('collection name is required');
    err.code = 'bad_name';
    throw err;
  }
  list.push(entry);
  writeAll(userId, list);
  return entry;
}

export function updateCollection(userId, id, patch = {}) {
  const list = readAll(userId);
  const entry = list.find((c) => c.id === id);
  if (!entry) return null;
  if (patch.name != null) {
    const name = String(patch.name).replace(/[\r\n]+/g, ' ').trim().slice(0, 80);
    if (name) entry.name = name;
  }
  if (patch.notes != null) entry.notes = String(patch.notes).slice(0, 500);
  entry.updated_at = nowIso();
  writeAll(userId, list);
  return entry;
}

/** 只删条目；成员 sources 的解绑/级联由路由层决定（unlink vs purge）。 */
export function deleteCollection(userId, id) {
  const list = readAll(userId);
  const idx = list.findIndex((c) => c.id === id);
  if (idx === -1) return false;
  list.splice(idx, 1);
  writeAll(userId, list);
  return true;
}

/**
 * 档案容量用量（路由层配额闸门的输入）：
 * 全部入集来源的 { collections, files, bytes }。字节按 origin.size_bytes
 * 优先（文件类），text/url 类回退 stats.char_count（1 字符≈1 字节量级即可，
 * 容量护栏不需要会计精度）。
 */
export function archiveUsage(userId) {
  const all = readAll(userId);
  // 系统主题（对话附件）不进配额：它不是「导入」这个动作的产物。
  const systemIds = new Set(all.filter((c) => c.system).map((c) => c.id));
  const collections = all.length - systemIds.size;
  let files = 0;
  let bytes = 0;
  for (const s of listSources(userId)) {
    if (!s.collection_id || systemIds.has(s.collection_id)) continue;
    // 记忆包导进来的东西不计档案字节：
    // 那是用户把自己的数据搬回家，不是他在用我们的存储。今天它们本来就没有
    // collection_id、走不到这一行 —— 写在这里是为了将来有人把它们归进主题时，
    // 这条决定还在原地，而不是随手被推翻。
    if (s.origin?.channel === 'gmp') continue;
    files += 1;
    bytes += Number(s.origin?.size_bytes) || Number(s.stats?.char_count) || 0;
  }
  // 交付物计知识库容量：留到你删的那一类的原件字节。
  // 只算字节不算文件数——文件数这道闸管的是「导入了多少来源」，交付物不是导入。
  try { bytes += deliverableBytes(userId); } catch { /* 算不出来就按旧口径 */ }
  return { collections, files, bytes };
}

/** 按稳定键取系统主题（不存在返回 null）。 */
export function getSystemCollection(userId, key) {
  return readAll(userId).find((c) => c.system === key) || null;
}

/** 取或建系统主题；名字随语言，改名不影响识别（认的是 `system` 键）。 */
export function ensureSystemCollection(userId, key, name) {
  const hit = getSystemCollection(userId, key);
  if (hit) return hit;
  return createCollection(userId, { name, system: key });
}

/** 集内成员来源（meta 全量，倒序沿用 listSources 排序）。 */
export function listCollectionSources(userId, collectionId) {
  return listSources(userId).filter((s) => s.collection_id === collectionId);
}

/**
 * 退役清理：旧知识库目录 data/knowledge-base/{uid}（08-01 定案直接退役，无迁移）。
 * 账号硬删时顺手清开发期残留；幂等。
 */
export function wipeLegacyKnowledgeBase(userId) {
  const dir = path.join(dataPath('knowledge-base'), userId);
  if (fs.existsSync(dir)) {
    fs.rmSync(dir, { recursive: true, force: true });
    return true;
  }
  return false;
}
