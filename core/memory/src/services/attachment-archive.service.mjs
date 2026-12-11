// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (c) 2026 GEDO PTE. LTD.
/**
 * 对话附件 → 知识库。
 *
 * ## 为什么是默认开，而不是一个「归档」按钮
 *
 * 手动按钮在它要服务的场景上必然失败：一年前发那张体检报告时，用户不知道自己
 * 一年后要找它。手动只对「当场就知道重要」有效——而那恰恰是用户本来就会主动
 * 上传的情况。
 *
 * 而且现在这个默认是**更差的默认**：附件已经永久留在 `data/uploads/` 上了，只是
 * 没人管、没法找、删不掉（删对话不删、注销也不删）。把它变成一条 source，等于
 * 一次拿到三样东西：
 *   · **归属与生命周期** —— 进 `data/memories/{uid}/sources/`，三条 wipe 路径天然覆盖；
 *   · **可检索** —— 走既有管线分块 + 嵌入，`personal_archive_search` 看得见；
 *   · **可溯源** —— `origin.conversation_id` / `message_id` 回链那条消息。
 *
 * ## 不违反确认制
 *
 * 档案层从第一天起就是「上传即可检索、无确认」。确认制守的是**什么成为记忆事实**，
 * 不是什么能被检索。附件入库 = `{archive:true, extract:false}`，与「入资料集的纯
 * 档案上传」完全同形；要不要成为记忆，仍由用户点「提取到记忆」再走确认。
 * **单行道不变**：附件 → 知识库 → 提取 → 确认 → 记忆。
 */

// 文件轨读写经密封垫片（lib/vault-fs.mjs，与 node:fs 同签名；不在登记表里的路径原样透传）
import fs from '../lib/vault-fs.mjs';
import crypto from 'node:crypto';
import path from 'node:path';
import * as SourceStore from '../memory/source-store.mjs';
import { ensureSystemCollection } from '../memory/collection-store.mjs';
import { resolveUploadPath } from './attachment-content.service.mjs';
import { UPLOADS_DIR } from '../http/uploads.mjs';
import { enqueueJob } from '../lib/job-queue.mjs';
import { normalizeLang } from '../lib/language.mjs';
import { readUploadPlain } from '../lib/vault-uploads.mjs';

/** 系统主题的稳定键：认的是它，不是名字（名字随语言，改名不影响识别）。 */
export const CHAT_ATTACHMENTS_KEY = 'chat_attachments';

const COLLECTION_NAME = {
  en: 'From chat', zh: '对话附件', ja: 'チャットの添付',
};

/** 单个附件入库上限：比上传闸（8 MB）宽一点即可，超过的当没发生。 */
const MAX_BYTES = 8 * 1024 * 1024;

/** 内容指纹：同一张图重复发不建第二条 source。 */
function contentHash(buf) {
  return crypto.createHash('md5').update(buf).digest('hex');
}

/** 这个用户是否开着「聊天附件存进知识库」（缺省开）。 */
export function isArchiveEnabled(settings) {
  return settings?.archive_chat_attachments !== false;
}

/**
 * 把一轮对话里的附件存进知识库。**异步调用，永不抛**——附件本来就已经在盘上，
 * 入库失败不会让情况更糟，但绝不能因此打断这一轮（正文已经流给用户了）。
 *
 * @param {string} userId
 * @param {object} opts
 * @param {Array<{url?: string, name?: string, mime?: string, size?: number, no_archive?: boolean}>} opts.attachments
 * @param {string|null} [opts.conversationId]
 * @param {string|null} [opts.messageId]
 * @param {string} [opts.language]
 * @param {object} [opts.deps] 注入点（测试用）
 * @returns {Promise<{archived: string[], skipped: number}>}
 */
