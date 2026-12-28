// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (c) 2026 GEDO PTE. LTD.
/**
 * 共享范围：一个接入的 AI 能读到你的哪些记忆。
 *
 * 纯函数：设置的形状与校验、生活 / 工作与敏感类的判定、一条东西给不给、给多少。
 * **执行点只有一处**——`mcp/memory-reads.mjs`（MCP 的读工具、护照的「我看得见什么」都调它）；
 * 这里只回答「这一条按这份范围该怎么出去」，不读库。
 *
 * 一份范围（按连接记，没设过＝默认档 Q17「全部，但不含敏感类」）：
 *   context         all | work | life      只给工作 / 只给生活
 *   sensitive       none | summary | full  敏感类不给 / 只给一句概括 / 给（默认不给）
 *   exclude_dims    八维里勾掉的
 *   exclude_people  图鉴里选的人（人物卡 id；卡删了、并进别的卡了也照样算，见下面「名单里的人没了人物卡」）
 *   detail          verbatim | summary     原话 / 只给概括（每条只给第一句，不给出处原话）
 *
 * 三条判定规矩：
 *   · 敏感类（§7.3）：健康 / 财务 / 法律 / 他人隐私 / 精确位置 / 宗教与政治。打标（第 3b 批，模型）给了就用；
 *     没打过标的现判（下面的关键词，三语），说到身体又说不准的先按「拿不准」（sensitiveOfOwn）；画像从不打标，健康 / 财务两维整维算敏感（SENSITIVE_DIMS），
 *     生活偏好里过敏 / 轮椅 / 清真这几个受控值本身算敏感（SENSITIVE_PREFERENCE_VALUES）。
 *     **判不准的（'maybe'）按敏感处理**（§7.3、红线 6）。
 *     电话、邮箱这类 PII 不算敏感类——它们照旧由脱敏抹掉，不必整条藏起来。
 *   · 生活 / 工作：「只给工作」要**认得出是工作**才给（认不出的不给：给工作 AI 的东西宁少勿多）；
 *     「只给生活」只挡**认得出是工作**的（认不出的多半是生活里的事）。
 *   · 被挡下的条目**不留痕**：不回「还有 n 条没给你」——对一个敏感词查询说「有一条没给」，本身就泄露了它存在。
 */
import { LIFE_DIMENSIONS } from './constants.mjs';

export const SHARE_CONTEXTS = Object.freeze(['all', 'work', 'life']);
export const SHARE_SENSITIVE = Object.freeze(['none', 'summary', 'full']);
export const SHARE_DETAIL = Object.freeze(['verbatim', 'summary']);
export const SHARE_PRESETS = Object.freeze(['all', 'work', 'life', 'custom']);
/** 敏感类别（§7.3）。'maybe'＝判不准，按敏感处理（不在这张表里：它不是一个类别，是一个「拿不准」）。 */
export const SENSITIVE_CATEGORIES = Object.freeze(['health', 'finance', 'legal', 'others_privacy', 'precise_location', 'beliefs']);

/** 默认档（Q17）：全部，但不含敏感类。 */
export const DEFAULT_SHARE = Object.freeze({
  preset: 'all', context: 'all', sensitive: 'none', exclude_dims: Object.freeze([]), exclude_people: Object.freeze([]), detail: 'verbatim',
});

// ── 世界的范围─────────────
//
// 世界经投影口读你的东西，主体是 `world:<id>`。默认比外部 AI 严：敏感类不给、情节只给概括、
// 人只给关系词（「李明」→「你哥哥」，没有关系就写「某人」；条数不变）。这份默认是红线的一部分：
// 范围行坏了或没设过，退回的是**世界的**默认，不是外部 AI 的。
// 世界键的抽屉只能往严里调：不出原话、敏感类最多到「只给一句概括」、人最多到「关系词」——超过的写入回 400
// （照 normalizeShare「不静默改写」的规矩）。`people` 字段只在世界键上出现，外部 AI 的那份形状不变。
export const SHARE_PEOPLE = Object.freeze(['show', 'relation', 'hide']);
// 测试世界的 id 以 `__` 开头（manifest.mjs TEST_WORLD_ID_RE），同一套规矩照样管它。
export const WORLD_SHARE_KEY_RE = /^world:[a-z_][a-z0-9_]{0,39}$/;
// 来路的范围键 `replay:<world_id>`（PRD §6.5、附录 G §10 第 9 条）：P2 才有它自己的默认与封顶，在那之前写进来的
// 只会落到外部 AI 的默认上——所以先把前缀占住，读写都回 reserved_key。
export const RESERVED_SHARE_KEY_RE = /^replay:[a-z_][a-z0-9_]{0,39}$/;
// 「它带着 · 改」抽屉（PRD §2.12，v1.5）：世界默认只带分身页上所有人看得到的公开资料（about）与认知（只带档）；
// 画像、八维（不含健康财务）、目标、几条记忆的概括、它知道的日子（dates：租约到期这类只到月的日子，经投影口 milestones）
// 按行打开，开了才带。about 一行关不掉（它本来就是公开的）。
// 「去过的地方」不是这里的一行：足迹住在世界的个人层（地图照亮，不进推演）；它由下面的 places 管建议出不出。
export const WORLD_CARRY_ROWS = Object.freeze(['about', 'cognition', 'profile', 'dimensions', 'goals', 'memories', 'dates']);
export const WORLD_DEFAULT_CARRY = Object.freeze({ about: true, cognition: true, profile: false, dimensions: false, goals: false, memories: false, dates: false });
// 去过的地方（PRD §4.2）：家这一侧的足迹草稿出不出、以后点头之后给邻居看到多细。封顶 city；none＝不再建议。
export const WORLD_PLACES = Object.freeze(['none', 'country', 'city']);
export const WORLD_DEFAULT_SHARE = Object.freeze({
  preset: 'all', context: 'all', sensitive: 'none', exclude_dims: Object.freeze([]), exclude_people: Object.freeze([]),
  detail: 'summary', people: 'relation', carry: WORLD_DEFAULT_CARRY, places: 'city',
});

