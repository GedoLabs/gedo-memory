// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (c) 2026 GEDO PTE. LTD.
/**
 * 没办成的时候，给人看的那一句原因（GLOSSARY §2 第 4 条：禁把原始 err 拼给用户）。
 *
 * 没有人在屏幕前的几路——委托的自营执行与外部 AI 派发（task-action.service）、先应后办的工作单
 *（work-order.service）——此前都把上游报错原样写进推送正文和执行页的 runs[]：Anthropic 流里的一次
 * 过载，推送上就是「自动执行失败：{"type":"error","error":{"type":"overloaded_error",…}}」。
 * 有人在看的回合从来不露原文（web companion.errors.replyFailed / App chat.errorGeneric），
 * 后台这几路收成同一个口径：
 *   · 认得出来的给一句短原因：模型服务那一侧的失败 →「AI 服务暂时不可用」，用户关了 AI 服务 →「AI 服务已关闭」；
 *   · 认不出来的（程序异常、400 这类）不写原因——「自动执行失败」一句照样成立；
 *   · 原文只进服务端日志，由调用方打（带上任务 id，好和上游那条对上）。
 *
 * 措辞沿用 App 既有的句子：unavailable 同 `chat.fallback`，ai_off 同 `aiConsent.statusDeclined`。
 */
import { normalizeLang } from './language.mjs';

/**
 * 原因短语。英文存句中形（接在冒号后面：`I couldn't finish "…": it timed out.`）；
 * 单独成句的地方用 `{ standalone: true }` 取首字母大写的那一形。
 * timeout 不是分类出来的：它是调用方自己的墙钟到点（工作单），不看报错。
 */
const REASONS = {
  timeout: { zh: '超时了', en: 'it timed out', ja: 'タイムアウト' },
  unavailable: { zh: 'AI 服务暂时不可用', en: 'the AI service is temporarily unavailable', ja: 'AI サービスは一時的に利用できません' },
  ai_off: { zh: 'AI 服务已关闭', en: 'AI services are off', ja: 'AI サービスはオフです' },
};

/**
 * 模型服务那一侧的失败（过载、限流、5xx、连不上、没有可用的模型）：稍后再试多半就好。
 * 形状取自实测：SDK 的 HTTP 错是「529 {"type":"error",…}」、流里的 error 帧是那段 JSON 本身、
 * 断网是「Connection error.」「fetch failed」「terminated」。外部 AI 派发那一路也算这一类：
 * A2A 的「a2a http 503」与 15 秒请求超时（AbortSignal.timeout），同步转发层（external-chat/forwarder）
 * 自己兜底的「外部服务响应超时」「外部对话服务不可达」。
 */
const UPSTREAM_UNAVAILABLE = /^\s*(408|429|5\d\d)\b|\bhttp\s+(408|429|5\d\d)\b|overloaded|rate[ _]?limit|too many requests|throttl|api_error|timeout_error|service unavailable|temporarily unavailable|bad gateway|internal server error|server had an error|connection error|timed out|aborted due to timeout|fetch failed|socket hang up|terminated|ECONNRESET|ECONNREFUSED|ETIMEDOUT|EAI_AGAIN|ENOTFOUND|UND_ERR|No LLM provider available|外部服务响应超时|外部对话服务不可达/i;

/**
 * 原始报错归哪一类。
 * @param {unknown} err  抛出来的 Error，或流里 error 帧的原文
 * @returns {'ai_off'|'unavailable'|null}  null＝认不出来，不写原因
 */
export function classifyFailure(err) {
  if (err == null || err === '') return null;
  if (err?.code === 'ai_consent_required') return 'ai_off';
  const raw = typeof err === 'string' ? err : String(err?.message || err);
  if (/ai_consent_required/.test(raw)) return 'ai_off';
  return UPSTREAM_UNAVAILABLE.test(raw) ? 'unavailable' : null;
}

/**
 * 那一类的原因短语（按账号语言）；kind 为空或不认识时回 ''。
 * @param {string|null|undefined} kind
 * @param {string} [language]
 * @param {{ standalone?: boolean }} [opts]  单独成句（执行页那一行、推送冒号之后）时英文首字母大写
 */
export function failureReason(kind, language, { standalone = false } = {}) {
  if (!kind || !Object.hasOwn(REASONS, kind)) return '';
  const row = REASONS[kind];
  const text = row[normalizeLang(language)] || row.en;
  return standalone ? text.charAt(0).toUpperCase() + text.slice(1) : text;
}

export default { classifyFailure, failureReason };
