// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (c) 2026 GEDO PTE. LTD.
/**
 * 外部模型的支持地区：按「这次请求从哪来」（所在地，cf-ipcountry）给外部车道换成区域兜底车道。
 *
 * 为什么有：Anthropic 的 Supported Regions Policy 与 OpenAI 的服务协议都不许人身在名单以外地区的终端用户用到它们的模型
 * 11-24 定：不拦人、不对用户显示任何地区提示；
 * 这类请求临时交给阿里百炼新加坡（BAILIAN_*，数据不进中国大陆），只为不违反这两家的使用限制，不代表产品支持这些地区。
 *
 * 名单照两家页面逐条抄成 ISO 两位码（2026-11-24 抓取；Anthropic 页标 Effective Nov 12, 2026，OpenAI 页没写日期）：
 *   https://www.anthropic.com/supported-countries
 *   https://developers.openai.com/api/
 * Anthropic 页写明名单国家的属地与依附地区一并支持；OpenAI 页把一部分属地单列了出来、没写这条，这里两家按同一个口径补属地
 *（否则波多黎各这样的美国属地会被当成 OpenAI 不支持）。乌克兰两家都排除了克里米亚等地区，但这些地方的 IP 国家仍是 UA，
 * 按国家码分不出来，这里按支持算。
 * 两家改名单时照页面重抄一遍；test/llm/regions.test.mjs 钉着几个关键码。
 */

/** Anthropic 名单（185 个）。 */
const ANTHROPIC_LISTED = [
  'AD', 'AE', 'AG', 'AL', 'AM', 'AO', 'AR', 'AT', 'AU', 'AZ', 'BA', 'BB', 'BD', 'BE', 'BF', 'BG', 'BH', 'BI', 'BJ', 'BN',
  'BO', 'BR', 'BS', 'BT', 'BW', 'BZ', 'CA', 'CD', 'CF', 'CG', 'CH', 'CI', 'CL', 'CM', 'CO', 'CR', 'CV', 'CY', 'CZ', 'DE',
  'DJ', 'DK', 'DM', 'DO', 'DZ', 'EC', 'EE', 'EG', 'ER', 'ES', 'ET', 'FI', 'FJ', 'FM', 'FR', 'GA', 'GB', 'GD', 'GE', 'GH',
  'GM', 'GN', 'GQ', 'GR', 'GT', 'GW', 'GY', 'HN', 'HR', 'HT', 'HU', 'ID', 'IE', 'IL', 'IN', 'IQ', 'IS', 'IT', 'JM', 'JO',
  'JP', 'KE', 'KG', 'KH', 'KI', 'KM', 'KN', 'KR', 'KW', 'KZ', 'LA', 'LB', 'LC', 'LI', 'LK', 'LR', 'LS', 'LT', 'LU', 'LV',
  'LY', 'MA', 'MC', 'MD', 'ME', 'MG', 'MH', 'MK', 'ML', 'MN', 'MR', 'MT', 'MU', 'MV', 'MW', 'MX', 'MY', 'MZ', 'NA', 'NE',
  'NG', 'NI', 'NL', 'NO', 'NP', 'NR', 'NZ', 'OM', 'PA', 'PE', 'PG', 'PH', 'PK', 'PL', 'PS', 'PT', 'PW', 'PY', 'QA', 'RO',
  'RS', 'RW', 'SA', 'SB', 'SC', 'SD', 'SE', 'SG', 'SI', 'SK', 'SL', 'SM', 'SN', 'SO', 'SR', 'SS', 'ST', 'SV', 'SZ', 'TD',
  'TG', 'TH', 'TJ', 'TL', 'TM', 'TN', 'TO', 'TR', 'TT', 'TV', 'TW', 'TZ', 'UA', 'UG', 'US', 'UY', 'UZ', 'VA', 'VC', 'VN',
  'VU', 'WS', 'ZA', 'ZM', 'ZW',
];

