// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (c) 2026 GEDO PTE. LTD.
/**
 * 「把数据交给第三方 AI」的同意（App Store 5.1.1(i) / 5.1.2(i)）。
 *
 * 2026-09-24 iOS 1.6.0 (35) 因此被驳回：审核员点麦克风，系统弹窗里写着「你的语音会实时发给我们的
 * 语音服务商」——没说是谁，App 里也没问过。苹果要的是三件事，而且**只写进隐私政策 / 用户协议不够**
 * （驳回原话）：① 说清发什么 ② 说清发给谁 ③ 发之前先问。所以客户端在进主界面之前弹一张同意页，
 * 这里存那一次选择，并在服务端把「拒绝」执行到底。
 *
 * ── 存哪 ──────────────────────────────────────────────────────────────────
 * `settings.ai_consent = { status: 'granted'|'declined', version, updated_at, source }`。
 * **顶层键，不进 `privacy_settings`**：两端的隐私开关都是「读一份 privacy_settings → 改一个字段 →
 * 整份写回」，放进去就会被一次过期的整份写回悄悄盖掉——而这是一份合规记录。
 * `PUT /v1/settings` 会把这个键剥掉，唯一的写口是 `PUT /v1/me/ai-consent`。
 *
 * ── 谁会被拦 ──────────────────────────────────────────────────────────────
 * **只拦明确拒绝的（declined）**。没有记录（unset）不拦：存量账号、网页端、还没更新的 App 都在
 * 这一档，它们一直按隐私政策在用；新版 App 在进主界面之前就会让人选一次（客户端的闸）。
 * 拦的位置是**出站的那一步**（模型推理 / 转写 / 合成 / 通话），不是路由：后台任务
 * （回访、归集、整理）也在出站，按路由拦会漏掉它们。
 *
 * ── 版本 ──────────────────────────────────────────────────────────────────
 * 同意页的措辞或服务商名单有实质变化时把 `AI_CONSENT_VERSION` +1（客户端的
 * `lib/aiConsent.ts` 同步改）：旧版本的 granted 视作没问过，客户端会重新问一次；
 * declined 不论版本都算数——拒绝不会因为我们改了文案就自动失效。
 */
import { Store } from '../store/index.mjs';
import { isMinorAccount } from './age.mjs';

// 引擎按需取，不在 import 期拿单例（内核规矩 3：import 时不碰 store）；Store() 是单例，晚取与早取同一份。
const store = () => Store();

/**
 * 2（2026-10-02）：通话改由 LiveKit 托管的对话线承接，名单加 AssemblyAI、Fish Audio，LiveKit 不再只是传输。
 * 3：名单加阿里云（区域兜底）与 Cartesia、Google（通话音色），隐私政策 v1.10。
 */
export const AI_CONSENT_VERSION = 3;

/** 客户端自报的来源，只作记录（哪一端点的同意）。不认得的记 null，不拒收。 */
const SOURCES = new Set(['ios', 'android', 'web', 'watch', 'desktop']);

/** 抛给路由层的错误：路由按 `code` 回 403 `{ error: 'ai_consent_required' }`，客户端据此弹同意页。 */
export class AiConsentRequiredError extends Error {
  /** reason：'declined'（拒绝过 AI 共享）或 'age_restricted'（不满 16 岁，见 aiBlockedForAge）。回给客户端时可带上，让它显示对的那一页。 */
  constructor({ reason = 'declined' } = {}) {
    super('ai_consent_required');
    this.name = 'AiConsentRequiredError';
    this.code = 'ai_consent_required';
    this.status = 403;
    this.reason = reason;
  }
}

export function isAiConsentRequiredError(err) {
  return err?.code === 'ai_consent_required';
}

function record(userId) {
  if (!userId) return null;
  const c = store().getSettingsRow(userId)?.ai_consent;
  if (!c || typeof c !== 'object') return null;
  return c.status === 'granted' || c.status === 'declined' ? c : null;
}

/**
 * 客户端要的形状。`status` 已经按版本折算过：`unset` ＝ 该弹同意页了。
 * @returns {{ status: 'granted'|'declined'|'unset', version: number|null, current_version: number,
 *            updated_at: string|null, source: string|null }}
 */
export function aiConsentState(userId) {
  const c = record(userId);
  const version = c ? Number(c.version) || 0 : null;
  const status = !c ? 'unset'
    : c.status === 'granted' && version < AI_CONSENT_VERSION ? 'unset'
      : c.status;
  return {
    status,
    version,
    current_version: AI_CONSENT_VERSION,
    updated_at: c?.updated_at ?? null,
    source: c?.source ?? null,
  };
}

export function setAiConsent(userId, { granted, source } = {}) {
  store().updateSettings(userId, {
    ai_consent: {
      status: granted ? 'granted' : 'declined',
      version: AI_CONSENT_VERSION,
      updated_at: new Date().toISOString(),
      source: SOURCES.has(source) ? source : null,
    },
  });
  return aiConsentState(userId);
}

/**
 * 不满 16 岁：填了出生日期且不满 16 岁的，AI 出站一律拦，跟拒绝 AI 共享同一种拦法——
 * 所有出站口（模型 / 转写 / 合成 / 画图 / 浏览）与批任务选人都已经认这道闸，不用各自再改。没填出生日期的不拦（客户端每次都问）。
 * 商店 / 系统的年龄信号说不满 16 的也拦（11-26，`age_signal`，见 ./age.mjs 的 accountAgeStatus）。16–17 岁（teen）AI 照常，
 * 只给成年人的几样由 account 的 adultOnlyGate 另拦。
 * 这个人自己的数据照常可看、可导出、可注销。
 */
export function aiBlockedForAge(userId) {
  if (!userId) return false;
  return isMinorAccount(store().getUserById?.(userId));
}

/** 这个人的数据不许出站到第三方 AI：明确拒绝过，或者不满 16 岁。 */
export function aiSharingDeclined(userId) {
  return record(userId)?.status === 'declined' || aiBlockedForAge(userId);
}

/** 出站前的闸：不满 16 岁或拒绝过就抛 `AiConsentRequiredError`（reason 分开），否则什么都不做。 */
export function assertAiSharingAllowed(userId) {
  if (aiBlockedForAge(userId)) throw new AiConsentRequiredError({ reason: 'age_restricted' });
  if (record(userId)?.status === 'declined') throw new AiConsentRequiredError();
}

export default {
  AI_CONSENT_VERSION, AiConsentRequiredError, isAiConsentRequiredError,
  aiConsentState, setAiConsent, aiSharingDeclined, assertAiSharingAllowed, aiBlockedForAge,
};
