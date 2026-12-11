// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (c) 2026 GEDO PTE. LTD.
/**
 * 编程会话上传的服务端一关（AI_CODING_SESSIONS_IMPORT_SPEC_2026-10 B 期，§3 / §4）。
 *
 * Claude Code / Codex 的会话文件在**浏览器里**洗成纯对话（web/lib/import/codingSessions.ts）：工具调用与输出、
 * 文件内容、终端输出、宿主注入的系统提示都不出本机。服务端收到的只该是 Gedo 会话形状的 NDJSON
 * （与 `.gmp` 的 conversations.jsonl 同形，一行一段），这里把关：
 *
 *   · **只认洗过的形状**：每行只许 id / kind / title / created_at / updated_at / messages，每条消息只许
 *     role / content / ts。原样的会话文件（带 sessionId、payload、toolUseResult…）一律拒——服务端从不收原件；
 *   · **再洗一遍凭据**（§4「本地 + 服务端各跑一遍」），单条与单段按浏览器那边的上限再截一次（留余量）；
 *   · **重复导入幂等**（§4 external.id）：会话 id 记在来源的 origin.session_ids，之前导过的这次跳过；
 *   · 一次最多 100 段（一个来源只整理最近 100 段，chunking CONV_MAX_COUNT）。
 *
 * 另有 `sniffRawCodingSession`：别的上传口（普通文件 / 粘贴）看一眼开头，是原样的会话文件就拦下，
 * 让人从「Claude Code / Codex」那一格走——否则整份原件（连工具输出）会被当普通文件存下、拍平成正文。
 */

import { Buffer } from 'node:buffer';
import { scrubSecrets } from '../memory/secret-scrub.mjs';
import { CODING_PLATFORMS, isCodingSessionSource, listSources } from '../memory/source-store.mjs';

export const MAX_SESSIONS_PER_UPLOAD = 100;
/** 浏览器那边是 4000 / 1200 / 40000；这里留余量（占位符、截断号），只挡明显不是洗过的东西。 */
const MESSAGE_MAX_CHARS = 5000;
const SESSION_MAX_CHARS = 50_000;
const MAX_MESSAGES_PER_SESSION = 2000;

const LINE_KEYS = new Set(['id', 'kind', 'title', 'created_at', 'updated_at', 'messages']);
const MESSAGE_KEYS = new Set(['role', 'content', 'ts']);

function err(code, extra = {}) {
  const e = new Error(code);
  e.code = code;
  Object.assign(e, extra);
  return e;
}

export const isCodingPlatform = (p) => CODING_PLATFORMS.includes(p);

/**
 * 看开头几十行认原样的会话文件（与 web 的 detectCodingPlatform 同一组判据）。
 * @param {string} head 文本开头（调用方截前 64KB 左右即可）
 * @returns {'claude_code'|'codex'|null}
 */
export function sniffRawCodingSession(head) {
  let codex = 0;
  let claude = 0;
  for (const line of String(head || '').split('\n', 60)) {
    const s = line.trim();
    if (!s.startsWith('{')) continue;
    let o;
    try { o = JSON.parse(s); } catch { continue; }
    if (!o || typeof o !== 'object' || Array.isArray(o)) continue;
    const t = String(o.type || '');
    if (['session_meta', 'response_item', 'event_msg', 'turn_context', 'compacted'].includes(t) && o.payload && typeof o.payload === 'object') codex += 1;
    else if (['user', 'assistant', 'summary', 'custom-title', 'system', 'attachment'].includes(t)
      && (typeof o.sessionId === 'string' || typeof o.uuid === 'string')) claude += 1;
  }
  if (!codex && !claude) return null;
  return codex >= claude ? 'codex' : 'claude_code';
}

const isoOrNull = (v) => {
  if (v == null || v === '') return null;
  const ms = Date.parse(String(v));
  return Number.isFinite(ms) ? new Date(ms).toISOString() : null;
};

