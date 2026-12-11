// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (c) 2026 GEDO PTE. LTD.
/**
 * 城市 / 国家的三语查表。
 *
 * 只做**查表**，不接任何外部地理服务：人生节点的地点标注是渲染用的（国旗 + 城市
 * 名），值不了一次网络往返，更值不了一个需要 key 的依赖。查不到就留 null ——
 * 前端据 country 出国旗，脏值算出来的是两个乱码方块，比没有更糟。
 *
 * 词表规模是刻意有限的：覆盖用户实际会说的城市（中日 + 东南亚 + 欧美主要城市）
 * 与所有出现过的国家名。漏掉的地名仍会作为 place.name 原样保留、只是没有国旗。
 */

// city_en → { country(ISO-3166 alpha-2), aliases[] }
// aliases 里三语都写全（含常见简称），匹配时全部小写化。
const CITIES = {
  // ── 中国大陆 ────────────────────────────────────────────────
  Beijing: { country: 'CN', aliases: ['北京', '北京市', 'ペキン', '北京市内'] },
  Shanghai: { country: 'CN', aliases: ['上海', '上海市', 'シャンハイ'] },
  Guangzhou: { country: 'CN', aliases: ['广州', '广州市', '廣州'] },
  Shenzhen: { country: 'CN', aliases: ['深圳', '深圳市', '深セン'] },
  Hangzhou: { country: 'CN', aliases: ['杭州', '杭州市'] },
  Chengdu: { country: 'CN', aliases: ['成都', '成都市'] },
  Nanjing: { country: 'CN', aliases: ['南京', '南京市'] },
  Wuhan: { country: 'CN', aliases: ['武汉', '武漢'] },
  Xian: { country: 'CN', aliases: ['西安', '西安市'] },
  Chongqing: { country: 'CN', aliases: ['重庆', '重慶'] },
  Tianjin: { country: 'CN', aliases: ['天津', '天津市'] },
  Suzhou: { country: 'CN', aliases: ['苏州', '蘇州'] },
  Qingdao: { country: 'CN', aliases: ['青岛', '青島'] },
  Xiamen: { country: 'CN', aliases: ['厦门', '廈門'] },
  Changsha: { country: 'CN', aliases: ['长沙', '長沙'] },
  Zhengzhou: { country: 'CN', aliases: ['郑州', '鄭州'] },
  Hefei: { country: 'CN', aliases: ['合肥'] },
  Jinan: { country: 'CN', aliases: ['济南', '濟南'] },
  Shenyang: { country: 'CN', aliases: ['沈阳', '瀋陽'] },
  Dalian: { country: 'CN', aliases: ['大连', '大連'] },
  Harbin: { country: 'CN', aliases: ['哈尔滨', 'ハルビン'] },
  Kunming: { country: 'CN', aliases: ['昆明'] },
  Fuzhou: { country: 'CN', aliases: ['福州'] },
  Ningbo: { country: 'CN', aliases: ['宁波', '寧波'] },
  Wuxi: { country: 'CN', aliases: ['无锡', '無錫'] },
  Dongguan: { country: 'CN', aliases: ['东莞', '東莞'] },
  Foshan: { country: 'CN', aliases: ['佛山'] },
  Sanya: { country: 'CN', aliases: ['三亚', '三亞'] },
  Lhasa: { country: 'CN', aliases: ['拉萨', '拉薩'] },
  Urumqi: { country: 'CN', aliases: ['乌鲁木齐', 'ウルムチ'] },
  // ── 港澳台 ──────────────────────────────────────────────────
  'Hong Kong': { country: 'HK', aliases: ['香港', 'ホンコン', 'hk'] },
  Macau: { country: 'MO', aliases: ['澳门', '澳門', 'マカオ', 'macao'] },
  Taipei: { country: 'TW', aliases: ['台北', '臺北', 'タイペイ'] },
  Kaohsiung: { country: 'TW', aliases: ['高雄'] },
  Taichung: { country: 'TW', aliases: ['台中', '臺中'] },
  // ── 日本 ────────────────────────────────────────────────────
  Tokyo: { country: 'JP', aliases: ['东京', '東京', 'とうきょう', '東京都'] },
  Osaka: { country: 'JP', aliases: ['大阪', 'おおさか', '大阪市'] },
  Kyoto: { country: 'JP', aliases: ['京都', 'きょうと'] },
  Yokohama: { country: 'JP', aliases: ['横滨', '横浜'] },
  Nagoya: { country: 'JP', aliases: ['名古屋'] },
  Fukuoka: { country: 'JP', aliases: ['福冈', '福岡'] },
  Sapporo: { country: 'JP', aliases: ['札幌'] },
  Kobe: { country: 'JP', aliases: ['神户', '神戸'] },
  Sendai: { country: 'JP', aliases: ['仙台'] },
  Hiroshima: { country: 'JP', aliases: ['广岛', '広島'] },
  Okinawa: { country: 'JP', aliases: ['冲绳', '沖縄'] },
  Nara: { country: 'JP', aliases: ['奈良'] },
  // ── 韩国 / 东南亚 ───────────────────────────────────────────
  Seoul: { country: 'KR', aliases: ['首尔', '首爾', 'ソウル'] },
  Busan: { country: 'KR', aliases: ['釜山', 'プサン'] },
  Singapore: { country: 'SG', aliases: ['新加坡', 'シンガポール', 'sg', '狮城'] },
  'Kuala Lumpur': { country: 'MY', aliases: ['吉隆坡', 'クアラルンプール', 'kl'] },
  Penang: { country: 'MY', aliases: ['槟城', '檳城'] },
  Bangkok: { country: 'TH', aliases: ['曼谷', 'バンコク'] },
  'Chiang Mai': { country: 'TH', aliases: ['清迈', 'チェンマイ'] },
  Phuket: { country: 'TH', aliases: ['普吉', 'プーケット'] },
  Jakarta: { country: 'ID', aliases: ['雅加达', 'ジャカルタ'] },
  Bali: { country: 'ID', aliases: ['巴厘岛', 'バリ島', 'denpasar'] },
  Manila: { country: 'PH', aliases: ['马尼拉', 'マニラ'] },
  Hanoi: { country: 'VN', aliases: ['河内', '河內', 'ハノイ'] },
  'Ho Chi Minh City': { country: 'VN', aliases: ['胡志明市', 'ホーチミン', 'saigon', '西贡'] },
  'Phnom Penh': { country: 'KH', aliases: ['金边', 'プノンペン'] },
  Yangon: { country: 'MM', aliases: ['仰光', 'ヤンゴン'] },
  // ── 南亚 / 中东 ─────────────────────────────────────────────
  Mumbai: { country: 'IN', aliases: ['孟买', 'ムンバイ'] },
  Delhi: { country: 'IN', aliases: ['德里', 'デリー', 'new delhi', '新德里'] },
  Bangalore: { country: 'IN', aliases: ['班加罗尔', 'bengaluru'] },
  Dubai: { country: 'AE', aliases: ['迪拜', 'ドバイ'] },
  'Abu Dhabi': { country: 'AE', aliases: ['阿布扎比'] },
  Doha: { country: 'QA', aliases: ['多哈', 'ドーハ'] },
  'Tel Aviv': { country: 'IL', aliases: ['特拉维夫'] },
  Istanbul: { country: 'TR', aliases: ['伊斯坦布尔', 'イスタンブール'] },
  // ── 北美 ────────────────────────────────────────────────────
  'New York': { country: 'US', aliases: ['纽约', 'ニューヨーク', 'nyc', 'new york city'] },
  'San Francisco': { country: 'US', aliases: ['旧金山', '三藩市', 'サンフランシスコ', 'sf'] },
  'Los Angeles': { country: 'US', aliases: ['洛杉矶', 'ロサンゼルス', 'la'] },
  Seattle: { country: 'US', aliases: ['西雅图', 'シアトル'] },
  Boston: { country: 'US', aliases: ['波士顿', 'ボストン'] },
  Chicago: { country: 'US', aliases: ['芝加哥', 'シカゴ'] },
  Austin: { country: 'US', aliases: ['奥斯汀'] },
  'San Diego': { country: 'US', aliases: ['圣地亚哥'] },
  'San Jose': { country: 'US', aliases: ['圣何塞', 'サンノゼ'] },
  Washington: { country: 'US', aliases: ['华盛顿', 'ワシントン', 'washington dc', 'dc'] },
  Miami: { country: 'US', aliases: ['迈阿密', 'マイアミ'] },
  Honolulu: { country: 'US', aliases: ['檀香山', 'ホノルル', '夏威夷', 'hawaii'] },
  Toronto: { country: 'CA', aliases: ['多伦多', 'トロント'] },
  Vancouver: { country: 'CA', aliases: ['温哥华', 'バンクーバー'] },
  Montreal: { country: 'CA', aliases: ['蒙特利尔'] },
  'Mexico City': { country: 'MX', aliases: ['墨西哥城'] },
  // ── 欧洲 ────────────────────────────────────────────────────
  London: { country: 'GB', aliases: ['伦敦', 'ロンドン'] },
  Manchester: { country: 'GB', aliases: ['曼彻斯特'] },
  Edinburgh: { country: 'GB', aliases: ['爱丁堡'] },
  Cambridge: { country: 'GB', aliases: ['剑桥', 'ケンブリッジ'] },
  Oxford: { country: 'GB', aliases: ['牛津', 'オックスフォード'] },
  Paris: { country: 'FR', aliases: ['巴黎', 'パリ'] },
  Lyon: { country: 'FR', aliases: ['里昂'] },
  Berlin: { country: 'DE', aliases: ['柏林', 'ベルリン'] },
  Munich: { country: 'DE', aliases: ['慕尼黑', 'ミュンヘン'] },
  Frankfurt: { country: 'DE', aliases: ['法兰克福'] },
  Hamburg: { country: 'DE', aliases: ['汉堡'] },
  Amsterdam: { country: 'NL', aliases: ['阿姆斯特丹', 'アムステルダム'] },
  Brussels: { country: 'BE', aliases: ['布鲁塞尔'] },
  Zurich: { country: 'CH', aliases: ['苏黎世', 'チューリッヒ'] },
  Geneva: { country: 'CH', aliases: ['日内瓦'] },
  Vienna: { country: 'AT', aliases: ['维也纳', 'ウィーン'] },
  Madrid: { country: 'ES', aliases: ['马德里', 'マドリード'] },
  Barcelona: { country: 'ES', aliases: ['巴塞罗那', 'バルセロナ'] },
  Lisbon: { country: 'PT', aliases: ['里斯本', 'リスボン'] },
  Rome: { country: 'IT', aliases: ['罗马', 'ローマ'] },
  Milan: { country: 'IT', aliases: ['米兰', 'ミラノ'] },
  Stockholm: { country: 'SE', aliases: ['斯德哥尔摩'] },
  Copenhagen: { country: 'DK', aliases: ['哥本哈根'] },
  Oslo: { country: 'NO', aliases: ['奥斯陆'] },
  Helsinki: { country: 'FI', aliases: ['赫尔辛基'] },
  Dublin: { country: 'IE', aliases: ['都柏林', 'ダブリン'] },
  Warsaw: { country: 'PL', aliases: ['华沙'] },
  Prague: { country: 'CZ', aliases: ['布拉格', 'プラハ'] },
  Budapest: { country: 'HU', aliases: ['布达佩斯'] },
  Athens: { country: 'GR', aliases: ['雅典'] },
  Moscow: { country: 'RU', aliases: ['莫斯科', 'モスクワ'] },
  // ── 大洋洲 / 其他 ───────────────────────────────────────────
  Sydney: { country: 'AU', aliases: ['悉尼', 'シドニー'] },
  Melbourne: { country: 'AU', aliases: ['墨尔本', 'メルボルン'] },
  Brisbane: { country: 'AU', aliases: ['布里斯班'] },
  Perth: { country: 'AU', aliases: ['珀斯'] },
  Auckland: { country: 'NZ', aliases: ['奥克兰', 'オークランド'] },
  'Sao Paulo': { country: 'BR', aliases: ['圣保罗', 'são paulo'] },
  'Buenos Aires': { country: 'AR', aliases: ['布宜诺斯艾利斯'] },
  Santiago: { country: 'CL', aliases: ['圣地亚哥智利'] },
  'Cape Town': { country: 'ZA', aliases: ['开普敦'] },
  Nairobi: { country: 'KE', aliases: ['内罗毕'] },
  Cairo: { country: 'EG', aliases: ['开罗', 'カイロ'] },
};

