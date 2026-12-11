// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (c) 2026 GEDO PTE. LTD.
/**
 * 年龄门槛。
 * 纯函数，不连库——ai-consent.mjs 的出站闸、account 的注册、/v1/me/age 与 adultOnlyGate、运营台都用这一份，免得各算各的。
 *
 *   MIN_AGE                        16  不满 → minor：AI 停用，只留导出、删除账号、退出登录（与 18+ 时的「不满 18」同一种处理）
 *   ADULT_AGE                      18  16–17 → teen：核心功能照常，只给成年人的几样（公开分身、分身电话、World、和智伴的通话、
 *                                      网页订阅）关着，满 18 那天自动打开——见 adultOnlyRestricted
 *   parseBirthDate(v)              'YYYY-MM-DD'（真实存在的日子、1900 年以后、不晚于今天）→ 原样字符串；不合法 → null
 *   ageOn(birthDate, now)          到 now 那天满几岁（按 UTC 日历日算：生日当天算满）
 *   isMinorBirthDate(d, now)       填了且不满 16 岁 → true；没填或不合法 → false（没填的不拦，只是客户端每次都问）
 *   ageStatus(d, now)              'adult' | 'teen' | 'minor' | 'unknown'
 *
 * 本人只能填一次（PUT /v1/me/age 再改 409）。填错了走客服工单申诉，运营在运营台更正（store-write 的 correctBirthDate，带工单号审计）。
 * 申诉的口径：人工判断，**不收证件**——不让人上传身份证 / 护照 / 证件照，系统也不存这类材料。
 *
 * 商店 / 系统给的年龄信号（11-26，国家区分调研 §2.6「接商店和操作系统的年龄信号」）：
 *   iOS   DeclaredAgeRange（iOS 26.2+，`AgeRangeService.requestAgeRange(ageGates: 16, 18)`；12-07 之前的包问的是 18 一道线）
 *   安卓  Play Age Signals（`checkAgeSignals` 的 ageLower / ageUpper；缺省四档 0-12 / 13-15 / 16-17 / 18+）
 * App 只在系统说「这个人所在的地方要求」时才问（得州现在要求，2027 起加州、巴西等），问到了报 POST /v1/me/age/signal。
 *   ageSignalVerdict({ lower, upper })   整段不满 16 → 'minor'；整段满 18 → 'adult'；整段不满 18（不管下限）→ 'teen'；
 *                                        别的（跨 18、只说满 16、没给）→ null。teen 的意思是「商店说不满 18、没说不满 16」：
 *                                        旧包问 18 一道线给的 [0, 17] 也落在这里，满不满 16 由出生日期定
 *   parseAgeSignal(body, now)            → { verdict, platform, method, at, min_age }（只存结论，不存年龄段本身）；判不出 → null。
 *                                        min_age 记下判它时的门槛：12-07 之前存的没有这一项，那时的 minor 是按 18 判的
 *   signalVerdictOf(signal)              存下的信号读成今天的口径：没有 min_age 的旧 minor → 'teen'
 *   accountAgeStatus(user, now)          账号的年龄状态，取严的：商店或出生日期说不满 16 → 'minor'；没填出生日期 → 'unknown'
 *                                        （商店说什么都照样要填：世界读出生年，满不满 16 也要靠它）；商店或出生日期说不满 18 → 'teen'
 *   isMinorAccount(user, now)            accountAgeStatus === 'minor'（AI 出站闸）
 *   adultOnlyRestricted(user, now)       只给成年人的功能要不要关：teen、minor，以及没填出生日期但商店说不满 18 的
 *                                        （没填出生日期、商店也没说的不拦，与 AI 闸「没填的不拦」同口径）
 * 商店说不满 16 / 不满 18 的不能靠运营更正出生日期解开：要本人在 Apple / Google 那边改对年龄，下一次信号说了才解。
 * 信号只用来判年龄门槛，不进统计（Google Play 的条款只许用于给合适年龄的内容）。
 *
 * 按地区的门槛：
 *   AGE_POLICY                     { default: { min: 16, adult: 18 }, US: { min: 18, adult: 18 } }——律师回话后改这张表
 *   agePolicyFor(region)           地区码 → 门槛；不在表里的（含没有）→ default
 *   ageRegionOf({ countries, timezones })  任一国家码是表里的地区、或任一时区落在该地区的时区表里 → 该地区；否则 null
 *                                  （宁可多判：被误判的走年龄申诉，运营台清掉 age_region）
 *   账号的地区记在 users.age_region：判过就不自动撤（居住国本人能改，「改一下就放行」等于给了绕法），只有运营能清。
 *   上面各函数多收一个 region（账号级的从 user.age_region 取）；不传按 default 算，所以旧调用方不用改。
 *   US 的 min 与 adult 相同，所以美国账号没有 teen 档：不满 18 → minor；商店说「不满 18」（teen）也落成 minor。
 */

