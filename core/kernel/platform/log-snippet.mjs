// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (c) 2026 GEDO PTE. LTD.
/**
 * 进日志的「原文片段」怎么裁（DATA_SOVEREIGNTY_ENCRYPTION_2026-10 §3.2 / §13.0 I5）。
 *
 * 几处 catch 把上游原文整段写进日志：task-action / work-order 各截 2000 字的「没办成」原文，
 * router 把 JSON.parse 的报错拼进「all routes failed」—— 而 Node 20 起 JSON.parse 的报错里
 * **引用着一截输入**（`Unexpected token 'x', "…模型输出…" is not valid JSON`），那是模型刚写的、
 * 关于用户的字。日志是运维照常查的东西（目标 ③），所以进日志的片段必须：过凭据清洗、压成一行、
 * 截短到看得出是哪类错就够的长度。P0 的 logger 白名单（§3.2）落地后这里会被它吸收；在那之前
 * 这是唯一的裁剪口，新的 catch 要打原文就走它。
 */

import { scrubSecrets } from './secret-scrub.mjs';

/** 进日志的片段上限。够认出是哪类错（overloaded_error / ECONNRESET / schema invalid …），不够抄下一段正文。 */
export const LOG_SNIPPET_MAX = 200;

/**
 * 任意值 → 一行、无凭据、不超过 max 的片段。超长时尾部标出省略了多少。
 * @param {unknown} value  Error 取 message；其余 String()
 */
export function logSnippet(value, max = LOG_SNIPPET_MAX) {
  const s = value instanceof Error ? (value.message || String(value)) : String(value ?? '');
  const flat = scrubSecrets(s).text.replace(/\s+/g, ' ').trim();
  return flat.length > max ? `${flat.slice(0, max)}…(+${flat.length - max})` : flat;
}

/**
 * JSON.parse 的报错去掉引用的输入片段：双引号段（Node 把输入截断后放在里面）与单引号 token
 * （`Unexpected token 'M'` 的那一个字符）都抹成省略号。位置信息（at position N）保留——排错靠它。
 */
export function sanitizeJsonErrorMessage(message) {
  const s = String(message || '');
  // 贪婪：从第一个双引号到最后一个双引号整段抹掉。片段本身常含双引号（它是一段 JSON），
  // 逐段匹配会在引号之间漏出碎字。
  return s.replace(/"[\s\S]*"/, '"…"').replace(/'[^']*'/g, "'…'").slice(0, LOG_SNIPPET_MAX);
}

/**
 * 给 console.error 用的错误摘要：裁过的 message + 前三帧栈（只有代码路径，没有内容）。
 * 代替 `err.stack || err.message` 整段打——stack 的第一行就是完整 message。
 */
export function errorForLog(err) {
  if (!(err instanceof Error)) return logSnippet(err);
  const frames = String(err.stack || '')
    .split('\n')
    .slice(1)
    .map((l) => l.trim())
    .filter((l) => l.startsWith('at '))
    .slice(0, 3);
  const head = `${err.name || 'Error'}${err.code ? `[${err.code}]` : ''}: ${logSnippet(err.message)}`;
  return frames.length ? `${head} @ ${frames.join(' < ')}` : head;
}

export default { logSnippet, sanitizeJsonErrorMessage, errorForLog, LOG_SNIPPET_MAX };