// 国家名 → ISO 码。用于「移民去日本」这种只说国家的句子（city 留 null）。
const COUNTRIES = {
  CN: ['中国', '中國', '中华人民共和国', 'china', '中国大陆'],
  JP: ['日本', 'japan', 'にほん', 'にっぽん'],
  SG: ['新加坡', 'singapore', 'シンガポール'],
  US: ['美国', '美國', 'united states', 'usa', 'america', 'アメリカ', '米国'],
  GB: ['英国', '英國', 'united kingdom', 'uk', 'britain', 'イギリス', '英国本土'],
  CA: ['加拿大', 'canada', 'カナダ'],
  AU: ['澳大利亚', '澳洲', 'australia', 'オーストラリア'],
  NZ: ['新西兰', 'new zealand', 'ニュージーランド'],
  DE: ['德国', '德國', 'germany', 'ドイツ'],
  FR: ['法国', '法國', 'france', 'フランス'],
  NL: ['荷兰', 'netherlands', 'holland', 'オランダ'],
  CH: ['瑞士', 'switzerland', 'スイス'],
  SE: ['瑞典', 'sweden'],
  NO: ['挪威', 'norway'],
  DK: ['丹麦', 'denmark'],
  FI: ['芬兰', 'finland'],
  IE: ['爱尔兰', 'ireland', 'アイルランド'],
  ES: ['西班牙', 'spain', 'スペイン'],
  IT: ['意大利', 'italy', 'イタリア'],
  PT: ['葡萄牙', 'portugal'],
  KR: ['韩国', '韓國', 'south korea', 'korea', '韓国'],
  TH: ['泰国', '泰國', 'thailand', 'タイ'],
  MY: ['马来西亚', 'malaysia', 'マレーシア'],
  ID: ['印尼', '印度尼西亚', 'indonesia'],
  VN: ['越南', 'vietnam', 'ベトナム'],
  PH: ['菲律宾', 'philippines'],
  IN: ['印度', 'india', 'インド'],
  AE: ['阿联酋', 'uae', 'united arab emirates'],
  HK: ['香港', 'hong kong'],
  MO: ['澳门', '澳門', 'macau', 'macao'],
  TW: ['台湾', '臺灣', '台灣', 'taiwan', '台'],
  BR: ['巴西', 'brazil'],
  MX: ['墨西哥', 'mexico'],
  RU: ['俄罗斯', 'russia'],
  TR: ['土耳其', 'turkey'],
  IL: ['以色列', 'israel'],
  ZA: ['南非', 'south africa'],
};