export const MIN_AGE = 16;
export const ADULT_AGE = 18;

export const AGE_POLICY = Object.freeze({
  default: Object.freeze({ min: MIN_AGE, adult: ADULT_AGE }),
  US: Object.freeze({ min: 18, adult: 18 }),
});

/** 有自己门槛的地区（不含 default）。 */
export const AGE_REGIONS = Object.freeze(Object.keys(AGE_POLICY).filter((k) => k !== 'default'));

const regionKey = (region) => {
  const r = typeof region === 'string' ? region.trim().toUpperCase() : '';
  return AGE_REGIONS.includes(r) ? r : null;
};

export function agePolicyFor(region) {
  return AGE_POLICY[regionKey(region)] ?? AGE_POLICY.default;
}

/** 美国 50 州与华盛顿特区用的 IANA 时区（含旧别名）；America/* 整体还有加拿大、拉美，不能整段当美国。 */
const REGION_TIME_ZONES = Object.freeze({
  US: new Set([
    'America/New_York', 'America/Detroit', 'America/Kentucky/Louisville', 'America/Kentucky/Monticello', 'America/Louisville',
    'America/Indiana/Indianapolis', 'America/Indiana/Vincennes', 'America/Indiana/Winamac', 'America/Indiana/Marengo',
    'America/Indiana/Petersburg', 'America/Indiana/Vevay', 'America/Indiana/Tell_City', 'America/Indiana/Knox',
    'America/Indianapolis', 'America/Fort_Wayne', 'America/Knox_IN',
    'America/Chicago', 'America/Menominee', 'America/North_Dakota/Center', 'America/North_Dakota/New_Salem', 'America/North_Dakota/Beulah',
    'America/Denver', 'America/Boise', 'America/Shiprock', 'Navajo', 'America/Phoenix',
    'America/Los_Angeles', 'America/Anchorage', 'America/Juneau', 'America/Sitka', 'America/Metlakatla', 'America/Yakutat',
    'America/Nome', 'America/Adak', 'America/Atka', 'Pacific/Honolulu',
    'US/Eastern', 'US/Central', 'US/Mountain', 'US/Pacific', 'US/Alaska', 'US/Hawaii', 'US/Arizona', 'US/Michigan',
    'US/Aleutian', 'US/East-Indiana', 'US/Indiana-Starke',
  ]),
});

export function ageRegionOf({ countries = [], timezones = [] } = {}) {
  for (const c of countries) {
    const r = regionKey(c);
    if (r) return r;
  }
  for (const tz of timezones) {
    if (typeof tz !== 'string') continue;
    for (const r of AGE_REGIONS) if (REGION_TIME_ZONES[r]?.has(tz.trim())) return r;
  }
  return null;
}

const DATE_RE = /^(\d{4})-(\d{2})-(\d{2})$/;

const nowDate = (now) => (now instanceof Date ? now : new Date(typeof now === 'number' ? now : Date.now()));

export function parseBirthDate(value, now = Date.now()) {
  if (typeof value !== 'string') return null;
  const m = DATE_RE.exec(value.trim());
  if (!m) return null;
  const [y, mo, d] = [Number(m[1]), Number(m[2]), Number(m[3])];
  if (y < 1900) return null;
  const dt = new Date(Date.UTC(y, mo - 1, d));
  if (dt.getUTCFullYear() !== y || dt.getUTCMonth() !== mo - 1 || dt.getUTCDate() !== d) return null;
  const today = nowDate(now);
  if (dt.getTime() > Date.UTC(today.getUTCFullYear(), today.getUTCMonth(), today.getUTCDate())) return null;
  return `${m[1]}-${m[2]}-${m[3]}`;
}

export function ageOn(birthDate, now = Date.now()) {
  const d = parseBirthDate(birthDate, now);
  if (!d) return null;
  const [y, mo, day] = d.split('-').map(Number);
  const t = nowDate(now);
  let age = t.getUTCFullYear() - y;
  if (t.getUTCMonth() + 1 < mo || (t.getUTCMonth() + 1 === mo && t.getUTCDate() < day)) age -= 1;
  return age;
}