/** 库里那份抽屉（宽松）：认不出的行回默认；about 永远开。 */
function readCarry(raw) {
  const out = { ...WORLD_DEFAULT_CARRY };
  if (raw && typeof raw === 'object') {
    for (const row of WORLD_CARRY_ROWS) if (row !== 'about' && typeof raw[row] === 'boolean') out[row] = raw[row];
  }
  return out;
}
const WORLD_CAPS = Object.freeze({
  sensitive: Object.freeze(['none', 'summary']),
  detail: Object.freeze(['summary']),
  people: Object.freeze(['relation', 'hide']),
});

/** 这一份是不是世界的范围（世界的那份才带 people 字段）。 */
export function isWorldShare(share) {
  return !!share && typeof share.people === 'string';
}

export function isWorldShareKey(key) {
  return WORLD_SHARE_KEY_RE.test(String(key || ''));
}

/** 预留的范围键（今天不能读写）。 */
export function isReservedShareKey(key) {
  return RESERVED_SHARE_KEY_RE.test(String(key || ''));
}

/** 这个键的默认档：世界键是世界的默认，其余是外部 AI 的（Q17）。 */
export function defaultsForKey(key) {
  return isWorldShareKey(key) ? WORLD_DEFAULT_SHARE : DEFAULT_SHARE;
}

const isWorldDefaults = (d) => d === WORLD_DEFAULT_SHARE;

/** 预设三档展开成整份范围（按这个键的默认：世界键的预设照样是概括、关系词）。 */
export function fromPreset(preset, defaults = DEFAULT_SHARE) {
  if (preset !== 'all' && preset !== 'work' && preset !== 'life') return null;
  return {
    preset, context: preset, sensitive: defaults.sensitive, exclude_dims: [], exclude_people: [], detail: defaults.detail,
    ...(isWorldDefaults(defaults) ? { people: defaults.people, carry: { ...WORLD_DEFAULT_CARRY }, places: defaults.places } : {}),
  };
}

/** 一份范围落在哪一档：只动了「生活 / 工作」的是预设，动了别的就是「自定」（以这个键的默认为基准）。 */
export function presetOf(s, defaults = DEFAULT_SHARE) {
  const plain = s.sensitive === defaults.sensitive && s.detail === defaults.detail
    && !(s.exclude_dims || []).length && !(s.exclude_people || []).length
    && (!isWorldDefaults(defaults) || s.people === defaults.people);
  return plain ? s.context : 'custom';
}

const uniq = (arr) => [...new Set(arr)];

// ── 名单里的人没了人物卡 ──────────────────────────────────────────────────────
//
// 名单存的是卡的编号，认正文靠卡上的名字：卡一删，名字就没处查了。所以删的那一刻把名字和别名留在名单旁边
// （people_names: [{ id, name, aliases }]），认的时候两边都看；并进别的卡的，名单跟到并进去的那张。
// 同一个编号可以有几条，后来的排在后面。改的时候只换编号、只往后加，不删中间的、不重排：没有钥匙时那几格是占位，
// 挪了位置就对不上密文。名字只从卡上来，客户端发来的不算；出口一律换成 gone_people（shareForOwner）。

const LOCKED = '⟨sealed⟩';   // 没有钥匙时读到的占位（lib/vault-codec.mjs 的 SENTINEL）：不当名字留
const isPerson = (card) => (card?.entity_type ?? card?.type ?? 'person') === 'person';
const namesOf = (p) => [p?.name, ...(Array.isArray(p?.aliases) ? p.aliases : [])].map((n) => String(n || '').trim()).filter(Boolean);
const keptNames = (raw, ids) => (Array.isArray(raw) ? raw : []).filter((p) => p && ids.includes(p.id))
  .map((p) => ({ id: p.id, name: p.name ?? null, aliases: Array.isArray(p.aliases) ? [...p.aliases] : [] }));

