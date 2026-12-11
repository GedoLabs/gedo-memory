// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (c) 2026 GEDO PTE. LTD.
/**
 * 内核门面 host.kernel.identity.emailCodes：发 / 验邮箱验证码（旧 store.createEmailCode / consumeEmailCode）。
 *
 * 表仍是 store.json 的 email_codes（属主 account；换装后由 account 切片声明）。算法与旧树逐字同：
 * 同 purpose+email 60 秒冷却、新码作废旧码、只存 sha256、5 次试错锁死、10 分钟过期。
 * 时刻经 now / iso 注入（假时钟可测）；落盘经 store.mutate（与引擎同一份读写，不经 Store().createEmailCode——
 * 否则 memory 适配器「先问门面再回落 store」会绕回来）。
 *
 * createKernel 挂上；假内核 / 测试台可 createEmailCodes({ mutate, now, iso }) 自装。
 */
import { hashToken, nowIso as wallIso, randomId, randomNumericCode } from './crypto.mjs';

/**
 * @param {{ mutate: (fn: (s: object) => any) => any, now?: () => number, iso?: () => string }} opts
 * @returns {{ issue: Function, consume: Function }}
 */
export function createEmailCodes({ mutate, now = Date.now, iso = wallIso } = {}) {
  if (typeof mutate !== 'function') throw new Error('createEmailCodes: mutate required');

  function issue({ purpose, email, user_id = null, ttlMs = 10 * 60 * 1000, cooldownMs = 60 * 1000, digits = 6 } = {}) {
    const addr = String(email || '').trim().toLowerCase();
    return mutate((s) => {
      if (!Array.isArray(s.email_codes)) s.email_codes = [];
      const t = now();
      const last = s.email_codes
        .filter((c) => c.purpose === purpose && c.email === addr)
        .sort((a, b) => new Date(b.created_at) - new Date(a.created_at))[0];
      if (last && cooldownMs > 0) {
        const elapsed = t - new Date(last.created_at).getTime();
        if (elapsed < cooldownMs) return { error: 'cooldown', retry_after: Math.ceil((cooldownMs - elapsed) / 1000) };
      }
      s.email_codes = s.email_codes.filter((c) =>
        !(c.purpose === purpose && c.email === addr && !c.consumed_at)
        && new Date(c.expires_at).getTime() > t - 24 * 3600 * 1000);
      const code = randomNumericCode(digits);
      const row = {
        id: randomId(),
        purpose,
        email: addr,
        user_id: user_id || null,
        code_hash: hashToken(code),
        expires_at: new Date(t + ttlMs).toISOString(),
        attempts: 0,
        consumed_at: null,
        created_at: iso(),
      };
      s.email_codes.push(row);
      return { code, row };
    });
  }

  function consume({ purpose, email, code, maxAttempts = 5 } = {}) {
    const input = String(code || '').trim();
    if (!input) return { error: 'missing_code' };
    const addr = String(email || '').trim().toLowerCase();
    return mutate((s) => {
      if (!Array.isArray(s.email_codes)) return { error: 'invalid_code' };
      const row = s.email_codes.find((c) => c.purpose === purpose && c.email === addr && !c.consumed_at);
      if (!row) return { error: 'invalid_code' };
      if (new Date(row.expires_at).getTime() < now()) return { error: 'expired_code' };
      if ((row.attempts || 0) >= maxAttempts) return { error: 'too_many_attempts' };
      if (row.code_hash !== hashToken(input)) {
        row.attempts = (row.attempts || 0) + 1;
        return { error: row.attempts >= maxAttempts ? 'too_many_attempts' : 'invalid_code' };
      }
      row.consumed_at = iso();
      return row;
    });
  }

  return { issue, consume };
}