export function isMinorBirthDate(birthDate, now = Date.now(), region = null) {
  const age = ageOn(birthDate, now);
  return age !== null && age < agePolicyFor(region).min;
}

export function ageStatus(birthDate, now = Date.now(), region = null) {
  const age = ageOn(birthDate, now);
  if (age === null) return 'unknown';
  const policy = agePolicyFor(region);
  if (age < policy.min) return 'minor';
  return age < policy.adult ? 'teen' : 'adult';
}

export const AGE_SIGNAL_PLATFORMS = Object.freeze(['ios', 'android']);
/** 年龄是怎么来的：本人报的 / 家长报的 / 商店核过的（iOS 的 confirmed 与旧的 *Checked，安卓的 TIER_C / TIER_D）。 */
export const AGE_SIGNAL_METHODS = Object.freeze(['self_declared', 'guardian_declared', 'confirmed']);

// 没给（null / undefined）→ null；给了但不是 0–150 的整数 → NaN（整条判不出，不当成没给）
const boundOf = (v) => (v === null || v === undefined ? null : Number.isInteger(v) && v >= 0 && v <= 150 ? v : NaN);

export function ageSignalVerdict({ lower, upper } = {}) {
  const lo = boundOf(lower);
  const up = boundOf(upper);
  if (Number.isNaN(lo) || Number.isNaN(up)) return null;
  if (lo !== null && up !== null && lo > up) return null;
  if (up !== null && up < MIN_AGE) return 'minor';
  if (lo !== null && lo >= ADULT_AGE) return 'adult';
  if (up !== null && up < ADULT_AGE) return 'teen';
  return null;
}

export function parseAgeSignal(body, now = Date.now()) {
  if (!body || typeof body !== 'object' || Array.isArray(body)) return null;
  const platform = AGE_SIGNAL_PLATFORMS.includes(body.platform) ? body.platform : null;
  if (!platform) return null;
  const verdict = ageSignalVerdict(body);
  if (!verdict) return null;
  const method = AGE_SIGNAL_METHODS.includes(body.method) ? body.method : null;
  return { verdict, platform, method, at: nowDate(now).toISOString(), min_age: MIN_AGE };
}

const SIGNAL_VERDICTS = new Set(['minor', 'teen', 'adult']);

export function signalVerdictOf(signal) {
  const v = signal?.verdict;
  if (!SIGNAL_VERDICTS.has(v)) return null;
  // 12-07 之前存的没有 min_age：那时按 18 一道线判，minor 只说明「不满 18」
  if (signal.min_age == null) return v === 'minor' ? 'teen' : v;
  return v;
}

/** 账号适用的门槛：按 users.age_region。 */
export function accountAgePolicy(user) {
  return agePolicyFor(user?.age_region);
}

export function accountAgeStatus(user, now = Date.now()) {
  let signal = signalVerdictOf(user?.age_signal);
  // 商店的 teen 是「不满 18」：门槛就是 18 的地区（美国），这就是不满门槛
  if (signal === 'teen' && accountAgePolicy(user).min >= ADULT_AGE) signal = 'minor';
  const birth = ageStatus(user?.birth_date, now, user?.age_region);
  if (signal === 'minor' || birth === 'minor') return 'minor';
  if (birth === 'unknown') return 'unknown';
  if (signal === 'teen' || birth === 'teen') return 'teen';
  return 'adult';
}

export function isMinorAccount(user, now = Date.now()) {
  return accountAgeStatus(user, now) === 'minor';
}

export function adultOnlyRestricted(user, now = Date.now()) {
  const status = accountAgeStatus(user, now);
  if (status === 'teen' || status === 'minor') return true;
  return status === 'unknown' && signalVerdictOf(user?.age_signal) === 'teen';
}

export default {
  MIN_AGE, ADULT_AGE, AGE_POLICY, AGE_REGIONS, agePolicyFor, ageRegionOf, accountAgePolicy, parseBirthDate, ageOn, isMinorBirthDate, ageStatus,
  AGE_SIGNAL_PLATFORMS, AGE_SIGNAL_METHODS, ageSignalVerdict, parseAgeSignal, signalVerdictOf, accountAgeStatus, isMinorAccount, adultOnlyRestricted,
};