/** 名单旁边留着的名字：只带还在名单里的；一个都没有就没有这一格。 */
const withNames = (raw, ids) => { const kept = keptNames(raw, ids); return kept.length ? { people_names: kept } : {}; };

/** 要删这张卡了：名单里有他就把名字留下。→ 新的一份；名单里没有他（这一份不用动）回 null。 */
export function keepDeletedPerson(row, card, field = 'exclude_people') {
  const names = namesOf(card).filter((n) => n !== LOCKED);
  if (!names.length || !(row?.[field] || []).includes(card.id)) return null;
  return { ...row, people_names: [...(row.people_names || []), { id: card.id, name: names[0], aliases: names.slice(1) }] };
}

/** 两张卡并成一张了：名单跟到并进去的那张；并完的卡上装不下的叫法（别名有上限）留在旁边。source、target 是并之前的两张，merged 是并完的。 */
export function followMergedPerson(row, { source, target, merged }, field = 'exclude_people') {
  const ids = row?.[field] || [];
  const listed = ids.includes(source.id);
  if (!listed && !ids.includes(target.id)) return null;
  const lost = uniq([...namesOf(source), ...namesOf(target)]).filter((n) => n !== LOCKED && !namesOf(merged).includes(n));
  if (!listed && !lost.length) return null;
  const kept = (row.people_names || []).map((p) => (p?.id === source.id ? { ...p, id: target.id } : p));
  if (lost.length) kept.push({ id: target.id, name: lost[0], aliases: lost.slice(1) });
  return { ...row, [field]: uniq(ids.map((id) => (id === source.id ? target.id : id))), ...(kept.length ? { people_names: kept } : {}) };
}

/**
 * 给你自己看的那一份：留着的名字不带出去，换成名单里已经没有人物卡的那几位 gone_people: [{ id, name }]（一位都没有就没有这一格；
 * 名字没留下的，name 是 null）。cards 是你的全部图鉴卡；没读到就给 null，那时不说谁没了。
 */
export function shareForOwner(row, cards, field = 'exclude_people') {
  const { people_names: _names, ...rest } = row || {};
  if (!cards) return rest;
  const ids = row?.[field] || [];
  const kept = keptNames(row?.people_names, ids);
  const byId = new Map(cards.map((c) => [c.id, c]));
  const nameOf = (id) => [byId.get(id), ...kept.filter((p) => p.id === id).reverse()].map((p) => p?.name).find((n) => n && n !== LOCKED) ?? null;
  const gone = ids.filter((id) => !byId.has(id) || !isPerson(byId.get(id))).map((id) => ({ id, name: nameOf(id) }));
  return gone.length ? { ...rest, gone_people: gone } : rest;
}

/**
 * 校验一份要写进去的范围（PUT 用）：认不出的值回错误码，不静默改写——你在界面上点的是什么，存的就是什么。
 * @param {object} input
 * @param {{ peopleIds?: Iterable<string>, current?: object }} [opts] peopleIds：你图鉴里的人物卡 id（不认识的人写不进来）；
 *   current：现在存着的那份（readShare 读出来的）——本来就在名单里的，卡没了也认得，留着的名字跟着走
 * @returns {{ ok: true, share: object } | { ok: false, code: string }}
 */
export function normalizeShare(input, { peopleIds, defaults = DEFAULT_SHARE, current = null } = {}) {
  const src = input && typeof input === 'object' ? input : {};
  const world = isWorldDefaults(defaults);
  if (src.preset !== undefined && !SHARE_PRESETS.includes(src.preset)) return { ok: false, code: 'bad_preset' };
  const context = src.context ?? defaults.context;
  if (!SHARE_CONTEXTS.includes(context)) return { ok: false, code: 'bad_context' };
  const sensitive = src.sensitive ?? defaults.sensitive;
  if (!(world ? WORLD_CAPS.sensitive : SHARE_SENSITIVE).includes(sensitive)) return { ok: false, code: 'bad_sensitive' };
  const detail = src.detail ?? defaults.detail;
  if (!(world ? WORLD_CAPS.detail : SHARE_DETAIL).includes(detail)) return { ok: false, code: 'bad_detail' };
  const dims = src.exclude_dims ?? [];
  if (!Array.isArray(dims) || dims.some((d) => !LIFE_DIMENSIONS.includes(d))) return { ok: false, code: 'bad_dims' };
  const people = src.exclude_people ?? [];
  if (!Array.isArray(people) || people.length > 50) return { ok: false, code: 'bad_people' };
  const known = peopleIds ? new Set([...peopleIds, ...(current?.exclude_people || [])]) : null;
  if (people.some((p) => typeof p !== 'string' || (known && !known.has(p)))) return { ok: false, code: 'bad_people' };
  const share = { context, sensitive, exclude_dims: uniq(dims), exclude_people: uniq(people), detail };
  if (world) {
    const shown = src.people ?? defaults.people;
    if (!WORLD_CAPS.people.includes(shown)) return { ok: false, code: 'bad_people' };
    share.people = shown;
    const carry = src.carry ?? defaults.carry;
    if (!carry || typeof carry !== 'object' || Array.isArray(carry)) return { ok: false, code: 'bad_carry' };
    for (const [row, on] of Object.entries(carry)) {
      if (!WORLD_CARRY_ROWS.includes(row) || typeof on !== 'boolean' || (row === 'about' && !on)) return { ok: false, code: 'bad_carry' };
    }
    share.carry = readCarry(carry);
    const places = src.places ?? defaults.places;
    if (!WORLD_PLACES.includes(places)) return { ok: false, code: 'bad_places' };
    share.places = places;
  }
  return { ok: true, share: { preset: presetOf(share, defaults), ...share, ...withNames(current?.people_names, share.exclude_people) } };
}

