// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (c) 2026 GEDO PTE. LTD.
/** @memory-adapter kernel — 旧树：引擎只发「导入完成」一封信（sendImportComplete）；退订闸与语言按旧规矩经 host.ports.identity 的 settings 行判，收件地址取 user.email、没有再问 port('identity').user，渲染与投递交 host.kernel.comms.email(to, 'import_complete', data)。永不抛。*/
/*
 * 旧树那几样不再在这里做：模板渲染、Resend 投递、List-Unsubscribe 头（要用 JWT 派生密钥签退订 token）、发信结果落库
 *（recordWebhookEvent）——都是内核 comms 的事。data 里带 user_id 与 category: 'updates'，内核据此挂退订头、记投递结果。
 * sendEmailCode 等别的发信函数引擎不 import（收件地址的验证码信经路由 ctx.services.EmailService 注入）。
 */
import { hasPort, isBound, kernel, port, config } from '../_host/binding.mjs';

const SUPPORTED_EMAIL_LANGS = ['en', 'zh', 'ja'];

function normalizeEmailLang(lang) {
  const short = String(lang || '').trim().toLowerCase().slice(0, 2);
  return SUPPORTED_EMAIL_LANGS.includes(short) ? short : 'en';
}

/**
 * 旧树 lib/email/lang.mjs#resolveEmailLang 原样：显式保存过的 settings.language（只认真有 settings 行时）→
 * 公开漏斗记下的 locale → en。合成出来的缺省设置（zh）不能当成用户选过。
 */
function resolveEmailLang({ explicit, settingsLanguage, hasSettingsRow, funnelLocale } = {}) {
  if (explicit) return normalizeEmailLang(explicit);
  if (hasSettingsRow && settingsLanguage) return normalizeEmailLang(settingsLanguage);
  if (funnelLocale) return normalizeEmailLang(funnelLocale);
  return 'en';
}

/** 用户可见链接的根（旧树 appBaseUrl：APP_PUBLIC_URL，其次 CORS_ORIGIN 的第一个）；host.config.appPublicUrl 优先。 */
function appUrl(pathAndQuery) {
  const fromConfig = String(config().appPublicUrl || '').trim();
  const explicit = fromConfig || (process.env.APP_PUBLIC_URL || '').trim();
  const base = explicit || (process.env.CORS_ORIGIN || 'http://localhost:3000').split(',')[0].trim();
  return `${base.replace(/\/+$/, '')}${pathAndQuery}`;
}

async function settingsRowOf(userId) {
  if (!userId || !hasPort('identity')) return null;
  try { return (await port('identity').settingsRow(userId)) ?? null; } catch { return null; }
}

async function addressOf(user) {
  if (user?.email) return user.email;
  if (!user?.id || !hasPort('identity')) return null;
  try { return (await port('identity').user(user.id))?.email || null; } catch { return null; }
}

/** 内核 comms 的回执规整成旧树 sendEmail 的形状 { ok, id?, skipped?, error? }。 */
function normalizeResult(r) {
  if (r && typeof r === 'object' && typeof r.ok === 'boolean') return r;
  return r && typeof r === 'object' && r.id ? { ok: true, id: r.id } : { ok: true };
}

/** Async import finished. Suppressible (updates). kind: 'memory' | 'source'. */
export async function sendImportComplete(user, { kind, episodesCreated, entitiesTouched, candidatesCreated } = {}) {
  try {
    if (!isBound()) return { ok: false, skipped: true, reason: 'no_host' };
    const row = await settingsRowOf(user?.id);
    if (row?.email_prefs?.updates === false) return { ok: false, skipped: true, reason: 'opted_out' };
    const to = await addressOf(user);
    if (!to) return { ok: false, skipped: true, reason: 'no_address' };
    const lang = resolveEmailLang({
      settingsLanguage: row?.language,
      hasSettingsRow: Boolean(row),
      funnelLocale: user?.locale || null,
    });
    const result = await kernel().comms.email(to, 'import_complete', {
      lang,
      name: user?.display_name || null,
      kind, episodesCreated, entitiesTouched, candidatesCreated,
      openUrl: appUrl('/app'),
      user_id: user?.id ?? null,
      category: 'updates',
    });
    return normalizeResult(result);
  } catch (err) {
    console.error(`[email] render/send failed for import_complete: ${err?.message}`);
    return { ok: false, error: err?.message || 'send_error' };
  }
}
