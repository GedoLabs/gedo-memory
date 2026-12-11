// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (c) 2026 GEDO PTE. LTD.
/**
 * 一批会话 → 一个来源。
 *
 * 两条路共用这一个函数（§0.6）：
 *   ① `.gmp` 导入里的 `conversations.jsonl` sidecar —— 一包一来源；
 *   ② R3 的「回顾这段对话」—— 一条会话一来源，在本机直接建，不必先导出再导入。
 *
 * ## 为什么是「建来源」而不是「直落碎片」
 *
 * 包里的 `episodes.jsonl` 是对方账号**已经确认过**的事实，直落合理；会话原文不是
 * ——它是原料，一半还是助手在说话。走来源管线意味着它照常经过分块 → `memory.import`
 * → 候选 → 自动收下三道闸，与用户从 ChatGPT 导一份聊天记录进来是同一条路、同一套闸。
 *
 * ## 一包一来源
 *
 * 与「一份 ChatGPT 导出 = 一个 source」同构。按会话拆成几十个来源会把「我的资料」
 * 列表冲垮，也会让 `archiveFilesLimit`（30 个）一次导入就见底。
 */

import { Buffer } from 'node:buffer';
import * as SourceStore from '../memory/source-store.mjs';
import { enqueueJob } from '../lib/job-queue.mjs';
import { ephemeralReasonOf } from '../memory/ephemeral.mjs';

/** 单个来源最多带多少条会话：超出的截掉并在 warnings 里说清楚。 */
export const MAX_CONVS_PER_SOURCE = 5000;

/**
 * 一条会话 → sidecar 形状的文档（`conversations.jsonl` 的一行）。
 *
 * 导出（E7）与「回顾这段对话」（E10）**共用这一个渲染器**：两处各写一遍的话，
 * 那四条「不导」的规则迟早只在一处成立 —— 而它们每一条漏掉都是静默的（包照样
 * 生成、抽取照样跑，只是多带了本不该带的东西）。
 *
 * 四条不导（§4.1）：临时产物消息（草稿 / 拆解 / 卡片中间态）、空正文（段标记是
 * 排版不是内容）、非 user/assistant 的行、附件二进制（只留 `{name, mime}` 名录）。
 * **无痕会话整条不导**这一条留给调用方 —— 导出时是「跳过」，手动回顾时是「拒绝并
 * 告诉用户为什么」，两种处置不一样。
 *
 * @returns {object|null} 一条可用消息都没有时返回 null
 */
export function conversationToDoc(conv, messages) {
  const kept = (Array.isArray(messages) ? messages : [])
    .filter(m => m && (m.role === 'user' || m.role === 'assistant'))
    .filter(m => String(m.content || '').trim())
    .filter(m => !ephemeralReasonOf(m))
    .map(m => ({
      id: m.id,
      role: m.role,
      content: String(m.content),
      ts: m.created_at || null,
      ...(Array.isArray(m.metadata?.attachments) && m.metadata.attachments.length
        ? {
          attachments: m.metadata.attachments
            .map(a => ({ name: a?.name || null, mime: a?.mime || null }))
            .filter(a => a.name || a.mime),
        }
        : {}),
    }));
  if (!kept.length) return null;
  return {
    id: conv?.id || null,
    kind: conv?.kind === 'line' ? 'line' : 'chat',
    title: conv?.title || null,
    role_id: conv?.role_id || null,
    created_at: conv?.created_at || null,
    updated_at: conv?.updated_at || null,
    messages: kept,
  };
}

/**
 * @param {string} userId
 * @param {Array<object>} convs `conversations.jsonl` 的行（E7 导出的形状）
 * @param {{
 *   title?: string,
 *   platform?: string,
 *   origin?: object,
 *   purposes?: { archive?: boolean, extract?: boolean },
 *   priority?: number,
 * }} [opts]
 * @returns {{ source: object, job: object, conv_count: number, warnings: string[] }|null}
 *   没有一条可用会话时返回 null（不建空来源 —— 那会在「我的资料」里留一条永远
 *   转不动的记录）。
 */
export function conversationsToSource(userId, convs, opts = {}) {
  const warnings = [];
  let items = (Array.isArray(convs) ? convs : [])
    .filter(c => c && typeof c === 'object' && Array.isArray(c.messages) && c.messages.length);
  if (!items.length) return null;
  if (items.length > MAX_CONVS_PER_SOURCE) {
    warnings.push(`conversations truncated: ${items.length} → ${MAX_CONVS_PER_SOURCE}`);
    items = items.slice(0, MAX_CONVS_PER_SOURCE);
  }

  // 与 sidecar 同一种序列化（NDJSON）：解析器两条路吃的是同一个形状，
  // 用户单独上传那个文件时走的也是同一个分支。
  const buffer = Buffer.from(`${items.map(c => JSON.stringify(c)).join('\n')}\n`, 'utf8');

  const source = SourceStore.createSource(userId, {
    type: 'chat_export',
    platform: opts.platform || 'gedo',
    title: String(opts.title || '').slice(0, 160) || null,
    origin: {
      channel: 'manual',
      ...(opts.origin || {}),
      conv_count: items.length,
      size_bytes: buffer.length,
    },
    purposes: {
      archive: opts.purposes?.archive !== false,
      extract: opts.purposes?.extract !== false,
    },
    warnings,
  }, buffer);

  const job = enqueueJob({
    type: 'source_ingest', user_id: userId, source_id: source.id,
    priority: Number.isFinite(opts.priority) ? opts.priority : 0,
  });
  const meta = SourceStore.updateSource(userId, source.id, { job_id: job.id });
  return { source: meta, job, conv_count: items.length, warnings };
}

export default { conversationsToSource, conversationToDoc, MAX_CONVS_PER_SOURCE };