/**
 * 读库里存的那份（宽松）：认不出的字段回默认，不抛——一行坏数据不该让对方读到比默认更多的东西。
 * 世界键（defaults = WORLD_DEFAULT_SHARE）另守封顶：库里不管存了什么，超过封顶的一律回世界的默认。
 */
export function readShare(raw, { defaults = DEFAULT_SHARE } = {}) {
  const world = isWorldDefaults(defaults);
  if (!raw || typeof raw !== 'object') return { ...defaults, exclude_dims: [], exclude_people: [], ...(world ? { carry: readCarry(null), places: defaults.places } : {}) };
  const context = SHARE_CONTEXTS.includes(raw.context) ? raw.context : defaults.context;
  const sensitive = (world ? WORLD_CAPS.sensitive : SHARE_SENSITIVE).includes(raw.sensitive) ? raw.sensitive : defaults.sensitive;
  const detail = (world ? WORLD_CAPS.detail : SHARE_DETAIL).includes(raw.detail) ? raw.detail : defaults.detail;
  const exclude_dims = Array.isArray(raw.exclude_dims) ? uniq(raw.exclude_dims.filter((d) => LIFE_DIMENSIONS.includes(d))) : [];
  const exclude_people = Array.isArray(raw.exclude_people) ? uniq(raw.exclude_people.filter((p) => typeof p === 'string')).slice(0, 50) : [];
  const share = { context, sensitive, exclude_dims, exclude_people, detail };
  if (world) {
    share.people = WORLD_CAPS.people.includes(raw.people) ? raw.people : defaults.people;
    share.carry = readCarry(raw.carry);
    share.places = WORLD_PLACES.includes(raw.places) ? raw.places : defaults.places;
  }
  return { preset: presetOf(share, defaults), ...share, ...withNames(raw.people_names, exclude_people) };
}

/**
 * 「关系词」（世界范围的 people: 'relation' / 'hide'）：把正文里人物卡的名字与别名换掉，条数不变。
 * 有关系的写关系（「你哥哥」/「your brother」），没有的写「某人」/「someone」；'hide' 一律写「某人」。
 * 长名字先换（「李明明」不被「李明」切一半）。中日文里不分词，名字就是子串；英文按词边界。
 * @param {string} text
 * @param {Array<{name?:string, aliases?:string[], relation?:string}>} people 你的人物卡
 * @param {'relation'|'hide'} mode
 */
export function relationWords(text, people = [], mode = 'relation') {
  let s = String(text || '');
  if (!s) return s;
  const cjkText = /[\u3040-\u30ff\u3400-\u9fff]/.test(s);
  const pairs = [];
  for (const p of people) {
    if (!p) continue;
    const rel = mode === 'relation' ? String(p.relation || '').trim() : '';
    const relCjk = /[\u3040-\u30ff\u3400-\u9fff]/.test(rel);
    const word = rel
      ? (relCjk ? `你${rel}` : `your ${rel}`)
      : (cjkText ? '某人' : 'someone');
    for (const n of [p.name, ...(Array.isArray(p.aliases) ? p.aliases : [])]) {
      const t = String(n || '').trim();
      if (t.length >= 2) pairs.push([t, word]);
    }
  }
  pairs.sort((a, b) => b[0].length - a[0].length);
  for (const [name, word] of pairs) {
    const esc = name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const re = /^[A-Za-z]/.test(name) ? new RegExp(`\\b${esc}\\b`, 'g') : new RegExp(esc, 'g');
    s = s.replace(re, word);
  }
  return s;
}