export async function archiveChatAttachments(userId, {
  attachments, conversationId = null, messageId = null, language, deps = {},
} = {}) {
  const out = { archived: [], skipped: 0 };
  const list = Array.isArray(attachments) ? attachments.slice(0, 8) : [];
  if (!userId || list.length === 0) return out;

  const Sources = deps.SourceStore || SourceStore;
  const ensureCollection = deps.ensureSystemCollection || ensureSystemCollection;
  const enqueue = deps.enqueueJob || enqueueJob;
  const resolvePath = deps.resolveUploadPath || resolveUploadPath;

  const lang = normalizeLang(language);
  let collectionId = null;
  try {
    collectionId = ensureCollection(userId, CHAT_ATTACHMENTS_KEY, COLLECTION_NAME[lang] || COLLECTION_NAME.en).id;
  } catch (e) {
    console.warn('[attachment-archive] 系统主题建不出来：', e?.message || e);
    return out;
  }

  // 已入库的指纹（只扫这个系统主题，不必翻全部来源）
  const seen = new Set();
  try {
    for (const s of Sources.listSources(userId)) {
      if (s.collection_id === collectionId && s.origin?.content_hash) seen.add(s.origin.content_hash);
    }
  } catch { /* 读不到就当没有：重复一条比丢一条好 */ }

  for (const att of list) {
    // 单条豁免：客户端在附件上标了「不保留」，这条不入库，且随对话一起删
    if (att?.no_archive) { out.skipped += 1; continue; }
    let fp = null;
    try {
      fp = resolvePath(att?.url, { userId });
    } catch { fp = null; }
    if (!fp) { out.skipped += 1; continue; }
    try {
      const stat = fs.statSync(fp);
      if (!stat.isFile() || stat.size === 0 || stat.size > MAX_BYTES) { out.skipped += 1; continue; }
      const buf = readUploadPlain(fp, path.basename(fp)); // 密封件就解开（lib/vault-uploads.mjs）
      const hash = contentHash(buf);
      if (seen.has(hash)) { out.skipped += 1; continue; }
      seen.add(hash);

      const filename = String(att?.name || path.basename(fp)).slice(0, 160);
      const meta = Sources.createSource(userId, {
        type: 'file',
        title: filename,
        collection_id: collectionId,
        // extract:false ＝ 纯档案。要不要成为记忆，用户点「提取到记忆」再说。
        purposes: { extract: false },
        origin: {
          channel: 'chat',
          filename,
          size_bytes: stat.size,
          mime: String(att?.mime || '').slice(0, 100) || null,
          content_hash: hash,
          ...(conversationId ? { conversation_id: String(conversationId) } : {}),
          ...(messageId ? { message_id: String(messageId) } : {}),
        },
      }, buf);
      const job = enqueue({ type: 'source_ingest', user_id: userId, source_id: meta.id, priority: 0 });
      Sources.updateSource(userId, meta.id, { job_id: job?.id || null });
      out.archived.push(meta.id);
    } catch (e) {
      console.warn('[attachment-archive] 入库失败：', e?.message || e);
      out.skipped += 1;
    }
  }
  return out;
}

/**
 * 这个 URL 指向的附件是否已经进了知识库 —— 删对话 / 删消息时据此决定要不要删文件。
 * 「进了知识库的有自己的命；没进的跟着对话走。」
 */
export function isArchivedUpload(userId, url, deps = {}) {
  const Sources = deps.SourceStore || SourceStore;
  const resolvePath = deps.resolveUploadPath || resolveUploadPath;
  let fp = null;
  try { fp = resolvePath(url, { userId }); } catch { return false; }
  if (!fp) return false;
  let hash = null;
  try { hash = contentHash(readUploadPlain(fp, path.basename(fp))); } catch { return false; }
  try {
    return Sources.listSources(userId).some((s) => s.origin?.content_hash === hash);
  } catch {
    // 读不到来源库时保守当作「已入库」：宁可留一个孤儿文件，也不误删用户的东西
    return true;
  }
}

/**
 * 删对话 / 删消息时的附件级联：**没进知识库的跟着对话走**（真删文件），
 * 已入库的留着（它在知识库里有自己的命）。
 *
 * 这条修的是一个红线级缺口：在此之前删对话只删消息行，`data/uploads/` 里的文件
 * 永远留着——没有 janitor 扫它，`wipeUser` 也不覆盖，**注销账号都不删**。
 *
 * @returns {{ removed: number, kept: number }}
 */
export function cascadeDeleteUploads(userId, messages, deps = {}) {
  const out = { removed: 0, kept: 0 };
  const resolvePath = deps.resolveUploadPath || resolveUploadPath;
  const archived = deps.isArchivedUpload || isArchivedUpload;
  for (const m of Array.isArray(messages) ? messages : []) {
    const atts = m?.metadata?.attachments;
    if (!Array.isArray(atts)) continue;
    for (const att of atts) {
      let fp = null;
      try { fp = resolvePath(att?.url, { userId }); } catch { fp = null; }
      if (!fp) continue;
      if (archived(userId, att?.url, deps)) { out.kept += 1; continue; }
      try { fs.unlinkSync(fp); out.removed += 1; } catch { /* 已经不在就算删过 */ }
    }
  }
  return out;
}

/**
 * 注销账号时清掉这个用户的全部聊天上传件。
 *
 * `wipeUserMemory` 只 `rm -rf data/memories/{uid}`，`wipeUser` 只清 store 集合——
 * `data/uploads/` 两边都不覆盖。文件名形如 `chat_<属主前 8 位>_<随机>.<ext>`，
 * 属主前缀就是这里能认出它们的唯一依据（改 chat/routes.mjs 的命名规则要连这里一起改）。
 *
 * @returns {number} 删掉的文件数
 */
export function wipeUserUploads(userId, deps = {}) {
  const dir = deps.uploadsDir || UPLOADS_DIR;
  const prefix = `chat_${String(userId || '').slice(0, 8)}_`;
  if (!userId) return 0;
  let n = 0;
  let names = [];
  try { names = fs.readdirSync(dir); } catch { return 0; }
  for (const name of names) {
    if (!name.startsWith(prefix)) continue;
    try { fs.unlinkSync(path.join(dir, name)); n += 1; } catch { /* best-effort */ }
  }
  return n;
}

export default {
  archiveChatAttachments, isArchivedUpload, isArchiveEnabled,
  cascadeDeleteUploads, wipeUserUploads, CHAT_ATTACHMENTS_KEY,
};
