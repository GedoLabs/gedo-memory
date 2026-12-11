// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (c) 2026 GEDO PTE. LTD.
/**
 * 验证码发送/拒绝的统一响应（v2 B2 从 server.mjs 沉淀到 src/http/）。需要 store → 工厂，函数体逐字。
 */
import * as EmailService from '../comms/email.service.mjs';
import { CODE_TTL_MS, CODE_RESEND_COOLDOWN_MS, issueEmailCode } from '../identity/email-code.mjs';
import { sendJson, corsHeaders } from './respond.mjs';

export function createEmailCodeResponders({ store }) {
  /** 发码 + 发信 + 统一响应（三个用途共用）。 */
  function issueAndSendCode(res, { purpose, to, user = null, locale = null }) {
    const issued = issueEmailCode(store, { purpose, email: to, userId: user?.id || null });
    if (issued.error === 'cooldown') {
      return sendJson(res, 429, { error: 'cooldown', retry_after: issued.retry_after }, corsHeaders());
    }
    EmailService.sendEmailCode({
      to,
      code: issued.code,
      purpose,
      minutes: Math.round(CODE_TTL_MS / 60000),
      user,
      locale,
    }).catch((e) => console.warn(`[email] code send failed (${purpose}):`, e?.message));
    return sendJson(res, 200, {
      ok: true,
      expires_in: Math.round(CODE_TTL_MS / 1000),
      resend_after: Math.round(CODE_RESEND_COOLDOWN_MS / 1000),
    }, corsHeaders());
  }

  /** 把 checkEmailCode 的失败码翻成 400 响应（三条安全路由共用）。 */
  function rejectCode(res, error) {
    return sendJson(res, 400, { error }, corsHeaders());
  }
  return { issueAndSendCode, rejectCode };
}
