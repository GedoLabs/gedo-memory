// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (c) 2026 GEDO PTE. LTD.
/**
 * 来源级隐私分级。
 *
 * 我们的隐私控制此前全在**单条**层：`ai_excluded` 管一条碎片、`avatar_visible` 管一张卡。
 * 缺的是**来源层**——用户传进来一份体检报告或一张银行流水，在它被切块、被提取、被
 * 向量化、被档案检索命中之前，没有任何一处问过「这份东西该不该给模型看」。
 *
 * 三档，判据不同、后果也不同：
 *
 *   normal     常规资料。照旧走全链路。
 *   private    含个人敏感信息但仍需 AI 处理（财务、健康、合同、联系方式）。
 *              正常提取，但**永不进对外分身任何路径**——延伸自「档案与笔记不进
 *              persona」那条既有红线（KNOWLEDGE_MODULE §5.5）。
 *   sensitive  身份证 / 银行卡 / 护照（形状 + 校验位 + 语境，见下）。**不发模型**：
 *              不进提取、不进档案检索，用户在对话里指着它问也不给正文（core/memory/ops/pointed.mjs）；
 *              要放行得他自己在这份资料上点「允许发给 AI 处理」。
 *              （病历与凭据 09-30 起降到 private：前者用户要 AI 读懂，后者先清洗再入档。）
 *
 * 两条纪律：
 *   · **宁可判低不判高**。误判 sensitive 会让一份正常资料静默失去 AI 能力，而用户
 *     只会看到「它怎么读不懂我传的东西」——比漏判更难被发现、更难解释。所以只有
 *     形状明确的证件号 / 卡号 / 凭据才升到 sensitive，关键词一律只到 private。
 *   · **判定可覆盖**。规则给的是初值，用户在界面上说了算（`ai_processing_allowed`）。
 */

export const PRIVACY_LEVELS = ['normal', 'private', 'sensitive'];

// ── sensitive 的判据：形状 + 校验位 + 上下文，三样都要 ───────────────────────────
//
// ⟨09-30 I0-4⟩ 原来的银行卡判据是「13–19 位数字，可带空格或连字符」。一段普通的
// AI 会话里，两个相邻的日期（2026-09-30 2026-10-05）、一个毫秒时间戳、一个带空格的
// 电话号码、一本书的 ISBN、一个订单号，全都满足它——判 sensitive 的后果是**整份资料
// 不送提取**，用户导进来几百段对话，一条候选都没有，也不知道为什么。这正是本文件
// 第一条纪律（宁可判低不判高）要防的事。现在：卡号要过 Luhn 校验位，**且**附近有
// 卡号语境；身份证要过 GB 11643 校验位；护照要有护照语境。

/** 身份证：18 位，出生日期段合法，末位是 GB 11643-1999 的校验码。 */
function hasCnId(sample) {
  const re = /(?<![\dA-Za-z])[1-9]\d{5}(?:18|19|20)\d{2}(?:0[1-9]|1[0-2])(?:0[1-9]|[12]\d|3[01])\d{3}[\dXx](?![\dA-Za-z])/g;
  const W = [7, 9, 10, 5, 8, 4, 2, 1, 6, 3, 7, 9, 10, 5, 8, 4, 2];
  const C = '10X98765432';
  for (const m of sample.matchAll(re)) {
    const id = m[0].toUpperCase();
    let s = 0;
    for (let i = 0; i < 17; i += 1) s += Number(id[i]) * W[i];
    if (C[s % 11] === id[17]) return true;
  }
  return false;
}

function luhnOk(digits) {
  let sum = 0;
  let dbl = false;
  for (let i = digits.length - 1; i >= 0; i -= 1) {
    let d = digits.charCodeAt(i) - 48;
    if (dbl) { d *= 2; if (d > 9) d -= 9; }
    sum += d;
    dbl = !dbl;
  }
  return sum % 10 === 0;
}

