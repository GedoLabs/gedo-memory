// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (c) 2026 GEDO PTE. LTD.
/**
 * Resend transport (P0).
 *
 * Modeled on push.service.mjs: env-gated, graceful no-op when unconfigured, so
 * dev/OSS without keys simply skips instead of throwing.
 *
 * Proxy policy (important): Resend's api.resend.com is directly reachable — it
 * is NOT region-blocked like Anthropic. So we connect DIRECT by default and
 * only route through a proxy when RESEND_PROXY_URL is explicitly set. We do NOT
 * fall back to HTTPS_PROXY (unlike llm/proxy.mjs), because a dev shell exporting
 * a system proxy (Clash) would silently force email through it and time out —
 * the exact trap documented in mcp/client-manager.mjs.
 *
 * Env:
 *   RESEND_API_KEY   — required to actually send
 *   EMAIL_FROM       — e.g. "Gedo <no-reply@mail.gedo.ai>" (verified domain)
 *   EMAIL_REPLY_TO   — optional, e.g. support@gedo.ai
 *   EMAIL_ENABLED    — set "false" to hard-disable (kill switch)
 *   RESEND_PROXY_URL — optional; explicit-only, never inherits HTTPS_PROXY
 */

import { fetch as undiciFetch } from 'undici';
import { makeProxyAgent } from '../../llm/proxy.mjs';

// 换装期注入（§10.3）：旧树 shim 把自己那份 undici.fetch 递进来——旧测试 vi.mock('undici') 只拦得住旧树解析到的那份；没人注入就用内核自己的
let fetchImpl = undiciFetch;
export function configureEmailFetch(fn) { if (typeof fn === 'function') fetchImpl = fn; }

const RESEND_ENDPOINT = 'https://api.resend.com/emails';

let _dispatcher;
let _dispatcherInit = false;

function maskProxy(url) {
  try { const u = new URL(url); return `${u.protocol}//${u.host}`; }
  catch { return 'configured'; }
}

function getDispatcher() {
  if (_dispatcherInit) return _dispatcher;
  _dispatcherInit = true;
  const proxy = (process.env.RESEND_PROXY_URL || '').trim(); // explicit-only, no HTTPS_PROXY fallback
  _dispatcher = proxy ? makeProxyAgent(proxy) : null;
  if (proxy) console.log(`[email] routing via proxy ${maskProxy(proxy)}`);
  return _dispatcher;
}

/** Mask an address for logs: a***@example.com */
function redact(to) {
  const addr = Array.isArray(to) ? to[0] : to;
  const s = String(addr || '');
  const at = s.indexOf('@');
  if (at <= 1) return s ? `${s[0] || ''}***` : '?';
  return `${s[0]}***${s.slice(at)}`;
}

export function isEmailConfigured() {
  return (
    process.env.EMAIL_ENABLED !== 'false' &&
    Boolean(process.env.RESEND_API_KEY) &&
    Boolean(process.env.EMAIL_FROM)
  );
}

/**
 * Low-level send. Returns { ok, id?, skipped?, error?, status? } — never throws.
 *
 * @param {object} msg
 * @param {string|string[]} msg.to
 * @param {string} msg.subject
 * @param {string} msg.html
 * @param {string} msg.text
 * @param {string} [msg.replyTo]
 * @param {Record<string,string>} [msg.headers]        HTTP request headers, e.g. { 'Idempotency-Key': '...' }
 * @param {Record<string,string>} [msg.emailHeaders]   custom EMAIL headers, e.g. List-Unsubscribe
 * @param {Array<{name:string,value:string}>} [msg.tags]
 * @param {Array<{filename:string,content:string}>} [msg.attachments]  content = base64 字符串，原样交 Resend（公司站投递表单的简历，12-02）
 */
export async function sendEmail({ to, subject, html, text, replyTo, headers = {}, emailHeaders, tags, attachments }) {
  // 日志里只认模板名，**不打 subject**：验证码邮件的主题就是码本身（templates/email-code.mjs），
  // 打主题等于把登录验证码写进 docker logs（DATA_SOVEREIGNTY_ENCRYPTION_2026-10 §3.1 ④ / §13.0 I1）。
  // 工单通知那类主题里带单号的也一样不打——主题是给收件人看的，不是给日志看的。
  const label = logLabel(tags);
  if (!isEmailConfigured()) {
    console.warn(`[email] skipped ${label} → ${redact(to)} (email not configured: set RESEND_API_KEY + EMAIL_FROM)`);
    return { ok: false, skipped: true };
  }
  if (!to) {
    console.warn(`[email] skipped ${label} — no recipient`);
    return { ok: false, skipped: true };
  }

  const payload = {
    from: process.env.EMAIL_FROM,
    to: Array.isArray(to) ? to : [to],
    subject,
    html,
    text,
  };
  const reply_to = replyTo || process.env.EMAIL_REPLY_TO;
  if (reply_to) payload.reply_to = reply_to;
  if (Array.isArray(tags) && tags.length) payload.tags = tags;
  if (emailHeaders && Object.keys(emailHeaders).length) payload.headers = emailHeaders;
  if (Array.isArray(attachments) && attachments.length) {
    payload.attachments = attachments.map((a) => ({ filename: String(a?.filename || 'attachment'), content: String(a?.content || '') }));
  }

  const dispatcher = getDispatcher();
  try {
    const resp = await fetchImpl(RESEND_ENDPOINT, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${process.env.RESEND_API_KEY}`,
        'content-type': 'application/json',
        ...headers,
      },
      body: JSON.stringify(payload),
      ...(dispatcher ? { dispatcher } : {}),
    });
    const data = await resp.json().catch(() => ({}));
    if (!resp.ok) {
      console.error(`[email] send failed (${resp.status}) ${label} → ${redact(to)}: ${data?.message || resp.statusText}`);
      return { ok: false, error: data?.message || `http_${resp.status}`, status: resp.status };
    }
    console.log(`[email] sent ${label} → ${redact(to)} (id=${data?.id || '?'})`);
    return { ok: true, id: data?.id || null };
  } catch (err) {
    console.error(`[email] send error ${label} → ${redact(to)}: ${err?.message}`);
    return { ok: false, error: err?.message || 'send_error' };
  }
}

/**
 * 日志用的标签：取 Resend tags 里的 template（email.service 的 render_and_send 都带），
 * 没有就是 `(untagged)`。直接调 sendEmail 的调用方请带 `tags: [{ name: 'template', value }]`。
 */
function logLabel(tags) {
  const t = Array.isArray(tags) ? tags.find((x) => x && x.name === 'template' && x.value) : null;
  return t ? `template=${String(t.value).replace(/[^\w.-]/g, '_').slice(0, 64)}` : 'template=(untagged)';
}