/** 这个人之前导过的编程会话 id（任何一家）。 */
export function importedSessionIds(userId) {
  const out = new Set();
  for (const s of listSources(userId) || []) {
    if (!isCodingSessionSource(s)) continue;
    for (const id of Array.isArray(s.origin?.session_ids) ? s.origin.session_ids : []) out.add(String(id));
  }
  return out;
}

/**
 * 把一次编程会话上传洗成可以建来源的那份。
 *
 * @param {Buffer} buffer 浏览器传来的 NDJSON
 * @param {{ already?: Set<string> }} [opts] 之前导过的会话 id（importedSessionIds）
 * @returns {{ buffer: Buffer, sessionIds: string[], kept: number, skippedDuplicates: number, scrubbed: number }}
 * @throws e.code ∈ coding_raw_not_allowed | coding_bad_format | coding_too_many_sessions | coding_nothing_to_import
 *                 | coding_all_already_imported
 */
export function prepareCodingUpload(buffer, { already = new Set() } = {}) {
  const text = Buffer.isBuffer(buffer) ? buffer.toString('utf8') : String(buffer || '');
  if (sniffRawCodingSession(text.slice(0, 64 * 1024))) throw err('coding_raw_not_allowed');
  const lines = text.split('\n').map((l) => l.trim()).filter(Boolean);
  if (!lines.length) throw err('coding_nothing_to_import');
  if (lines.length > MAX_SESSIONS_PER_UPLOAD) throw err('coding_too_many_sessions', { limit: MAX_SESSIONS_PER_UPLOAD });

  const out = [];
  const ids = [];
  const seen = new Set();
  let skippedDuplicates = 0;
  let scrubbed = 0;
  for (const line of lines) {
    let row;
    try { row = JSON.parse(line); } catch { throw err('coding_bad_format'); }
    if (!row || typeof row !== 'object' || Array.isArray(row)) throw err('coding_bad_format');
    if (Object.keys(row).some((k) => !LINE_KEYS.has(k))) throw err('coding_bad_format');
    if (row.kind !== 'chat' || !Array.isArray(row.messages)) throw err('coding_bad_format');
    const id = typeof row.id === 'string' ? row.id.trim().slice(0, 80) : '';
    if (!id) throw err('coding_bad_format');
    if (row.messages.length > MAX_MESSAGES_PER_SESSION) throw err('coding_bad_format');
    if (already.has(id) || seen.has(id)) { skippedDuplicates += 1; continue; }

    const messages = [];
    let chars = 0;
    for (const m of row.messages) {
      if (!m || typeof m !== 'object' || Array.isArray(m)) throw err('coding_bad_format');
      if (Object.keys(m).some((k) => !MESSAGE_KEYS.has(k))) throw err('coding_bad_format');
      if ((m.role !== 'user' && m.role !== 'assistant') || typeof m.content !== 'string') throw err('coding_bad_format');
      const s = scrubSecrets(m.content.slice(0, MESSAGE_MAX_CHARS));
      scrubbed += s.hits.length;
      const content = s.text.trim();
      if (!content) continue;
      if (chars + content.length > SESSION_MAX_CHARS) break;
      chars += content.length;
      messages.push({ role: m.role, content, ts: isoOrNull(m.ts) });
    }
    if (!messages.some((m) => m.role === 'user')) continue;
    const title = scrubSecrets(String(row.title || '').slice(0, 160)).text.trim();
    seen.add(id);
    ids.push(id);
    out.push({
      id, kind: 'chat', title: title || null,
      created_at: isoOrNull(row.created_at), updated_at: isoOrNull(row.updated_at),
      messages,
    });
  }
  if (!out.length) throw err(skippedDuplicates ? 'coding_all_already_imported' : 'coding_nothing_to_import');
  return {
    buffer: Buffer.from(`${out.map((r) => JSON.stringify(r)).join('\n')}\n`, 'utf8'),
    sessionIds: ids,
    kept: out.length,
    skippedDuplicates,
    scrubbed,
  };
}

export default { sniffRawCodingSession, prepareCodingUpload, importedSessionIds, isCodingPlatform, MAX_SESSIONS_PER_UPLOAD };
