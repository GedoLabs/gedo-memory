// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (c) 2026 GEDO PTE. LTD.
/**
 * 新密码规则。只管「新设的」密码：注册、改密、重置、首次设密。
 *
 * 按 NIST 800-63B 的思路：要长度、拦常见弱密码与「就是邮箱」，**不**要求大小写数字特殊符号混排
 * （那条规则只会把人逼成 `Password1!`），也不定期强制改密。
 *
 * 错误码一律是 `weak_password`（客户端早就认这个码），`reason` 给新客户端显示得更具体。
 */
import { PASSWORD_MAX_LENGTH, PASSWORD_MIN_LENGTH } from './rules.mjs';

/**
 * 常见弱密码（≥8 位的那些，短的已经被长度挡掉）。来源：各年度泄露库高频榜 + 中文圈常见串。
 * 全部小写比对；只拦「整串就是它」，不做包含判断（包含判断会误伤很多正常长密码）。
 */
const COMMON = new Set([
  '12345678', '123456789', '1234567890', '0123456789', '87654321', '987654321', '11111111', '00000000',
  '88888888', '66666666', '99999999', '12341234', '11223344', '12121212', '123123123', '147258369',
  '159357456', '741852963', '1qaz2wsx', '1q2w3e4r', '1q2w3e4r5t', 'qazwsxedc', 'zaq12wsx', 'qwertyui',
  'qwertyuiop', 'asdfghjk', 'asdfghjkl', 'zxcvbnm1', 'password', 'password1', 'password12', 'password123',
  'passw0rd', 'p@ssw0rd', 'p@ssword', 'iloveyou', 'iloveyou1', 'sunshine', 'princess', 'football',
  'baseball', 'superman', 'trustno1', 'welcome1', 'welcome123', 'letmein1', 'abc12345', 'abcd1234',
  'a1234567', 'a12345678', 'aa123456', 'qwer1234', '1234qwer', 'admin123', 'administrator', 'woaini1314',
  'woaini520', '5201314520', '52013145', 'qq123456', 'q1w2e3r4', 'abcdefgh', 'changeme', 'gedo1234',
  'gedo12345', 'gedoai123',
]);

/**
 * @param {string} password
 * @param {{ email?: string|null }} [ctx]
 * @returns {{ ok: true } | { ok: false, error: 'weak_password', reason: 'too_short'|'too_long'|'common'|'matches_email'|'repetitive' }}
 */
export function checkNewPassword(password, { email = null } = {}) {
  const pw = String(password ?? '');
  // 按码点数，不按 UTF-16 单元：一个 emoji 不该算两位
  const len = [...pw].length;
  if (len < PASSWORD_MIN_LENGTH) return fail('too_short');
  if (len > PASSWORD_MAX_LENGTH) return fail('too_long');
  const lower = pw.toLowerCase();
  if (/^(.)\1+$/u.test(pw)) return fail('repetitive');
  if (COMMON.has(lower)) return fail('common');
  const addr = String(email || '').trim().toLowerCase();
  if (addr) {
    const local = addr.split('@')[0];
    if (lower === addr || (local.length >= 4 && lower === local)) return fail('matches_email');
  }
  return { ok: true };
}

function fail(reason) {
  return { ok: false, error: 'weak_password', reason };
}