const CARD_CONTEXT = /(卡号|银行卡|信用卡|借记卡|储蓄卡|银联|card\s*(?:no|number|#)|credit\s*card|debit\s*card|\bvisa\b|master\s?card|\bamex\b|american express|unionpay|カード番号|クレジット)/i;
const PASSPORT_CONTEXT = /(护照|passport|旅券|パスポート)/i;
/** 语境词与号码的最大距离（字符）：同一句话里。 */
const CONTEXT_WINDOW = 48;

function nearContext(sample, index, length, re) {
  const from = Math.max(0, index - CONTEXT_WINDOW);
  return re.test(sample.slice(from, index + length + CONTEXT_WINDOW));
}

/** 银行卡：13–19 位（可带空格 / 连字符分组）+ Luhn 校验位 + 附近有卡号语境。 */
function hasCardNumber(sample) {
  const re = /(?<![\d-])(?:\d[ -]?){12,18}\d(?![\d-])/g;
  for (const m of sample.matchAll(re)) {
    const digits = m[0].replace(/\D/g, '');
    if (digits.length < 13 || digits.length > 19) continue;
    if (!luhnOk(digits)) continue;
    if (nearContext(sample, m.index, m[0].length, CARD_CONTEXT)) return true;
  }
  return false;
}

/** 护照：中国护照号形状 + 附近有护照语境（单看 `E12345678` 与订单号、型号撞形状）。 */
function hasPassport(sample) {
  for (const m of sample.matchAll(/\b[EGP]\d{8}\b/g)) {
    if (nearContext(sample, m.index, m[0].length, PASSPORT_CONTEXT)) return true;
  }
  return false;
}

/** sensitive：形状明确、几乎不可能误判的东西。 */
const SENSITIVE_CHECKS = [
  { name: 'cn_id', test: hasCnId },
  { name: 'bank_card', test: hasCardNumber },
  { name: 'passport', test: hasPassport },
];

/**
 * private：含个人信息但仍值得让 AI 处理的。只看关键词——不升到 sensitive。
 *
 * ⟨09-30 I0-4⟩ 两类从 sensitive 挪到这里：
 *   · medical —— 一个「diagnosis report」字样就让整份资料失去 AI 能力，而用户把体检
 *     报告传进来，要的恰恰是 AI 读懂它。它仍然是 private：不进对外分身。
 *   · credential —— 凭据在管线里**先清洗再入档**（stageTransform），档案与提取都看不到
 *     原值；为一枚贴在对话里的 key 把几百段会话整份拦下，是用一个小问题换一个大问题。
 */
const PRIVATE_PATTERNS = [
  { name: 'finance', re: /(工资条|银行流水|对账单|纳税|个税|资产证明|payslip|bank statement|tax return)/i },
  { name: 'health', re: /(体检|化验|处方|用药|过敏史|血压|血糖|checkup|prescription|lab result)/i },
  { name: 'medical', re: /(病历|诊断证明|检验报告单|门诊病历|住院记录|diagnosis report|medical record)/i },
  { name: 'contract', re: /(劳动合同|租赁合同|保密协议|offer letter|employment contract|lease agreement|\bNDA\b)/ },
  { name: 'contact', re: /(?:\+?86[-\s]?)?1[3-9]\d{9}\b|[a-zA-Z0-9._%+-]+@[a-zA-Z0-9.-]+\.[a-zA-Z]{2,}/ },
  { name: 'credential', re: /(-----BEGIN [A-Z ]*PRIVATE KEY-----|\bsk-[A-Za-z0-9_-]{16,}|\bgh[pousr]_[A-Za-z0-9]{16,})/ },
  { name: 'internal', re: /(内部资料|机密|保密|confidential|internal use only)/i },
];

/**
 * 给一份资料定初始隐私档。
 *
 * @param {string} text 正文（取前若干字即可——分级看的是「这是什么东西」，不是全文）
 * @param {string} [title]
 * @returns {{ level: 'normal'|'private'|'sensitive', reasons: string[] }}
 */
export function detectPrivacyLevel(text, title = '') {
  const sample = `${title}\n${String(text || '').slice(0, 20000)}`;
  const reasons = [];
  for (const { name, test } of SENSITIVE_CHECKS) {
    if (test(sample)) reasons.push(name);
  }
  if (reasons.length) return { level: 'sensitive', reasons };
  for (const { name, re } of PRIVATE_PATTERNS) {
    if (re.test(sample)) reasons.push(name);
  }
  return { level: reasons.length ? 'private' : 'normal', reasons };
}

/**
 * 这份资料能不能发给模型？
 *
 * 用户的显式设置压过规则判定：`ai_processing_allowed` 一旦有值（true/false）就以它为准。
 * 没设过时按档位——sensitive 默认不发，其余默认发。
 */
export function mayProcessWithAI(meta) {
  if (!meta) return true;
  if (typeof meta.ai_processing_allowed === 'boolean') return meta.ai_processing_allowed;
  return meta.privacy_level !== 'sensitive';
}

const CONTACT_RE = PRIVATE_PATTERNS.find((p) => p.name === 'contact').re;

/** 这段文字里有没有手机号 / 邮箱（与来源分级的 contact 同一条正则）。 */
export function hasContactInfo(text) {
  return CONTACT_RE.test(String(text || ''));
}

/**
 * 这份资料判成 private，是不是**只**因为正文里出现过手机号或邮箱。
 * 用户亲手改判过的（privacy_set_by='user'）不算：那是 TA 的决定，不是规则的初值。
 */
export function isContactOnlyPrivate(meta) {
  if (!meta || meta.privacy_level !== 'private' || meta.privacy_set_by === 'user') return false;
  const reasons = Array.isArray(meta.privacy_reasons) ? meta.privacy_reasons : [];
  return reasons.length > 0 && reasons.every((r) => r === 'contact');
}

/**
 * 这份资料（里的这一条）能不能进对外分身？sensitive 与 private 都不能（红线延伸）。
 *
 * 一处逐条判（分身页 v2 急修批，AVATAR_PAGE_CURATION_SKILL_2026-11 §3.3）：履历、个人主页这类资料
 * 页眉里几乎必有一行电话邮箱，原来这一行让**整份**资料判私密，抽出的经历一条都上不了分身页。
 * 现在只因联系方式判私密的资料，改成看这一条自己：给了 itemText 且它不带联系方式，放行；
 * 带的那一条照旧挡下。别的私密理由（财务、健康、合同、内部资料…）与用户亲手标的私密不变，
 * 不给 itemText 的调用方也不变（整份不放）。
 */
export function mayLeaveToPersona(meta, itemText) {
  if (!meta) return true;
  if (meta.privacy_level === 'sensitive') return false;
  if (meta.privacy_level !== 'private') return true;
  return typeof itemText === 'string' && itemText.length > 0 && isContactOnlyPrivate(meta) && !hasContactInfo(itemText);
}

export function normalizePrivacyLevel(v) {
  return PRIVACY_LEVELS.includes(v) ? v : 'normal';
}

export default { PRIVACY_LEVELS, detectPrivacyLevel, mayProcessWithAI, mayLeaveToPersona, hasContactInfo, isContactOnlyPrivate, normalizePrivacyLevel };