/** OpenAI 名单（208 个，含它单列的属地）。 */
const OPENAI_LISTED = [
  'AD', 'AE', 'AF', 'AG', 'AL', 'AM', 'AO', 'AR', 'AT', 'AU', 'AW', 'AX', 'AZ', 'BA', 'BB', 'BD', 'BE', 'BF', 'BG', 'BH',
  'BI', 'BJ', 'BL', 'BM', 'BN', 'BO', 'BR', 'BS', 'BT', 'BW', 'BZ', 'CA', 'CD', 'CF', 'CG', 'CH', 'CI', 'CL', 'CM', 'CO',
  'CR', 'CV', 'CY', 'CZ', 'DE', 'DJ', 'DK', 'DM', 'DO', 'DZ', 'EC', 'EE', 'EG', 'ER', 'ES', 'ET', 'FI', 'FJ', 'FM', 'FO',
  'FR', 'GA', 'GB', 'GD', 'GE', 'GF', 'GH', 'GL', 'GM', 'GN', 'GP', 'GQ', 'GR', 'GT', 'GW', 'GY', 'HN', 'HR', 'HT', 'HU',
  'ID', 'IE', 'IL', 'IN', 'IQ', 'IS', 'IT', 'JM', 'JO', 'JP', 'KE', 'KG', 'KH', 'KI', 'KM', 'KN', 'KR', 'KW', 'KY', 'KZ',
  'LA', 'LB', 'LC', 'LI', 'LK', 'LR', 'LS', 'LT', 'LU', 'LV', 'LY', 'MA', 'MC', 'MD', 'ME', 'MF', 'MG', 'MH', 'MK', 'ML',
  'MM', 'MN', 'MQ', 'MR', 'MT', 'MU', 'MV', 'MW', 'MX', 'MY', 'MZ', 'NA', 'NC', 'NE', 'NG', 'NI', 'NL', 'NO', 'NP', 'NR',
  'NZ', 'OM', 'PA', 'PE', 'PF', 'PG', 'PH', 'PK', 'PL', 'PM', 'PS', 'PT', 'PW', 'PY', 'QA', 'RE', 'RO', 'RS', 'RW', 'SA',
  'SB', 'SC', 'SD', 'SE', 'SG', 'SH', 'SI', 'SJ', 'SK', 'SL', 'SM', 'SN', 'SO', 'SR', 'SS', 'ST', 'SV', 'SZ', 'TD', 'TF',
  'TG', 'TH', 'TJ', 'TL', 'TM', 'TN', 'TO', 'TR', 'TT', 'TV', 'TW', 'TZ', 'UA', 'UG', 'US', 'UY', 'UZ', 'VA', 'VC', 'VN',
  'VU', 'WF', 'WS', 'YE', 'YT', 'ZA', 'ZM', 'ZW',
];

/** 名单国家的属地与依附地区：名单里有宗主国就一并算支持。 */
const DEPENDENCIES = {
  US: ['PR', 'GU', 'VI', 'AS', 'MP', 'UM'],
  GB: ['GI', 'IM', 'JE', 'GG', 'BM', 'KY', 'VG', 'TC', 'AI', 'MS', 'FK', 'SH', 'IO', 'PN', 'GS'],
  FR: ['GF', 'GP', 'MQ', 'RE', 'YT', 'PF', 'NC', 'PM', 'BL', 'MF', 'WF', 'TF'],
  NL: ['AW', 'CW', 'SX', 'BQ'],
  DK: ['GL', 'FO'],
  NO: ['SJ', 'BV'],
  AU: ['CX', 'CC', 'NF', 'HM'],
  NZ: ['CK', 'NU', 'TK'],
  FI: ['AX'],
};

function withDependencies(list) {
  const set = new Set(list);
  for (const [sovereign, deps] of Object.entries(DEPENDENCIES)) if (set.has(sovereign)) for (const d of deps) set.add(d);
  return Object.freeze(set);
}

export const SUPPORTED_REGIONS = Object.freeze({
  anthropic: withDependencies(ANTHROPIC_LISTED),
  openai: withDependencies(OPENAI_LISTED),
});

/**
 * 车道 → 它背后是哪一家。没列的车道（gedo / twin / bailian 等自有或兜底端点）不受地区名单约束。
 * cheap 缺省就是 OpenAI（同一把钥匙）；自托管把 CHEAP_BASE_URL 指到别家时，它不再算 OpenAI。
 */
export function laneFamily(lane, env = process.env) {
  if (lane === 'anthropic' || lane === 'claude_fast') return 'anthropic';
  if (lane === 'openai') return 'openai';
  if (lane === 'cheap') {
    const base = String(env.CHEAP_BASE_URL || '').trim();
    return !base || /(^|\.)openai\.com(\/|:|$)/i.test(base.replace(/^https?:\/\//i, '')) ? 'openai' : null;
  }
  return null;
}

/**
 * 这条车道这次能不能用：所在地不知道（本地直连、XX、Tor）就照旧能用——只在确知人在名单以外时才换。
 * @param {string} lane 车道名（'anthropic' / 'openai' / 'claude_fast' / 'cheap' / …）
 * @param {string|null} country 所在地两位码（大写）
 */
export function laneAllowedIn(lane, country, env = process.env) {
  const family = laneFamily(lane, env);
  if (!family || !country) return true;
  return SUPPORTED_REGIONS[family].has(String(country).toUpperCase());
}
