// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (c) 2026 GEDO PTE. LTD.
/**
 * 入站凭据清洗
 *
 * 记忆是**长期留存**的：一条进了库的碎片会被检索、被注入给模型、随 `.gmp` 导出、
 * 经 MCP 出站给外部 AI。所以最不该进去的就是凭据——用户随手贴进对话的一个 API key，
 * 或者导入的会话导出里夹带的一段 token，会在这四条路径上一直跟着走。
 *
 * **为什么不复用 `persona/redactor.mjs`**：那是给对外分身与 Twin 训练用的 **PII 遮蔽**,
 * 会把邮箱、手机号、住址、IP 一并抹成 `[ADDRESS]` 之类的占位。记忆恰恰需要这些
 * ——「我妈住在北京市朝阳区」被抹掉住址就不再是记忆，「同事的邮箱是 x@y.com」被抹掉
 * 就没有可用信息。两者目的相反：那边是「出站前尽量少暴露」，这边是「入站前只挡凭据」。
 *
 * 纪律：
 *   · **只清凭据，不清个人信息**。判不准的一律放行——误清=用户的记忆被吃掉一段且无从
 *     察觉（正文里只剩一个占位符），比漏清一个 key 更难被发现，也更难解释。
 *   · **不改变文本长度以外的任何结构**。替换成定长占位，不做整段丢弃。
 *   · 命中要**可观测**：调用方拿 `hits` 去打点，否则这层清洗是否真在工作没人知道。
 */

export const REDACTION_MARK = '[REDACTED]';

/**
 * 每条：name 供打点与测试断言用；re 必须带 g（replace 全量）。
 * 只收「见到即可判定为凭据」的形状——`password` 这类**词**不在此列：
 * 「我把密码改了」是一条正常记忆，含有那个词不等于含有那个值。
 *
 * 导出给对照测试：web 的 `lib/import/secretScrub.ts`（编程会话在浏览器里先洗一遍再上传）是这张表的
 * TS 副本（web 打包引不到 .mjs），`lib/import/secretScrub.test.ts` 逐条比 source 与 flags。改一边要改另一边。
 */
export const SECRET_PATTERNS = [
  // OpenAI / Anthropic 风格：sk-… / sk-ant-…（含项目前缀变体）
  { name: 'sk_key', re: /\bsk-[A-Za-z0-9_-]{16,}/g },
  // GitHub PAT / OAuth / refresh / server-to-server
  { name: 'github_token', re: /\bgh[pousr]_[A-Za-z0-9]{16,}/g },
  // Slack
  { name: 'slack_token', re: /\bxox[baprs]-[A-Za-z0-9-]{10,}/g },
  // AWS access key id
  { name: 'aws_akid', re: /\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/g },
  // Google API key
  { name: 'google_api_key', re: /\bAIza[0-9A-Za-z_-]{35}\b/g },
  // Gedo 自己的 PAT（别人的 key 挡了，自家的漏了会很尴尬）
  { name: 'gedo_pat', re: /\bgedo_pat_[A-Za-z0-9_-]{8,}/g },
  // Authorization: Bearer <token>
  { name: 'bearer', re: /\bBearer\s+[A-Za-z0-9._~+/-]{16,}=*/g },
  // JWT（三段 base64url）
  { name: 'jwt', re: /\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}/g },
  // PEM 私钥整块
  { name: 'private_key_block', re: /-----BEGIN (?:RSA |EC |DSA |OPENSSH |PGP )?PRIVATE KEY-----[\s\S]*?-----END [^-]*-----/g },
  // key=value 形式的赋值：只吃**值**，把键留在正文里（保住可读性）
  { name: 'kv_assignment', re: /((?:api[_-]?key|secret|token|access[_-]?token|refresh[_-]?token|client[_-]?secret|passwd|password)\s*[=:]\s*)(["']?)([A-Za-z0-9._~+/-]{12,})\2/gi },
  // data: URI 里的 base64 大块（图片/附件的字节不该进记忆正文）
  { name: 'data_uri_base64', re: /data:[a-zA-Z0-9./+-]{0,60};base64,[A-Za-z0-9+/=]{64,}/g },
];

/**
 * 清掉文本里的凭据。
 *
 * @param {string} text
 * @returns {{ text: string, changed: boolean, hits: string[] }} hits = 命中的 pattern name（可重复计数用 length）
 */
export function scrubSecrets(text) {
  if (!text || typeof text !== 'string') return { text: text || '', changed: false, hits: [] };
  let out = text;
  const hits = [];
  for (const { name, re } of SECRET_PATTERNS) {
    re.lastIndex = 0;                       // g 正则是有状态的，复用前必须归零
    if (!re.test(out)) continue;
    re.lastIndex = 0;
    out = out.replace(re, (...args) => {
      hits.push(name);
      // kv_assignment 保留键与引号，只替换值
      if (name === 'kv_assignment') {
        const [, key, quote] = args;
        return `${key}${quote}${REDACTION_MARK}${quote}`;
      }
      return REDACTION_MARK;
    });
  }
  return { text: out, changed: hits.length > 0, hits };
}

/**
 * 就地清洗一个对象上的若干字符串字段（抽取产物 / 候选 payload 用）。
 * 返回命中总数，方便调用方一次打点。
 *
 * @param {object} obj
 * @param {string[]} fields
 * @returns {number}
 */
export function scrubFields(obj, fields) {
  if (!obj) return 0;
  let n = 0;
  for (const f of fields) {
    if (typeof obj[f] !== 'string') continue;
    const { text, hits } = scrubSecrets(obj[f]);
    if (hits.length) { obj[f] = text; n += hits.length; }
  }
  return n;
}

export default { scrubSecrets, scrubFields, REDACTION_MARK };
