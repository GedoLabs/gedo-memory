// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (c) 2026 GEDO PTE. LTD.
/**
 * Template registry + renderer.
 *
 * renderEmail(name, lang, data) -> { subject, html, text }
 * Templates own localized copy as blocks; layout owns the HTML shell + text.
 */

import { wrapHtml, renderBlocks, textFooter } from './layout.mjs';
import { normalizeEmailLang } from './lang.mjs';

import * as emailCode from './templates/email-code.mjs';
import * as passwordReset from './templates/password-reset.mjs';
import * as passwordChanged from './templates/password-changed.mjs';
import * as emailChanged from './templates/email-changed.mjs';
import * as subscriptionReceipt from './templates/subscription-receipt.mjs';
import * as subscriptionCanceled from './templates/subscription-canceled.mjs';
import * as paymentFailed from './templates/payment-failed.mjs';
import * as accountDeleted from './templates/account-deleted.mjs';
import * as waitlistConfirm from './templates/waitlist-confirm.mjs';
import * as waitlistInvite from './templates/waitlist-invite.mjs';
import * as simClaimNudge from './templates/sim-claim-nudge.mjs';
import * as personaInbox from './templates/persona-inbox.mjs';
import * as importComplete from './templates/import-complete.mjs';
import * as supportAck from './templates/support-ack.mjs';
import * as feedbackReward from './templates/feedback-reward.mjs';
import * as securityAlert from './templates/security-alert.mjs';
import * as accountSuspended from './templates/account-suspended.mjs';
import * as accountRestored from './templates/account-restored.mjs';
import * as dataExportReady from './templates/data-export-ready.mjs';

const TEMPLATES = {
  // P0 — transactional (3-lang)
  email_code: emailCode,
  password_reset: passwordReset,
  password_changed: passwordChanged,
  email_changed: emailChanged,
  subscription_receipt: subscriptionReceipt,
  subscription_canceled: subscriptionCanceled,
  payment_failed: paymentFailed,
  account_deleted: accountDeleted,
  // P1 — growth (en-first, 3-lang-ready)
  waitlist_confirm: waitlistConfirm,
  waitlist_invite: waitlistInvite,
  sim_claim_nudge: simClaimNudge,
  persona_inbox: personaInbox,
  import_complete: importComplete,
  // P2 — 客服。登录外通道的回执：验证码 + 工单链接一封信。
  support_ack: supportAck,
  // 反馈有礼（FEEDBACK_REWARDS_PROGRAM §8.2）：采纳且有奖励时的一封信。
  feedback_reward: feedbackReward,
  // 账号安全提醒：新设备登录、密码登录被锁、手机号、两步验证、下线其他设备。
  security_alert: securityAlert,
  // 账号封禁与解封（ACCOUNT_BAN_AND_APPEAL_2026-12 §7）：中性措辞 + 申诉入口；恢复时说明连接器与例行任务不会自动打开。
  account_suspended: accountSuspended,
  account_restored: accountRestored,
  // 代为导出（12-13，运营台正式版 §4.2）：停用中的人来信申请导出，链接只经这封信到账号邮箱。
  data_export_ready: dataExportReady,
};

export const TEMPLATE_NAMES = Object.keys(TEMPLATES);

/**
 * @param {string} name  one of TEMPLATE_NAMES
 * @param {string} langRaw
 * @param {object} data
 * @returns {{ subject: string, html: string, text: string, lang: string }}
 */
export function renderEmail(name, langRaw, data = {}) {
  const tpl = TEMPLATES[name];
  if (!tpl) throw new Error(`unknown email template: ${name}`);
  const lang = normalizeEmailLang(langRaw);

  const subject = tpl.subject(data, lang);
  const { previewText, blocks } = tpl.content(data, lang);
  const { html: contentHtml, text: bodyText } = renderBlocks(blocks);
  const html = wrapHtml({ lang, previewText, contentHtml });
  const text = `${bodyText}\n\n${textFooter(lang)}`;

  return { subject, html, text, lang };
}