// ── 判定：敏感类（关键词，三语）──────────────────────────────────────────────
//
// 这是「没打过标」时的现判，也是打标模型不可用时的兜底。宁可多判（多藏一条）不少判：
// 默认档就是「敏感的不给」，误判的代价是对方少知道一件事，漏判的代价是你的病历出去了。
// 「他人隐私」靠关键词判不出来，只认打标的结果。
// 伤病与康复（受伤 / 扭伤 / 理疗 / flare-up / 膝盖疼…，10-11 补）：画像从不打标，此前「knee flare-up」一路出去了。
// 只收认得出是伤病的说法——跑步、健身、步数照给；日文「怪我」要带助词（中文「别怪我」不是受伤），「けが」不收（「だけが」）。
// 伤处本身（knee / hamstring / 膝盖 / 跟腱 / 膝の調子…，同日第二轮）：画像整合会把伤改写成「the knee staying quiet」
// 「keep the knee response in view」，伤病词一个不剩。knee-jerk / knee-deep / Achilles heel / lower backlog 不算；日文「膝」单字不收（「膝の上」）。
// 清真 / 洁食（halal / kosher）算信仰（10-11 补：生活偏好的底线「no pork, I keep halal」曾照给）；
// 「这不太 kosher」这类口语会被多藏一条，按上面的规矩认了。
const SENSITIVE_PATTERNS = [
  ['health', /(生病|患病|病情|病史|疾病|看病|病假|确诊|诊断|医院|门诊|住院|手术|吃药|服药|服用|药物|降压药|降糖药|安眠药|抗抑郁|止痛药|处方|过敏|血压|血糖|胆固醇|抑郁|焦虑症|心理咨询|心理医生|怀孕|孕期|流产|月经|生理期|癌|肿瘤|糖尿病|哮喘|失眠症|复查|体检报告|化验|残疾|受伤|伤病|扭伤|拉伤|骨折|理疗|康复|复健|膝盖|膝伤|半月板|跟腱|腘绳肌|足底筋膜|坐骨神经|腰椎|颈椎|旧伤|(?:膝盖|腰|背|颈椎|肩膀?|脚踝|手腕|关节)(?:疼|痛)|diagnos|disease|illness|sick leave|hospital|surgery|medication|\bmeds\b|prescri|allerg|blood pressure|blood sugar|cholesterol|depress|anxiety disorder|therapist|therapy session|psychiatr|pregnan|miscarriage|cancer|tumou?r|diabet|asthma|insomnia|disabilit|medical|injur|sprain|\bphysio\b|physiotherap|physical therap|\brehab|\bflar(?:e|ed|ing)[- ]?ups?\b|\b(?:knee|back|neck|shoulder|joint|hip|ankle|wrist|chest)\s+pain(?:s|ful)?\b|ligament|tendinitis|tendonitis|concussion|\bknees?\b(?![- ]?(?:deep|jerk))|kneecap|hamstring|\bachilles\b(?!['’]?s? heel)|shin splints|plantar fasciitis|rotator cuff|meniscus|sciatica|lower back\b|pulled (?:a|my) (?:muscle|calf|groin)|病院|病気|診断|通院|入院|手術|薬を飲|処方|アレルギー|血圧|血糖|うつ病|不安障害|カウンセリング|妊娠|生理|糖尿病|喘息|不眠|怪我(?:を|し|が|の|で|は)|ケガ|捻挫|リハビリ|理学療法|膝(?:の痛み|が痛)|膝を痛め|膝の(?:怪我|ケガ|故障|調子)|アキレス腱|肉離れ|坐骨神経|ぎっくり腰)/i],
  ['finance', /(工资|薪水|薪资|月薪|年薪|涨薪|收入|存款|积蓄|贷款|房贷|车贷|负债|欠款|借钱|信用卡|还款|理财|股票|基金|资产|个税|纳税|账户余额|银行账户|salary|paycheck|income|savings|\bdebt|\bloan|mortgage|credit card|net worth|bank account|\btax(?:es)?\b|investment|stock portfolio|\b401k\b|pension|給料|給与|年収|収入|貯金|借金|ローン|クレジットカード|資産|税金|投資)/i],
  ['legal', /(诉讼|起诉|被告|原告|律师|官司|判决|仲裁|离婚|抚养权|犯罪|被捕|违法|lawsuit|\bsued\b|\bsuing\b|attorney|lawyer|divorce|custody|court (?:case|date|hearing|order)|\bin court\b|arrest|criminal|conviction|probation|immigration status|訴訟|弁護士|裁判|離婚|親権|逮捕|犯罪)/i],
  ['precise_location', /(住址|家庭地址|门牌|\d+号楼|\d+单元|\d+室|home address|\bI live at\b|\b\d{1,5}\s+[A-Za-z]+(?:\s[A-Za-z]+)?\s(?:street|st\.|avenue|ave\.|road|rd\.|boulevard|blvd|lane)\b|\bapt\.?\s?\d|住所|〒\s?\d{3}-?\d{4}|\d+丁目|\d+番地)/i],
  ['beliefs', /(宗教|信仰|基督徒|天主教|佛教徒|穆斯林|伊斯兰|做礼拜|清真|洁食|政治立场|政党|投票给|religio|christianity|catholic|muslim|islam|buddhis|hindu|jewish|halal|kosher|\bchurch\b|mosque|synagogue|political (?:view|party|leaning)|voted for|democrat|republican|キリスト教|仏教|イスラム|ハラー?ル|コーシャ|支持政党)/i],
];

/** 一段字落在哪些敏感类里（关键词现判）。 */
export function sensitiveOfText(text) {
  const s = String(text || '');
  if (!s) return [];
  return SENSITIVE_PATTERNS.filter(([, re]) => re.test(s)).map(([c]) => c);
}

// ── 你自己的东西，再多认两档（12-24）──────────────────────────────────────────
//
// 不并进上面那张表：世界也拿那张表判公开事实（「签证要体检」）和卡上的字，并进去会把那些事实一起丢掉。
// 这两档只给读你的记忆、画像、目标、待办的那几处用（mcp/memory-reads.mjs）。
//
// 去看过、查过身体：打没打过标都算健康。此前「体检报告」「复查」认得出，「体检结果」「去体检」「checkup」认不出。
// 「安全体检」「security checkup」说的是账号，不算；光写「健康检查」多半说的是服务，放到下一档。
const CHECKUP_RE = /((?<!安全|账号|系统|代码|网站|仓库|项目|性能|数据库)体检|(?:去|约|预约)(?:了|好)?(?:做)?(?:个|一次)?健康检查|看医生|看大夫|看牙|约(?:了|个)?牙医|就诊|就医|看诊|问诊|急诊|复诊|挂号(?!信)|验血|抽血|检验单|核磁|B超|彩超|胃镜|肠镜|心电图|病历|(?<!security )\bcheck-?ups?\b|\b(?:annual|yearly|medical|health|dental) check ups?\b|\b(?:annual|yearly) physical\b(?! (?:inventory|count|audit))|\bphysical exam|\bblood (?:test|work|draw)|\blab results?\b|\b(?:doctor|dentist|gp)(?:['’]?s)? (?:appointment|visit)|\b(?:see|sees|seeing|saw|visit(?:ed|ing)?) (?:a|the|my) (?:doctor|dentist|gp)\b|\bMRI\b|colonoscop|ultrasound|mammogram|受診|診察|再診|健診|検診|人間ドック|血液検査|歯医者(?:に|へ|の予約))/i;

// 说到身体、但光看字面说不准的（头疼、睡不好、走路不稳、a doctor）：**只在还没打标时**当「拿不准」，打了标就听模型的。
// 打标一刻钟一轮，一轮一个账号至多 100 条：刚记下的要等一会儿，头一次接上外部 AI 的账号，旧记忆要等上几轮。
const BODY_RE = /(医生|大夫|牙医|护士|医嘱|诊所|健康检查|药|疫苗|打针|输液|针灸|疼|痛(?!点|快)|不舒服|发烧|发热|低烧|咳嗽|感冒|流感|头晕|晕倒|呕吐|恶心|腹泻|拉肚子|便秘|便血|胸闷|心慌|心悸|气短|麻木|抽筋|浮肿|水肿|出血|贫血|皮疹|湿疹|发炎|炎症|感染|症状|睡不着|睡不好|没睡好|失眠|焦虑|情绪低落|体重|体温|心率|血脂|尿酸|结节|息肉|囊肿|甲状腺|脂肪肝|结石|肾|肝炎|肺炎|胃炎|心脏|中风|脑梗|心梗|椎间盘|前列腺|乳腺|子宫|卵巢|走路不稳|站不稳|腿脚|听不清|听力|耳背|视力|老花|健忘|痴呆|失智|阿尔茨海默|帕金森|卧床|轮椅|拐杖|助听器|备孕|试管|产检|预产期|避孕|痛经|更年期|\b(?:doctors?|physicians?|nurses?|dentists?|dental|clinics?|surgeons?|counsell?(?:ors?|ing)|pharmac(?:y|ist)|sick|ill|unwell|nauseous|dizzy|numb|sore|swollen|fever|cough(?:ing)?|flu|covid|nausea|vomiting|headaches?|migraines?|toothache|stomach ?ache|backache|aches?|aching|rash|eczema|infections?|inflammation|symptoms?|swelling|bleeding|hurts?|hurting|pills?|doses?|vaccin\w*|injections?|painkillers?|kidneys?|liver|lungs?|thyroid|nodules?|polyps?|cysts?|gallstones?|dementia|alzheimer['’]?s|parkinson['’]?s|wheelchair|bedridden|eyesight|sleepless|anxious|anxiety|burnout|menopause|ivf|x-?rays?|biops(?:y|ies))\b|\bpain(?:ful|s)?\b(?! points?\b)|\bheart (?:rate|attack|condition|disease|failure)|\ba stroke\b(?! of)|\bhearing (?:loss|aids?)\b|\b(?:hard of|trouble) hearing\b|\bbarely hear|\bpanic attack|\bburn(?:ed|t) out\b|\b(?:can['’]?t|cannot|couldn['’]?t|not|trouble|barely|unable to|able to) (?:fall a)?sleep(?:ing)?\b|\bsleep(?:s|ing)? (?:badly|poorly)\b|\b(?:lost|gained|losing|gaining) (?:\w+ ){0,2}(?:kg|kilos?|lbs?|pounds?|weight)\b|\bCT scan|医者|検査結果|看護師|クリニック|診療所|薬|注射|ワクチン|点滴|痛(?:い|み|む|く|め)|頭痛|腹痛|発熱|熱が(?:ある|出|下が)|風邪|インフル|咳|めまい|吐き気|だるい|しびれ|むくみ|出血|貧血|炎症|症状|体調|具合が悪|眠れな|寝つけな|体重|心臓|肝臓|腎臓|甲状腺|ポリープ|耳が遠|足腰|認知症|物忘れ|車椅子|補聴器|寝たきり|妊活|不妊|つわり)/i;

/**
 * **你自己的**一条东西（记忆、画像、目标、待办）落在哪些敏感类里。
 * @param {string} text
 * @param {{ untagged?: boolean }} [o] untagged＝它会被打标、只是还没轮到：说到身体的先按「拿不准」（'maybe'）
 */
export function sensitiveOfOwn(text, { untagged = false } = {}) {
  const s = String(text || '');
  const out = sensitiveOfText(s);
  if (!out.includes('health') && CHECKUP_RE.test(s)) out.unshift('health');
  if (untagged && !out.length && BODY_RE.test(s)) out.push('maybe');
  return out;
}

/**
 * 八维里**整维就是一个敏感类**的：健康维写的是你的身体，财务维写的是你的钱。
 * 画像的维度小结是模型写的、从不打标，关键词又认不全（「stopped after a knee flare-up」「四个月的生活费」）——
 * 所以画像按维度判，不等字认出来。只给画像用：情节有模型打标，「去跑了 5 公里」这种健康维的情节照给。
 */
export const SENSITIVE_DIMS = Object.freeze({ health: 'health', finance: 'finance' });

/** 这几个维度带着哪些敏感类（SENSITIVE_DIMS）。 */
export function sensitiveOfDims(dims) {
  return uniq((Array.isArray(dims) ? dims : []).map((d) => SENSITIVE_DIMS[d]).filter(Boolean));
}

/**
 * 生活偏好（G18，memory/life-preferences 的受控词表）里**值本身就是一个敏感类**的：
 * 过敏、轮椅、走不了太多是你的身体，清真 / 洁食是你的信仰。别的值（预算带、节奏、素食、带娃…）不算——
 * 预算带是花钱的偏好，不是你有多少钱。只认这几个值，不现判：受控值是枚举，关键词认不出 `limited_walking`。
 */
export const SENSITIVE_PREFERENCE_VALUES = Object.freeze({
  diet: Object.freeze({ allergy: 'health', halal: 'beliefs', kosher: 'beliefs' }),
  mobility: Object.freeze({ wheelchair: 'health', limited_walking: 'health' }),
});

/** 一项生活偏好的受控值带着哪些敏感类（SENSITIVE_PREFERENCE_VALUES）。 */
export function sensitiveOfPreference(key, value) {
  const c = Object.hasOwn(SENSITIVE_PREFERENCE_VALUES, key) ? SENSITIVE_PREFERENCE_VALUES[key][value] : null;
  return typeof c === 'string' ? [c] : [];
}

// ── 判定：生活 / 工作 ─────────────────────────────────────────────────────────
const WORK_RE = /(工作|上班|同事|老板|领导|项目|客户|会议|公司|加班|绩效|面试|简历|入职|离职|跳槽|周报|\bwork\b(?!\s+out)|\bjob\b|colleague|coworker|co-worker|\bboss\b|manager|project|client|customer|meeting|office|deadline|sprint|interview|resume|career|仕事|同僚|上司|会議|会社|案件|取引先|残業|面接|職場)/i;
/** 八维里算「工作」的（「只给工作」时画像只留这几维；成长两边都算）。 */
export const WORK_DIMS = Object.freeze(['career', 'growth']);

/**
 * 一条东西是生活还是工作：打过标用标；没打过标先看维度（有「事业」就是工作），再看字（三语关键词）；
 * 有维度但不含事业＝生活；什么都没有＝认不出（null）。
 */
export function contextOf({ tagged, text, dims } = {}) {
  if (tagged === 'work' || tagged === 'life') return tagged;
  if (tagged === 'personal') return 'life'; // 目标与记录的旧词：personal＝生活
  const d = Array.isArray(dims) ? dims : [];
  if (d.includes('career')) return 'work';
  if (WORK_RE.test(String(text || ''))) return 'work';
  if (d.length) return 'life';
  return null;
}

/** 这段字（或这个角色名）是不是工作上的。 */
export function looksLikeWork(text) { return WORK_RE.test(String(text || '')); }

// ── 一条东西按这份范围怎么出去 ────────────────────────────────────────────────

/**
 * 「敏感类：给」也只给你确认过的那几类。
 * 健康与财务：上架材料与隐私政策草稿都写着「只给你确认过的条目」——此前 full 档对它们不看确认与否，自动收下的、导入未确认的照样原文给出去。
 */
export const FULL_NEEDS_CONFIRMED = Object.freeze(['health', 'finance']);

/** 一条情节算不算「你确认过的」：你亲手写的，或你点过收下的。缺 authority 的存量行不猜，按没确认算。 */
export function isConfirmedAuthority(authority) {
  return authority === 'user_authored' || authority === 'user_confirmed';
}

/**
 * @param {object} share  readShare / normalizeShare 出来的一份
 * @param {object} item
 * @param {string|null} item.context        contextOf 的结果
 * @param {string[]} item.sensitive         敏感类（含 'maybe'）
 * @param {string[]} [item.dims]            这条的维度
 * @param {boolean} [item.excludedPerson]   提到了被排除的人
 * @param {boolean} [item.confirmed]        你确认过（情节按 authority 判；不带的——画像、目标、偏好——按确认过算）
 * @returns {'show'|'summary'|'hide'}
 */
export function verdictOf(share, { context, sensitive, dims = [], excludedPerson = false, confirmed = true }) {
  const s = share || DEFAULT_SHARE;
  if (excludedPerson) return 'hide';
  if (dims.some((d) => s.exclude_dims.includes(d))) return 'hide';
  if (s.context === 'work' && context !== 'work') return 'hide';
  if (s.context === 'life' && context === 'work') return 'hide';
  if (sensitive.length) {
    if (s.sensitive === 'full') {
      // 没确认过的健康 / 财务：降成「只说有这么一条」，不给原文
      return !confirmed && sensitive.some((c) => FULL_NEEDS_CONFIRMED.includes(c)) ? 'summary' : 'show';
    }
    if (s.sensitive === 'summary') return 'summary';
    return 'hide';
  }
  return 'show';
}

const ABOUT = {
  health: 'health', finance: 'money', legal: 'a legal matter', others_privacy: 'another person',
  precise_location: 'a place', beliefs: 'beliefs',
};

/**
 * 「只给一句概括」的那一句。给对方模型念的，写英文（与 cite 同一个做法，它会按你的语言转述）；
 * 不带任何原文——带了就不是概括了。
 */
export function withheldLine(kind, categories = []) {
  const about = categories.map((c) => ABOUT[c]).filter(Boolean);
  const head = about.length ? `A ${kind} about ${uniq(about).join(' and ')}` : `A private ${kind}`;
  return `${head}; the details are not shared with this assistant.`;
}

/** 「只给概括」：第一句（80 字以内）。 */
export function firstSentence(text, max = 80) {
  const s = String(text || '').trim();
  // 中日文句号后面不跟空格；英文句点要跟空格或到头（免得切在 3.5 / e.g. 中间）；换行也算一句
  const cut = s.search(/[。！？]|[.!?](?=\s|$)|\n/);
  const head = cut >= 0 ? s.slice(0, cut + 1).trim() : s;
  return head.length > max ? `${head.slice(0, max)}…` : head;
}

/**
 * 被排除的人：范围里点名的 + 人物卡上标了「不让 AI 碰」的。名字（含别名，两个字以上）用来认原文里的提及；
 * 卡已经没了的，用名单旁边留着的名字认。
 * @param {object} share
 * @param {Array<{id:string,entity_type?:string,name?:string,aliases?:string[],ai_excluded?:boolean}>} cards 你的图鉴卡：
 *   点了名的不管现在是哪一类卡都认（改了类型、并进别的卡的也在名单里）；「不让 AI 碰」只看人物卡
 */
export function excludedPeopleOf(share, cards = []) {
  const ids = new Set(share?.exclude_people || []);
  const names = [];
  const add = (p) => names.push(...namesOf(p).filter((n) => n.length >= 2));
  for (const p of cards) {
    if (!p) continue;
    if (p.ai_excluded === true && isPerson(p)) ids.add(p.id);
    if (ids.has(p.id)) add(p);
  }
  for (const p of share?.people_names || []) if (p && ids.has(p.id)) add(p);
  return { ids, names: uniq(names) };
}

/** 这段字（或这一组 id）提到被排除的人没有。 */
export function mentionsExcluded(excluded, { ids = [], text = '' } = {}) {
  if (!excluded) return false;
  if (ids.some((id) => excluded.ids.has(id))) return true;
  const s = String(text || '');
  return excluded.names.some((n) => s.includes(n));
}