// 别名 → { city, country }。模块加载时建一次。
const INDEX = new Map();
for (const [city, def] of Object.entries(CITIES)) {
  const entry = { city, country: def.country };
  INDEX.set(city.toLowerCase(), entry);
  for (const a of def.aliases) INDEX.set(String(a).toLowerCase(), entry);
}
// 国家名单独一张表：命中它 city 是 null（「搬去日本」不该被说成搬去某个城市）。
const COUNTRY_INDEX = new Map();
for (const [code, names] of Object.entries(COUNTRIES)) {
  for (const n of names) COUNTRY_INDEX.set(String(n).toLowerCase(), code);
}

/**
 * 精确查一个地名。
 * @returns {{ city: string|null, country: string|null } | null} 查不到返回 null。
 */
export function lookupPlace(name) {
  if (typeof name !== 'string') return null;
  const key = name.trim().toLowerCase();
  if (!key) return null;
  const city = INDEX.get(key);
  if (city) return { city: city.city, country: city.country };
  const country = COUNTRY_INDEX.get(key);
  if (country) return { city: null, country };
  return null;
}

/**
 * 在一段文本里找**第一个**已知地名（规则兜底用）。
 *
 * 按别名长度从长到短扫，避免「上海」先被「上」之类的短别名截胡；只在词表内
 * 匹配，所以不会把随便一个词认成地名。
 */
