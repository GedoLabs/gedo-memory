// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (c) 2026 GEDO PTE. LTD.
/**
 * identity/rules.mjs：账号安全规则的唯一来源——只放数，不放逻辑。这里钉住形状与几条相互关系，
 * 改数本身要先改 （那是对外承诺）。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import * as rules from '../../identity/rules.mjs';

test('全是正整数或冻结的字符串数组，没有函数、没有默认导出', () => {
  const entries = Object.entries(rules);
  assert.ok(entries.length >= 30, `导出 ${entries.length} 个`);
  for (const [k, v] of entries) {
    if (Array.isArray(v)) {
      assert.ok(Object.isFrozen(v), `${k} 该冻结`);
      for (const x of v) assert.match(x, /^[A-Z]{2}$/, `${k} 里的 ${x}`);
    } else {
      assert.ok(Number.isInteger(v) && v > 0, `${k} = ${v}`);
    }
  }
  assert.equal('default' in rules, false);
});

test('几条相互关系：加倍封顶 ≥ 起步、恢复码低水位 < 总数、密码上限 > 下限、锁定期 ≥ 窗口里能错的节奏', () => {
  assert.ok(rules.MFA_USER_LOCK_MAX_MS >= rules.MFA_USER_LOCK_MS);
  assert.ok(rules.RECOVERY_CODE_LOW < rules.RECOVERY_CODE_COUNT);
  assert.ok(rules.PASSWORD_MAX_LENGTH > rules.PASSWORD_MIN_LENGTH);
  assert.ok(rules.LOGIN_ACCOUNT_MAX_FAILURES > rules.LOGIN_PAIR_MAX_FAILURES, '账号合计阈值高于单对');
  assert.ok(rules.SMS_PHONE_PER_DAY >= rules.SMS_PHONE_PER_HOUR);
  assert.ok(rules.USER_EVENTS_VISIBLE_MS <= 365 * 24 * 3600 * 1000, '用户能看到的不超过库里保留的 365 天');
  assert.ok(rules.SMS_DEFAULT_COUNTRIES.includes('SG') && !rules.SMS_DEFAULT_COUNTRIES.includes('CN'));
  assert.equal(rules.MFA_CHALLENGE_TTL_SEC, rules.STEP_UP_TTL_SEC, '两种短命令牌同为 10 分钟');
});
