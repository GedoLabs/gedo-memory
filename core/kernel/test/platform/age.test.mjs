// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (c) 2026 GEDO PTE. LTD.
/**
 * 年龄门槛的纯规则（platform/age.mjs：11-24 定全球 18+、问完整出生日期；12-07 改成 16+，16–17 岁是 teen）。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { MIN_AGE, ADULT_AGE, parseBirthDate, ageOn, isMinorBirthDate, ageStatus } from '../../platform/age.mjs';

const NOW = Date.UTC(2026, 10, 24); // 2026-11-24

test('parseBirthDate：只认真实存在的 YYYY-MM-DD，1900 年以后、不晚于今天', () => {
  assert.equal(parseBirthDate('1990-05-17', NOW), '1990-05-17');
  assert.equal(parseBirthDate(' 2000-02-29 ', NOW), '2000-02-29');
  for (const bad of ['1990-02-30', '2001-02-29', '1899-12-31', '2026-11-25', '1990/05/17', '19900517', '', null, 19900517, undefined]) {
    assert.equal(parseBirthDate(bad, NOW), null, String(bad));
  }
});

test('ageOn：生日当天算满；还没到生日的少一岁', () => {
  assert.equal(MIN_AGE, 16);
  assert.equal(ADULT_AGE, 18);
  assert.equal(ageOn('2008-11-24', NOW), 18);
  assert.equal(ageOn('2008-11-25', NOW), 17);
  assert.equal(ageOn('2008-12-31', NOW), 17);
  assert.equal(ageOn('1990-01-01', NOW), 36);
  assert.equal(ageOn('not-a-date', NOW), null);
});

test('isMinorBirthDate / ageStatus：不满 16 → minor，16–17 → teen，满 18 → adult；没填 → unknown', () => {
  assert.equal(isMinorBirthDate('2010-11-25', NOW), true);
  assert.equal(isMinorBirthDate('2010-11-24', NOW), false, '16 岁生日当天算满');
  assert.equal(isMinorBirthDate('2008-11-25', NOW), false, '17 岁不再是 minor');
  assert.equal(isMinorBirthDate(null, NOW), false);
  assert.equal(ageStatus('2010-11-25', NOW), 'minor');
  assert.equal(ageStatus('2010-11-24', NOW), 'teen');
  assert.equal(ageStatus('2008-11-25', NOW), 'teen');
  assert.equal(ageStatus('2008-11-24', NOW), 'adult', '18 岁生日当天算满');
  assert.equal(ageStatus(undefined, NOW), 'unknown');
});

// ── 商店 / 系统的年龄信号（11-26；12-07 改三段）─────────────────────────────
import { ageSignalVerdict, parseAgeSignal, signalVerdictOf, accountAgeStatus, isMinorAccount, adultOnlyRestricted } from '../../platform/age.mjs';

test('ageSignalVerdict：整段不满 16 → minor；整段不满 18 → teen；整段满 18 → adult；别的 → null', () => {
  // iOS ageGates: 16, 18 给的三种段：[nil/0, 15]、[16, 17]、[18, nil]
  assert.equal(ageSignalVerdict({ lower: null, upper: 15 }), 'minor');
  assert.equal(ageSignalVerdict({ lower: 16, upper: 17 }), 'teen');
  assert.equal(ageSignalVerdict({ lower: 18, upper: null }), 'adult');
  // 12-07 之前的包问 18 一道线：[nil/0, 17] 只说明不满 18，满不满 16 由出生日期定
  assert.equal(ageSignalVerdict({ lower: null, upper: 17 }), 'teen');
  assert.equal(ageSignalVerdict({ lower: 0, upper: 17 }), 'teen');
  // 安卓缺省四档：0-12 / 13-15 / 16-17 / 18+
  assert.equal(ageSignalVerdict({ lower: 0, upper: 12 }), 'minor');
  assert.equal(ageSignalVerdict({ lower: 13, upper: 15 }), 'minor');
  assert.equal(ageSignalVerdict({ lower: 21, upper: null }), 'adult');
  // 判不出：跨 18、只说满 16、没给、乱给
  for (const bad of [{ lower: 16, upper: 18 }, { lower: 16, upper: null }, { lower: 13, upper: null }, { lower: null, upper: null }, {}, { lower: '18' }, { lower: 18.5 }, { lower: 20, upper: 10 }, { lower: -1, upper: 17 }, { upper: 400 }]) {
    assert.equal(ageSignalVerdict(bad), null, JSON.stringify(bad));
  }
  assert.equal(ageSignalVerdict(undefined), null);
});

test('parseAgeSignal：平台只认 ios / android，判不出的不收；只存结论、平台、方式、时间和判它时的门槛', () => {
  assert.deepEqual(parseAgeSignal({ platform: 'ios', lower: 18, upper: null, method: 'confirmed', extra: 'x' }, NOW), {
    verdict: 'adult', platform: 'ios', method: 'confirmed', at: '2026-11-24T00:00:00.000Z', min_age: 16,
  });
  assert.deepEqual(parseAgeSignal({ platform: 'android', lower: 13, upper: 15, method: 'whatever' }, NOW), {
    verdict: 'minor', platform: 'android', method: null, at: '2026-11-24T00:00:00.000Z', min_age: 16,
  });
  assert.equal(parseAgeSignal({ platform: 'android', lower: 16, upper: 17 }, NOW).verdict, 'teen');
  for (const bad of [null, [], 'x', { platform: 'web', lower: 18 }, { lower: 18 }, { platform: 'ios', lower: 16, upper: 18 }]) {
    assert.equal(parseAgeSignal(bad, NOW), null, JSON.stringify(bad));
  }
});

test('signalVerdictOf：12-07 之前存的 minor（没有 min_age，按 18 判的）读成 teen；新存的原样', () => {
  assert.equal(signalVerdictOf({ verdict: 'minor', platform: 'ios' }), 'teen');
  assert.equal(signalVerdictOf({ verdict: 'adult', platform: 'ios' }), 'adult');
  assert.equal(signalVerdictOf({ verdict: 'minor', platform: 'ios', min_age: 16 }), 'minor');
  assert.equal(signalVerdictOf({ verdict: 'teen', platform: 'android', min_age: 16 }), 'teen');
  for (const bad of [null, undefined, {}, { verdict: 'kid' }]) assert.equal(signalVerdictOf(bad), null, JSON.stringify(bad));
});

test('accountAgeStatus：取严的——商店或出生日期说不满 16 → minor；没填出生日期 → unknown；商店或出生日期说不满 18 → teen', () => {
  const adultSignal = { verdict: 'adult', platform: 'ios', min_age: 16 };
  const teenSignal = { verdict: 'teen', platform: 'android', min_age: 16 };
  const minorSignal = { verdict: 'minor', platform: 'android', min_age: 16 };
  const legacyMinor = { verdict: 'minor', platform: 'ios' };
  assert.equal(accountAgeStatus({ birth_date: '1990-01-01', age_signal: minorSignal }, NOW), 'minor');
  assert.equal(accountAgeStatus({ birth_date: null, age_signal: minorSignal }, NOW), 'minor');
  assert.equal(accountAgeStatus({ birth_date: '2012-01-01', age_signal: adultSignal }, NOW), 'minor');
  assert.equal(accountAgeStatus({ birth_date: '2009-06-01', age_signal: adultSignal }, NOW), 'teen', '商店说满 18 不抵消出生日期');
  assert.equal(accountAgeStatus({ birth_date: '1990-01-01', age_signal: teenSignal }, NOW), 'teen');
  assert.equal(accountAgeStatus({ birth_date: '1990-01-01', age_signal: legacyMinor }, NOW), 'teen', '旧 minor 只说明不满 18');
  assert.equal(accountAgeStatus({ birth_date: null, age_signal: teenSignal }, NOW), 'unknown', '照样要填出生日期');
  assert.equal(accountAgeStatus({ birth_date: null, age_signal: adultSignal }, NOW), 'unknown');
  assert.equal(accountAgeStatus({ birth_date: '1990-01-01', age_signal: adultSignal }, NOW), 'adult');
  assert.equal(accountAgeStatus({ birth_date: '1990-01-01' }, NOW), 'adult');
  assert.equal(accountAgeStatus({ birth_date: '2009-06-01' }, NOW), 'teen');
  assert.equal(accountAgeStatus(null, NOW), 'unknown');
  assert.equal(isMinorAccount({ age_signal: minorSignal }, NOW), true);
  assert.equal(isMinorAccount({ age_signal: legacyMinor }, NOW), false);
  assert.equal(isMinorAccount({ birth_date: '2009-06-01' }, NOW), false, '16–17 岁 AI 照常');
  assert.equal(isMinorAccount({ birth_date: '1990-01-01' }, NOW), false);
});

test('adultOnlyRestricted：teen 与 minor 关；没填出生日期的只在商店说不满 18 时关；成年照常', () => {
  assert.equal(adultOnlyRestricted({ birth_date: '2009-06-01' }, NOW), true);
  assert.equal(adultOnlyRestricted({ birth_date: '2012-06-01' }, NOW), true);
  assert.equal(adultOnlyRestricted({ birth_date: '1990-01-01' }, NOW), false);
  assert.equal(adultOnlyRestricted({ birth_date: '1990-01-01', age_signal: { verdict: 'teen', platform: 'ios', min_age: 16 } }, NOW), true);
  assert.equal(adultOnlyRestricted({ birth_date: null }, NOW), false, '没填的不拦（与 AI 闸同口径）');
  assert.equal(adultOnlyRestricted({ birth_date: null, age_signal: { verdict: 'minor', platform: 'ios' } }, NOW), true, '旧 minor 读成 teen，照样关');
  assert.equal(adultOnlyRestricted(null, NOW), false);
  // 满 18 那天自动打开
  assert.equal(adultOnlyRestricted({ birth_date: '2008-11-25' }, NOW), true);
  assert.equal(adultOnlyRestricted({ birth_date: '2008-11-24' }, NOW), false);
});

// ── 按地区的门槛（12-10：美国回到 18）─────────────────────────────────────────
import { AGE_POLICY, AGE_REGIONS, agePolicyFor, ageRegionOf, accountAgePolicy } from '../../platform/age.mjs';

test('AGE_POLICY：default 16 / 18，美国 18 / 18；不在表里的按 default', () => {
  assert.deepEqual(AGE_POLICY.default, { min: 16, adult: 18 });
  assert.deepEqual(AGE_POLICY.US, { min: 18, adult: 18 });
  assert.deepEqual(AGE_REGIONS, ['US']);
  assert.equal(agePolicyFor('US').min, 18);
  assert.equal(agePolicyFor(' us ').min, 18, '大小写与空白不影响');
  for (const r of ['SG', 'JP', '', null, undefined, 'default', 42]) assert.equal(agePolicyFor(r).min, 16, String(r));
  assert.equal(accountAgePolicy({ age_region: 'US' }).min, 18);
  assert.equal(accountAgePolicy({}).min, 16);
});

test('ageRegionOf：任一国家码或美国时区 → US；加拿大、拉美时区与别国 → null', () => {
  assert.equal(ageRegionOf({ countries: ['US'] }), 'US');
  assert.equal(ageRegionOf({ countries: [null, 'SG', 'us'] }), 'US', '任一是美国就算');
  assert.equal(ageRegionOf({ countries: ['SG', 'JP'], timezones: ['Asia/Singapore'] }), null);
  for (const tz of ['America/New_York', 'America/Los_Angeles', 'Pacific/Honolulu', 'America/Indiana/Knox', 'US/Pacific']) {
    assert.equal(ageRegionOf({ timezones: [tz] }), 'US', tz);
  }
  for (const tz of ['America/Toronto', 'America/Vancouver', 'America/Mexico_City', 'America/Sao_Paulo', 'Asia/Tokyo', null, 7]) {
    assert.equal(ageRegionOf({ timezones: [tz] }), null, String(tz));
  }
  assert.equal(ageRegionOf(), null);
});

test('美国账号：不满 18 → minor（没有 teen 档）；商店说不满 18 也是 minor；别的地区不变', () => {
  const US = { age_region: 'US' };
  assert.equal(isMinorBirthDate('2008-11-25', NOW, 'US'), true, '美国 17 岁');
  assert.equal(isMinorBirthDate('2008-11-24', NOW, 'US'), false, '美国 18 岁生日当天');
  assert.equal(isMinorBirthDate('2008-11-25', NOW, 'SG'), false, '新加坡 17 岁照旧');
  assert.equal(ageStatus('2009-06-01', NOW, 'US'), 'minor');
  assert.equal(ageStatus('2008-11-24', NOW, 'US'), 'adult');
  assert.equal(accountAgeStatus({ ...US, birth_date: '2009-06-01' }, NOW), 'minor');
  assert.equal(accountAgeStatus({ ...US, birth_date: '1990-01-01' }, NOW), 'adult');
  assert.equal(accountAgeStatus({ ...US, birth_date: '1990-01-01', age_signal: { verdict: 'teen', platform: 'ios', min_age: 16 } }, NOW), 'minor');
  assert.equal(accountAgeStatus({ ...US, birth_date: null, age_signal: { verdict: 'teen', platform: 'ios', min_age: 16 } }, NOW), 'minor');
  assert.equal(accountAgeStatus({ ...US, birth_date: null }, NOW), 'unknown');
  assert.equal(isMinorAccount({ ...US, birth_date: '2009-06-01' }, NOW), true, 'AI 停用');
  assert.equal(adultOnlyRestricted({ ...US, birth_date: '2009-06-01' }, NOW), true);
  // 满 18 那天自动恢复
  assert.equal(isMinorAccount({ ...US, birth_date: '2008-11-24' }, NOW), false);
  // 别的地区照旧
  assert.equal(accountAgeStatus({ age_region: 'SG', birth_date: '2009-06-01' }, NOW), 'teen');
  assert.equal(accountAgeStatus({ birth_date: '2009-06-01', age_signal: { verdict: 'teen', platform: 'ios', min_age: 16 } }, NOW), 'teen');
});