const LATIN_ONLY = /^[a-z][a-z\s'’.-]*$/;
const WORD_CHAR = /[a-z0-9]/;

/**
 * 扫描用的键集合。两条纪律，都是被真句子打出来的：
 *
 * 1. **拉丁字母的别名必须整词匹配。** 「moved from Shanghai to Singapore last
 *    year」里的 "last year" 含 "la"，纯子串匹配会把它认成洛杉矶。
 * 2. **两字母的拉丁缩写不进扫描表。** 'sf' / 'kl' / 'dc' / 'la' 这类即便加了词
 *    边界，在自由文本里也太容易撞上；它们只保留给 lookupPlace（调用方明确拿一个
 *    地名来查，不是猜）。CJK 的两字地名（上海 / 东京）恰恰相反——它们是主力，
 *    且中日文没有词边界可言，照常参与扫描。
 */
let SORTED_KEYS = null;
function scanKeys() {
  if (SORTED_KEYS) return SORTED_KEYS;
  SORTED_KEYS = [...INDEX.keys(), ...COUNTRY_INDEX.keys()]
    .filter((k) => !(LATIN_ONLY.test(k) && k.length <= 2))
    .sort((a, b) => b.length - a.length);
  return SORTED_KEYS;
}

/** 命中位置是否构成一次合法匹配（拉丁键要求两侧不是字母数字）。 */
function matchAt(hay, key, at) {
  if (!LATIN_ONLY.test(key)) return true;
  const before = at > 0 ? hay[at - 1] : '';
  const after = at + key.length < hay.length ? hay[at + key.length] : '';
  return !WORD_CHAR.test(before) && !WORD_CHAR.test(after);
}

export function detectPlaceInText(text) {
  const all = detectPlacesInText(text);
  return all.length ? all[0] : null;
}

/**
 * 找出文本里**所有**已知地名，按出现位置升序，去重（同一地点只留最早那次）。
 *
 * 迁徙句里方向是有意义的：「从上海搬到东京」两个地名都在词表里，取第一个会把
 * 出发地当成目的地。调用方据 kind 决定取首取尾（detectPlaceInText 保留原语义
 * ＝取第一个，其余场景仍然用它）。
 */
export function detectPlacesInText(text) {
  if (typeof text !== 'string' || !text.trim()) return [];
  const hay = text.toLowerCase();
  const out = [];
  const seen = new Set();
  // 已被更长别名占用的字符区间不再重复匹配（「上海」命中后，「上」不该再算一次）。
  const taken = [];
  for (const key of scanKeys()) {
    let from = 0;
    for (;;) {
      const at = hay.indexOf(key, from);
      if (at < 0) break;
      from = at + 1;
      if (!matchAt(hay, key, at)) continue;
      if (taken.some(([s2, e2]) => at < e2 && at + key.length > s2)) continue;
      const hit = lookupPlace(key);
      if (!hit) continue;
      const id = `${hit.city || ''}|${hit.country || ''}`;
      taken.push([at, at + key.length]);
      if (seen.has(id)) continue;
      seen.add(id);
      out.push({ at, name: key, ...hit });
    }
  }
  return out.sort((a, b) => a.at - b.at);
}

export const KNOWN_PLACE_COUNT = INDEX.size + COUNTRY_INDEX.size;
