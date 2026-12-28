// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (c) 2026 GEDO PTE. LTD.
/**
 * 给 Gedo 世界的五个只读口的塑形。纯函数：不读库、不读墙钟。
 * 真引擎（./added.mjs）与假实现（../contract/fake.mjs）各自取原始行，都交给这里出形状——出口的规矩只写一份。
 *
 * 出口规矩（每个口都守，test/world-reads-cases.mjs 钉着，真假实现各跑一遍）：
 *   · 输出是白名单：行上别的字段（user_id、invite_token、contributed_by、证据编号、正文……）一律不带；
 *   · 人只给关系词：人物卡不出名字；句子里的名字换成关系词（share.people 为 hide 时一律「某人」）；
 *   · 地点只到城：只给词表里查得到的城与国家，查不到的不原样给；
 *   · 「不让 AI 碰」的卡不出；范围里点名排除的人、勾掉的维度同样不出，引用它们的编号也拿掉；
 *   · 八维只出分、档、状态、证据条数；健康与财务两维要调用方明确带上授权（sensitiveDims）才给；
 *   · 找原因的证据（G10）只出原因编号、几周前、来源三样；健康与财务两维只出一句概括（不带数），同样要 sensitiveDims；
 *   · 被挡下的不留痕（不回「还有 n 条」）。八维例外：八个键是固定的，没给的那一维写 not_shared。
 *
 * 世界范围里的 carry（「它带着」抽屉）不在这里判：照现有 reads.* 的惯例，带不带哪一项由组装的一方（life / cloud worlds）决定。
 */
import * as Share from '../src/lib/share-scope.mjs';
import { redact } from '../src/persona/redactor.mjs';
import { lookupPlace, detectPlacesInText } from '../src/lib/geo/cities.mjs';
import { LIFE_DIMENSIONS } from '../src/lib/constants.mjs';
import { LIFE_EVENT_UNSURE } from '../src/memory/types.mjs';
import { isLevelConfirmed, confirmDimensionLevel, carryLevelConfirmations } from '../src/memory/engines/dimension-confirm.mjs';
import { findLifeConflicts } from '../src/memory/engines/life-conflicts.mjs';
import { RELATIONSHIP_CLASS, worldClassesOf, relationshipCardIds, isRelationshipRelation } from './world-classes.mjs';
import {
  REASON_WINDOW_WEEKS, GEDO_SIDE_DIMS, reasonById, inReasonWindow, isReasonJudged, evidencePointsOf, pickGedoSideReasons, summaryTextOf,
} from '../src/memory/engines/reason-evidence.mjs';

export const EVENTS_SCHEMA = 'gedo/v1#events';
export const ENTITIES_SCHEMA = 'gedo/v1#entities';
export const DIMENSIONS_SCHEMA = 'gedo/v1#dimensions';
export const IDENTITY_MODEL_SCHEMA = 'gedo/v1#identity_model';
export const BASICS_SCHEMA = 'gedo/v1#basics';
export const DECISIONS_SCHEMA = 'gedo/v1#decisions';
export const REASONS_SCHEMA = 'gedo/v1#reasons';
export const CONFLICTS_SCHEMA = 'gedo/v1#conflicts';
/** 主语是别人时你在不在场（G9；types.mjs SUBJECT_ROLES）。没有这一项的存量行当 unsure（拿不准）。 */
export const SUBJECT_ROLES = Object.freeze(['present', 'hearsay', 'unsure']);
/** 地点卡的两种与五档（G16；store.slice.mjs PLACE_KINDS / PLACE_PRECISIONS，出口只认这几个值）。 */
const PLACE_KINDS = Object.freeze(['public', 'personal']);
const PLACE_PRECISIONS = Object.freeze(['block', 'district', 'city', 'region', 'country']);

export const EVENTS_DEFAULT_LIMIT = 50;
export const EVENTS_MAX_LIMIT = 200;

/** 来源四等（方案 §5.1：从 authority 七档对出来）。缺 authority 的存量行不猜，落最低一等。 */
export const SOURCE_GRADES = Object.freeze(['self_written', 'self_confirmed', 'bulk_accepted', 'auto_or_external']);
const GRADE_OF = Object.freeze({
  user_authored: 'self_written',
  user_confirmed: 'self_confirmed',
  auto_saved: 'bulk_accepted',
  ai_adopted: 'bulk_accepted',
  provisional: 'auto_or_external',
  external: 'auto_or_external',
  ai_stated: 'auto_or_external',
});
/**
 * 「你确认的」里一次收下好几条的那些（碎片上 confirmed_via 为 batch，G11）落「批量收下」那一等，不冒充逐条确认。
 * 11-25 之前收下的碎片没有这一项，照旧算逐条确认（说不清的不往下压）。
 */
export function sourceGradeOf(authority, confirmedVia = null) {
  if (authority === 'user_confirmed' && confirmedVia === 'batch') return 'bulk_accepted';
  return GRADE_OF[authority] || 'auto_or_external';
}

const invalid = (message) => Object.assign(new Error(message), { code: 'invalid' });
const arr = (v) => (Array.isArray(v) ? v : []);
/** 没给范围＝世界的默认档（概括、关系词、敏感类不给）——这几个口是给世界的，缺省不能落到外部 AI 那份更松的默认上。 */
export const defaultShare = () => Share.readShare(null, { defaults: Share.WORLD_DEFAULT_SHARE });
const shareOf = (share) => (share && typeof share === 'object' ? share : defaultShare());
const peopleMode = (share) => (share?.people === 'hide' ? 'hide' : 'relation');
const personCards = (entities) => arr(entities).filter((e) => e && (e.entity_type ?? e.type) === 'person');

/** 门牌到号的（路 / 弄 / 栋 / 室的号码、丁目番地、英文的门牌加街名）：公开地点的名字带着它就不给。 */
const DOOR_NUMBER = /\d+\s*(号|號|室|栋|棟|幢|单元|弄|號樓|号楼|番地|番|丁目)|\b\d+\s+[A-Za-z]+\s+(street|st|road|rd|avenue|ave|boulevard|blvd|lane|ln|drive|dr)\b/i;

/**
 * 公开地点的名字（11-26 定：世界按名字搜到街道）。脱敏器会把「大学紫金港校区」这类名字当成地址整段遮掉，
 * 所以这里不走它的地址规则：名字里的人名照样换关系词；带敏感类（医院、教堂……）、密钥、门牌到号的不给。
 */
function publicPlaceName(name, people, share) {
  const raw = String(name ?? '').trim().slice(0, 80);
  if (!raw || Share.sensitiveOfText(raw).length || DOOR_NUMBER.test(raw) || redact(raw).blocked) return null;
  return String(Share.relationWords(raw, people, peopleMode(share)) || '').trim() || null;
}

/**
 * 常用词：带「市 / 区 / 室 / 楼 / 镇 / 乡 / 县 / 省 / 号 / 路」、本身不是地名的一部分。共用脱敏器认住址只看最后一个字，
 * 会把「城市」「超市」「工作室」「楼下」当成住址遮掉（World 走查 11-29「挡上线」第 1 条）。
 * 只收和真地名连不起来的整词：「路上」「路口」「新区」「一路」会和真路名、真区名连着（南京路上、浦东新区、中山一路），不收——宁可多遮。
 */
const COMMON_PLACE_WORDS = [
  '菜市场', '城市', '超市', '都市', '夜市', '集市', '股市', '楼市', '门市', '上市', '市场', '市中心', '市区', '市民',
  '社区', '园区', '校区', '景区', '城区', '郊区', '山区', '地区', '灾区', '误区', '禁区', '片区', '专区',
  '工作室', '办公室', '会议室', '实验室', '教室', '卧室', '浴室', '画室', '琴室', '休息室', '地下室', '储藏室', '健身室',
  '茶室', '自习室', '活动室', '值班室', '接待室', '录音室', '排练室', '病室',
  '写字楼', '办公楼', '教学楼', '宿舍楼', '楼下', '楼上', '上楼', '下楼', '大楼', '高楼', '楼梯', '楼道', '楼层', '阁楼',
  '小镇', '城镇', '乡镇', '古镇', '家乡', '故乡', '老乡', '乡下', '乡村', '同乡', '异乡', '他乡', '城乡', '回乡', '县城',
  '省钱', '省心', '省事', '省力', '省得', '节省', '反省', '省下',
  '手机号', '号码', '账号', '口号', '称号', '信号', '型号', '编号', '符号', '外号', '号召', '号称', '挂号', '公众号',
  '马路', '公路', '道路', '走路', '问路', '认路', '让路', '探路', '半路', '夜路', '出路', '思路', '网路', '线路', '铁路', '迷路', '赶路', '带路', '套路',
].sort((a, b) => b.length - a.length);
const escapeRe = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
/** 「小区」单说是常用词（老小区、我们小区），前面是名字时（阳光小区）是住址的一截，照旧遮。 */
const COMMON_PLACE_RE = new RegExp(`${COMMON_PLACE_WORDS.map(escapeRe).join('|')}|(?:^|(?<=[老新大旧个的们住进在到回这那家里]))小区`, 'g');
/** 占位用私用区的字（共用脱敏器的规则都不认它们），一个字记一次出现。 */
const PUA = 0xe000;
const PUA_RE = /[-]/g;
/** 门牌的单位：数字后面跟这些就是门牌、楼号、单元（「号」单独另判，见 maskDoors）。 */
const DOOR_UNIT = '(?:号楼|號樓|号|號|室|栋|棟|幢|单元|弄|番地|番|丁目)';
const DOOR_NUM = '[0-9０-９]+';
const DOOR_CHAIN_RE = new RegExp(
  `([\\u4e00-\\u9fa5\\ue000-\\uf8ff]{0,10})(\\s*)(${DOOR_NUM})(\\s*)(${DOOR_UNIT})(?!线)((?:\\s*[-－—]?\\s*${DOOR_NUM}\\s*(?:${DOOR_UNIT}|层|楼))*)`,
  'g',
);
/** 名字从这些字后面开始：「住进阳光小区 3 栋」只遮「阳光小区 3 栋」，前面的「住进」留着。 */
const NAME_STOP = new Set([...'在住到进去于的了和从搬是回来他她我你们个家里也又就都还先再']);
/** 英文门牌：门牌号 + 一到三个大写开头的词 + 街道类词（区分大小写，免得「5 miles down the road」也算）；单词街名不分大小写（与 DOOR_NUMBER 同）；新加坡式单元号「#05-12」。 */
const EN_STREET_RES = [
  /\b\d{1,5}\s+(?:[A-Z][A-Za-z'’-]*\s+){1,3}(?:Street|St|Road|Rd|Avenue|Ave|Boulevard|Blvd|Lane|Ln|Drive|Dr|Way|Place|Pl|Court|Ct|Crescent|Cres)\b\.?/g,
  /\b\d+\s+[A-Za-z]+\s+(?:street|st|road|rd|avenue|ave|boulevard|blvd|lane|ln|drive|dr)\b/gi,
  /#\d{1,3}-\d{1,5}\b/g,
];

/** 门牌一截：数字加门牌单位，连同紧挨着的名字（小区名、路名）一起遮。日期里的「3 月 5 号」、没名字的两位数「26 号」不算。 */
function maskDoors(text) {
  return text.replace(DOOR_CHAIN_RE, (m, prefix, _sp1, num, _sp2, unit, more, offset, whole) => {
    let cut = 0;
    for (let i = 0; i < prefix.length; i += 1) if (NAME_STOP.has(prefix[i])) cut = i + 1;
    const keep = prefix.slice(0, cut);
    const name = prefix.slice(cut);
    if (/^[号號]$/.test(unit) && !more) {
      if (/月$/.test(prefix)) return m;                                              // 3 月 5 号：日期
      const afterAddress = /\[ADDRESS\]\s*$/.test(whole.slice(0, offset));
      if (!name && !afterAddress && String(num).length <= 2) return m;               // 26 号那天：没名字的两位数
    }
    return `${keep}[ADDRESS]`;
  });
}

/**
 * 给世界的句子用的脱敏（只在这条路上，共用的 redactor.mjs 与它别的调用方不动）：
 *   ① 先护住常用词（换成占位）；② 过共用规则——邮箱、电话、证件、银行卡、「XX区」「XX路」这类真地名照旧遮；
 *   ③ 补一道门牌：数字 + 号 / 室 / 栋 / 单元……连着前面的名字遮（共用规则漏的「3 栋 2 单元」在这里补上），英文门牌加街名同理；
 *   ④ 换回常用词，连着的两个 [ADDRESS] 并成一个。
 * 回 { text, blocked }；blocked＝命中密钥类（共用规则判），调用方整段不给。
 */
export function worldRedact(text) {
  const src = String(text ?? '').replace(PUA_RE, '');
  const kept = [];
  const guarded = src.replace(COMMON_PLACE_RE, (w) => (kept.length < 0x18ff ? String.fromCharCode(PUA + kept.push(w) - 1) : w));
  const r = redact(guarded);
  if (r.blocked) return { text: '', blocked: true };
  const masked = EN_STREET_RES.reduce((s, re) => s.replace(re, '[ADDRESS]'), maskDoors(String(r.text || '')));
  const out = masked
    .replace(PUA_RE, (c) => kept[c.charCodeAt(0) - PUA] ?? '')
    .replace(/\[ADDRESS\](?:\s*\[ADDRESS\])+/g, '[ADDRESS]');
  return { text: out, blocked: false };
}

/** 一段要出去的短句：名字换关系词，再过给世界的脱敏（worldRedact）；密钥类命中整段不给。 */
function safeText(text, people, share, max = 120) {
  const raw = String(text ?? '').trim();
  if (!raw) return null;
  const r = worldRedact(Share.relationWords(raw, people, peopleMode(share)));
  if (r.blocked) return null;
  const out = String(r.text || '').trim();
  return out ? out.slice(0, max) : null;
}

/** 这段字带敏感类、而这份范围不是「敏感类：给」。 */
const sensitiveHeld = (text, share) => share.sensitive !== 'full' && Share.sensitiveOfText(text).length > 0;

/**
 * 地点降到城。只认词表里查得到的（内核 platform 的城市表）：整名查不到就在这段字里找第一个认得的地名
 *（「杭州滨江区某小区」→ 杭州）；都没有就只留国家码，连国家也没有回 null。不认得的地名一个字都不原样给——
 * 「只到城」是硬线，词表没收的小城因此会落空（已知的缺口，补词表解决，不在出口放宽）。
 */
export function toCity({ name = null, city = null, country = null } = {}) {
  const cc = /^[A-Z]{2}$/.test(String(country || '')) ? country : null;
  for (const cand of [city, name]) {
    const hit = lookupPlace(String(cand || ''));
    if (hit) return { city: hit.city, country: hit.country ?? cc };
  }
  for (const cand of [city, name]) {
    const hit = detectPlacesInText(String(cand || ''))[0];
    if (hit) return { city: hit.city ?? null, country: hit.country ?? cc };
  }
  return cc ? { city: null, country: cc } : null;
}

// ── G2 图鉴 ──────────────────────────────────────────────────────────────────

/** 这份范围下出得去的卡：不是「不让 AI 碰」的、不是点名排除的人、不带勾掉的维度。 */
export function shareableCards(entities, share) {
  const s = shareOf(share);
  const excludedPeople = new Set(arr(s.exclude_people));
  const excludedDims = arr(s.exclude_dims);
  return arr(entities).filter((e) => e && e.id
    && e.ai_excluded !== true
    && !excludedPeople.has(e.id)
    && !arr(e.dimensions).some((d) => excludedDims.includes(d)));
}

const factOf = (e, key) => {
  const f = arr(e.facts).find((x) => x && x.k === key);
  return f ? String(f.v ?? '').trim() : '';
};

export function shapeEntities({ entities, share, types = null, periods = [] } = {}) {
  const s = shareOf(share);
  // 同住时期点名的人物卡 → 那几段（G16）：只收你确认过的同住时期，按起点排
  const livedWith = new Map();
  for (const p of arr(periods)) {
    if (!p || p.kind !== 'cohabit' || (p.status && p.status !== 'confirmed') || !timeOf(p.start)) continue;
    for (const id of arr(p.entity_ids).map(String)) {
      if (!livedWith.has(id)) livedWith.set(id, []);
      livedWith.get(id).push({ from: timeOf(p.start).value, to: timeOf(p.end)?.value ?? null });
    }
  }
  for (const list of livedWith.values()) list.sort((a, b) => a.from.localeCompare(b.from));
  const people = personCards(entities);
  const want = Array.isArray(types) && types.length ? new Set(types.map(String)) : null;
  const items = [];
  for (const e of shareableCards(entities, s)) {
    const type = e.entity_type ?? e.type ?? 'other';
    if (want && !want.has(type)) continue;
    const base = { id: String(e.id), type, dimensions: arr(e.dimensions).filter((d) => LIFE_DIMENSIONS.includes(d)) };
    if (type === 'person') {
      // 和你的关系怎么变过（改版方案 §10.8，11-26）：[{ relation, from, to }]，只有关系词和日子
      const history = arr(e.relations).filter((r) => r && typeof r.relation === 'string' && r.from);
      // 配偶、伴侣、前任、孩子的卡属「关系和婚育」（G15）：「敏感类不给」时不出，否则标上这一类。关系变过的，哪一段是这一类都算
      const relClass = isRelationshipRelation(e.relation) || history.some((r) => isRelationshipRelation(r.relation));
      if (relClass && s.sensitive === 'none') continue;
      // 人只给关系词：名字、别名、事实、备注都不出
      const others = people.filter((p) => p.id !== e.id);
      const rel = s.people === 'hide' || sensitiveHeld(e.relation, s) ? null : safeText(e.relation, others, s, 40);
      const relationHistory = s.people === 'hide' ? [] : history
        .map((r) => ({ relation: sensitiveHeld(r.relation, s) ? null : safeText(r.relation, others, s, 30), from: String(r.from), to: r.to ? String(r.to) : null }))
        .filter((r) => r.relation);
      // G16：起止（断了联系 / 去世的那天起不出现在今天的家和推演里）与住在一起的几段——只有日子，没有名字。
      // 住在一起取自「一生」里点名了这张卡的同住时期（只认你确认过的），不另记在卡上（11-26 定）
      const span = e.span && typeof e.span === 'object' && (e.span.from || e.span.to)
        ? { from: e.span.from ?? null, to: e.span.to ?? null, ...(e.span.to && e.span.end ? { end: e.span.end } : {}) } : null;
      const lived = livedWith.get(String(e.id)) ?? [];
      items.push({
        ...base, relation: rel, ...(relClass ? { sensitive_classes: [RELATIONSHIP_CLASS] } : {}),
        ...(span ? { span } : {}), ...(lived.length ? { lived_together: lived } : {}),
        ...(relationHistory.length ? { relation_history: relationHistory } : {}),
      });
    } else if (type === 'place') {
      // 地点到城：卡名可能是「家」「公司楼下那家店」，不出；只认 city 这一条事实，没有再看卡名查不查得到
      const place = toCity({ city: factOf(e, 'city') || null, name: lookupPlace(String(e.name || '')) ? e.name : null });
      // G16：公开地点还是个人地点、你写到了哪一档。11-26 定：公开地点给名字（世界按名字搜到街道，总纲 §6.2），
      // 名字里的人名照样换成关系词；名字本身带敏感类（医院、教堂、门牌……）的不给。个人地点与没标的照旧不出卡名
      const publicName = e.place_kind === 'public' ? publicPlaceName(e.name, people, s) : null;
      items.push({
        ...base, city: place?.city ?? null, country: place?.country ?? null, ...(publicName ? { name: publicName } : {}),
        ...(PLACE_KINDS.includes(e.place_kind) ? { place_kind: e.place_kind } : {}),
        ...(PLACE_PRECISIONS.includes(e.place_precision) ? { precision: e.place_precision } : {}),
      });
    } else {
      if (sensitiveHeld(e.name, s)) continue;
      const name = safeText(e.name, people, s, 60);
      if (!name) continue;
      items.push({ ...base, name });
    }
  }
  return { schema: ENTITIES_SCHEMA, count: items.length, items };
}

// ── G1 事件 ──────────────────────────────────────────────────────────────────

const cursorOf = (ep) => Buffer.from(JSON.stringify([String(ep.created_at || ''), String(ep.id)]), 'utf8').toString('base64url');
function readCursor(cursor) {
  if (cursor === null || cursor === undefined || cursor === '') return null;
  try {
    const v = JSON.parse(Buffer.from(String(cursor), 'base64url').toString('utf8'));
    if (Array.isArray(v) && v.length === 2 && typeof v[0] === 'string' && typeof v[1] === 'string') return v;
  } catch { /* 落到下面 */ }
  throw invalid('reads.events: bad cursor');
}
// 新的在前；同一时刻按 id 倒序，翻页才稳
const newestFirst = (a, b) => String(b.created_at || '').localeCompare(String(a.created_at || '')) || String(b.id).localeCompare(String(a.id));

function shapeLifeEvent(le, { people, share, cardIds, withheld }) {
  if (!le || typeof le !== 'object' || !le.kind) return null;
  // 细种类（11-25，G9）：是「种类」的一部分，带敏感类的那几条也给（进世界的本来就只有时间和种类）
  const out = { kind: le.kind, ...(typeof le.subkind === 'string' && le.subkind ? { subkind: le.subkind } : {}), level: le.level ?? 'minor', status: le.status ?? 'happened' };
  // 拿不准（G9，11-26）：模型把握不住的是哪一样（is_event 算不算一件事 / kind 种类），世界据此标「拿不准」；你标过的不算
  if (LIFE_EVENT_UNSURE.includes(le.unsure) && le.provenance !== 'user') out.unsure = le.unsure;
  if (withheld) return out;
  const from = safeText(le.transition?.from, people, share, 60);
  const to = safeText(le.transition?.to, people, share, 60);
  if (from || to) out.transition = { from, to };
  if (le.place) {
    const place = toCity(le.place);
    if (place) {
      out.place = { city: place.city, country: place.country };
      if (le.place.entity_id && cardIds.has(String(le.place.entity_id))) out.place.entity_id = String(le.place.entity_id);
    }
  }
  return out;
}

/**
 * 这条记忆自己标着的地点（12-22「认地点」第 3 步）：只到城和国家，带上谁标的——you 你改过或收下的更正，gedo 整理时标的（世界标「推测」）。
 * 人生大事自己带着地点的不用这一格（shapeLifeEvent 给了）；认不出是哪座城的、收起来的（withheld）不给。
 */
function ownPlace(ep, withheld) {
  if (withheld || !ep.place || typeof ep.place !== 'object' || ep.life_event?.place) return null;
  const at = toCity(ep.place);
  return at?.city ? { city: at.city, country: at.country, by: ep.place.by === 'you' ? 'you' : 'gedo' } : null;
}

/**
 * 主语（G9，世界总纲 §2.4.1）：这件事的主角不是你时，给你在不在场（role）与那个人的关系词——名字不出。
 * 卡对得上、出得去才带关系词和卡号；人一律隐去的范围、带敏感类扣下的条目只给 role。是你自己的事回 null（不落键）。
 */
function shapeSubject(subject, { people, share, cardIds, withheld }) {
  if (!subject || typeof subject !== 'object' || !String(subject.name ?? '').trim()) return null;
  const role = SUBJECT_ROLES.includes(subject.role) ? subject.role : 'unsure';
  if (withheld || share.people === 'hide') return { role };
  const id = subject.entity_id ? String(subject.entity_id) : null;
  const card = id && cardIds.has(id) ? people.find((p) => String(p.id) === id) : null;
  const relation = card?.relation ? safeText(card.relation, people, share, 20) : null;
  return { role, ...(relation ? { relation } : {}), ...(card ? { entity_id: id } : {}) };
}

/**
 * @param {object} a
 * @param {object[]} a.episodes     原始情节（已不含「不让 AI 碰」与被取代的）
 * @param {Set<string>} a.visibleIds 过了范围那道闸的 id（真引擎＝reads.visibleIds，那道闸不在这里重写）
 * @param {object[]} a.entities     这个人的全部图鉴卡
 */
/**
 * 没写年份的「大二那年」算出的那一段（§9「P3 续二」②）：碎片自己没有年份、记忆算得出，而且**锚点世界本来就看得到**才给——
 * 出生年要在基础事实里（reads.basics 本来就给世界；旧问卷的生日不算），你说入学年的那一句要在这一次的范围里。依据那一行不给。
 * inferred＝relativeTimesFor(userId, { withAnchor: true }) 的结果；birthInBasics＝基础事实里有没有出生年。
 */
function inferredTimeOf(ep, { inferred, visibleIds, birthInBasics }) {
  const x = inferred?.[ep.id];
  if (!x || typeof x.value !== 'string' || !x.value) return null;
  const a = x.anchor || {};
  const ok = a.kind === 'said' ? Boolean(a.id) && visibleIds.has(a.id) : a.kind === 'birth' && a.from === 'basics' && birthInBasics === true;
  if (!ok) return null;
  const end = x.end && typeof x.end.value === 'string' ? { value: x.end.value, precision: x.end.precision ?? null } : null;
  return { value: x.value, ...(end ? { end } : {}), precision: x.precision ?? null, approximate: true, inferred: true };
}

export function shapeEvents({ episodes, visibleIds, entities, share, lifeOnly = false, limit, cursor = null, since = null, inferred = null, birthInBasics = false } = {}) {
  const s = shareOf(share);
  const n = Math.max(1, Math.min(EVENTS_MAX_LIMIT, Math.floor(Number(limit)) || EVENTS_DEFAULT_LIMIT));
  const after = readCursor(cursor);
  const sinceMs = since ? Date.parse(since) : NaN;
  if (since && !Number.isFinite(sinceMs)) throw invalid('reads.events: bad since');
  const people = personCards(entities);
  const cardIds = new Set(shareableCards(entities, s).map((e) => String(e.id)));
  const relCards = relationshipCardIds(entities);
  // 世界这边带哪几类（G15：记忆原有的 + 「关系和婚育」）；先算好，「敏感类不给」时这一类整条不出（和别的敏感类一样）
  const classesOf = new Map();
  const classes = (ep) => {
    if (!classesOf.has(ep.id)) {
      classesOf.set(ep.id, worldClassesOf({ text: String(ep.content_raw || ''), tags: arr(ep.sensitive), lifeEvent: ep.life_event, entityIds: arr(ep.entity_ids), relCards }));
    }
    return classesOf.get(ep.id);
  };

  const pool = arr(episodes)
    .filter((ep) => ep && ep.id && visibleIds.has(ep.id))
    .filter((ep) => !lifeOnly || (ep.life_event && ep.life_event.kind))
    .filter((ep) => !Number.isFinite(sinceMs) || (Date.parse(ep.created_at || '') || 0) >= sinceMs)
    .filter((ep) => s.sensitive !== 'none' || !classes(ep).includes(RELATIONSHIP_CLASS))
    .sort(newestFirst);
  const start = after ? pool.findIndex((ep) => newestFirst({ created_at: after[0], id: after[1] }, ep) < 0) : 0;
  const page = start < 0 ? [] : pool.slice(start, start + n);
  const more = start >= 0 && start + n < pool.length;

  const items = page.map((ep) => {
    const text = String(ep.content_raw || '');
    const sensitive = classes(ep);
    // 过了闸又带敏感类的：只说有这么一条。只有「敏感类：给」且你确认过的才出概括句（比闸更严，不会更松）
    const withheld = sensitive.length > 0 && !(s.sensitive === 'full' && Share.isConfirmedAuthority(ep.authority));
    const et = ep.event_time && typeof ep.event_time === 'object' ? ep.event_time : null;
    const subject = shapeSubject(ep.subject, { people, share: s, cardIds, withheld });
    const own = ownPlace(ep, withheld);
    return {
      id: String(ep.id),
      type: ep.type ?? null,
      recorded_at: ep.created_at ?? null,
      event_time: et && et.value
        // guessed（12-22）：整理时从正文里推的（「上周五」），你没点过头——世界标「推测」并问你一次
        ? { value: et.value, precision: et.precision ?? null, approximate: et.approximate !== false, ...(et.guessed === true ? { guessed: true } : {}) }
        : inferredTimeOf(ep, { inferred, visibleIds, birthInBasics }),
      life_event: shapeLifeEvent(ep.life_event, { people, share: s, cardIds, withheld }),
      entity_ids: withheld ? [] : arr(ep.entity_ids).map(String).filter((id) => cardIds.has(id)),
      dimensions: arr(ep.dimensions).filter((d) => LIFE_DIMENSIONS.includes(d)),
      status: ep.status || 'active',
      source_grade: sourceGradeOf(ep.authority, ep.confirmed_via),
      summary: withheld ? Share.withheldLine('memory', sensitive) : safeText(Share.firstSentence(text), people, s, 120),
      // 11-25 定：带敏感类的多给一格「是哪几类」（只有类名，内容照旧不给）——世界按你开没开那一类来过闸。
      // 11-26：没被收起来的（范围「敏感类：给」、你确认过的）也带：不带的话世界的闸认不出它是哪一类，没勾的照样进去
      ...(withheld ? { withheld: true } : {}),
      ...(sensitive.length ? { sensitive_classes: sensitive } : {}),
      // G9：主角不是你的才有这一格（role：present 在场 / hearsay 听说 / unsure 拿不准）
      ...(subject ? { subject } : {}),
      ...(own ? { place: own } : {}),
      // 计划闭合（改版方案 §4.2 第 4 条，11-26）：过了日子的计划你说了做没做（done / missed）；做了的人生节点已经改成已发生
      ...(ep.plan_outcome === 'done' || ep.plan_outcome === 'missed' ? { plan_outcome: ep.plan_outcome } : {}),
    };
  });
  return {
    schema: EVENTS_SCHEMA,
    count: items.length,
    source_grades: [...SOURCE_GRADES],
    items,
    next_cursor: more ? cursorOf(page[page.length - 1]) : null,
  };
}

/** 暂停记忆时的信封（与 reads.search / reads.recent 同语义）。 */
export const pausedEvents = () => ({ schema: EVENTS_SCHEMA, count: 0, source_grades: [...SOURCE_GRADES], items: [], next_cursor: null, notice: 'memory_paused_by_owner' });

// ── G9 互相矛盾的组 ─────────────────────────────────────────────────────────

/**
 * 对不上的几对（世界开发方案 G9「互相矛盾的组要上游标」；判法同记忆页「对不上的」，见 src/memory/engines/life-conflicts.mjs）：
 * 同一类人生节点、说的像是同一件事、年份差 1–3 年。只给两边都过了范围那道闸的对，只出 id 与类目（原文、年份照 reads.events 去取）。
 * 你在记忆页答过的（挑过哪年、点过「两件不同的事」）不再出。「关系和婚育」一类（G15）同 reads.events：范围「敏感类不给」时
 * 那几条不进对——不然一对 id 就透出了 reads.events 不给的那一条。
 * @param {object} a
 * @param {object[]} a.episodes      原始情节
 * @param {Set<string>} a.visibleIds 过了范围那道闸的 id
 * @param {object[]} [a.entities]    这个人的全部图鉴卡（认配偶、孩子的卡）
 * @param {Iterable<string>} [a.dismissed] 答过的对（profile.semantic_memory.life.dismissed_conflicts）
 */
export function shapeConflicts({ episodes, visibleIds, entities = [], share, dismissed = [] } = {}) {
  const s = shareOf(share);
  const relCards = relationshipCardIds(entities);
  const heldAsRelationship = (ep) => s.sensitive === 'none' && worldClassesOf({
    text: String(ep.content_raw || ''), tags: arr(ep.sensitive), lifeEvent: ep.life_event, entityIds: arr(ep.entity_ids), relCards,
  }).includes(RELATIONSHIP_CLASS);
  const pool = arr(episodes).filter((ep) => ep && ep.id && visibleIds.has(ep.id) && !heldAsRelationship(ep));
  const items = findLifeConflicts(pool, { dismissed: arr(dismissed) }).map((c) => ({ a: String(c.a.id), b: String(c.b.id), kind: c.kind }));
  return { schema: CONFLICTS_SCHEMA, count: items.length, items };
}

export const pausedConflicts = () => ({ schema: CONFLICTS_SCHEMA, count: 0, items: [], notice: 'memory_paused_by_owner' });

// ── G3 八维 ──────────────────────────────────────────────────────────────────

/** 这份范围下不出的维：勾掉的、工作 / 生活只给一边的、没明确授权的健康与财务（八维与找原因的证据同一份）。 */
function hiddenDimsOf(s, sensitiveDims = []) {
  const granted = new Set(arr(sensitiveDims).filter((d) => Object.hasOwn(Share.SENSITIVE_DIMS, d)));
  const hidden = new Set(arr(s.exclude_dims));
  if (s.context === 'work') for (const d of LIFE_DIMENSIONS) if (!Share.WORK_DIMS.includes(d)) hidden.add(d);
  if (s.context === 'life') hidden.add('career');
  for (const d of Object.keys(Share.SENSITIVE_DIMS)) if (!granted.has(d)) hidden.add(d);
  return hidden;
}

/**
 * @param {object} a
 * @param {object|null} a.assessment   最新一份八维评估（dimension-engine 落的 latest）
 * @param {string[]} [a.sensitiveDims] 明确授权带上的敏感维：只认 health / finance；不给＝这两维不出
 */
export function shapeDimensions({ assessment, share, sensitiveDims = [] } = {}) {
  const s = shareOf(share);
  const hidden = hiddenDimsOf(s, sensitiveDims);

  const dimensions = {};
  for (const dim of LIFE_DIMENSIONS) {
    if (hidden.has(dim)) { dimensions[dim] = { status: 'not_shared' }; continue; }
    const v = assessment?.dimensions?.[dim];
    const total = Number(v?.signals?.ep_total);
    const evidence = Number.isFinite(total) ? total : arr(v?.evidence_episode_ids).length;
    if (v?.status === 'scored' && Number.isFinite(Number(v.score))) {
      // 11-25 定：你在 Gedo 里确认过这一维的档的，多带一格（只在确认的那一档还是现在这一档时算数）
      dimensions[dim] = { status: 'scored', score: Number(v.score), level: v.level ?? null, level_key: v.level_key ?? null, evidence_count: evidence,
        ...(isLevelConfirmed(v) ? { owner_confirmed: true } : {}) };
    } else {
      dimensions[dim] = { status: 'insufficient', evidence_count: evidence };
    }
  }
  return { schema: DIMENSIONS_SCHEMA, generated_at: assessment?.generated_at ?? null, dimensions };
}

// ── 你确认过这一维的档（11-25 定）：判法与写法在引擎里（src/memory/engines/dimension-confirm.mjs），这里只转出去 ──
export { isLevelConfirmed, confirmDimensionLevel, carryLevelConfirmations };

// ── 决定（MEMORY_LIFE_REDESIGN_2026-11 §3.7，11-26）────────────────────────────────────────────────

/**
 * 你确认过的决定（收下或自己加的；候选不在这里）。出口规矩同别的口：
 *   · 人只给关系词（问题、选了什么、没选的那几样里的名字换关系词，过脱敏）；
 *   · 带敏感类的（正文判，世界这边的类，含「关系和婚育」）：范围「敏感类不给」时整条不出；「只给一句概括」时只有时间、维度和类名；
 *   · 勾掉的维、工作 / 生活只给一边时另一边的，整条不出；
 *   · 带来的事只留世界够得着的：碎片要过了范围那道闸（visibleIds），时期要是你确认过的（periodIds），目标照给编号（标题走 reads.goals 那道闸）。
 */
export function shapeDecisions({ decisions = [], entities = [], share, visibleIds = new Set(), periodIds = new Set() } = {}) {
  const s = shareOf(share);
  const people = personCards(entities);
  const relCards = relationshipCardIds(entities);
  const hidden = new Set(arr(s.exclude_dims));
  if (s.context === 'work') for (const d of LIFE_DIMENSIONS) if (!Share.WORK_DIMS.includes(d)) hidden.add(d);
  if (s.context === 'life') hidden.add('career');
  const items = [];
  for (const d of arr(decisions)) {
    if (!d?.id || !d.chosen) continue;
    const dims = arr(d.dimensions).filter((x) => LIFE_DIMENSIONS.includes(x));
    if (dims.some((x) => hidden.has(x))) continue;
    const text = [d.question, d.chosen, ...arr(d.alternatives)].filter(Boolean).join('\n');
    const classes = worldClassesOf({ text, relCards });
    if (classes.length && s.sensitive === 'none') continue;
    const base = { id: String(d.id), decided_at: timeOf(d.decided_at), dimensions: dims, source: d.source ?? null, ...(classes.length ? { sensitive_classes: classes } : {}) };
    if (classes.length && s.sensitive !== 'full') { items.push({ ...base, withheld: true }); continue; }
    const question = safeText(d.question, people, s, 120);
    const chosen = safeText(d.chosen, people, s, 160);
    if (!chosen) continue;
    items.push({
      ...base, question, chosen,
      alternatives: arr(d.alternatives).filter((x) => x && x !== d.chosen).map((x) => safeText(x, people, s, 80)).filter(Boolean),
      leads_to: arr(d.leads_to).filter((l) => (l?.kind === 'episode' && visibleIds.has(l.id)) || (l?.kind === 'period' && periodIds.has(l.id)) || l?.kind === 'goal')
        .map((l) => ({ kind: l.kind, id: String(l.id) })),
    });
  }
  items.sort((a, b) => String(b.decided_at?.value ?? '').localeCompare(String(a.decided_at?.value ?? '')));
  return { schema: DECISIONS_SCHEMA, count: items.length, items };
}

/** 暂停记忆时的信封。 */
export const pausedDecisions = () => ({ schema: DECISIONS_SCHEMA, count: 0, items: [], notice: 'memory_paused_by_owner' });

// ── G10 找原因的证据 ──────────────────────────────────────────────────────────

/**
 * 判好的证据点（世界 kit/rules/reasons.mjs findReasons 的 evidence 与 summaries 两样）。判是在入库之后那一趟做的
 *（src/memory/reason-sweep.mjs），这里只按范围挑出去、算几周前。墙钟由调用方给。
 *   evidence   [{ reason, weeks_ago, source: 'record' | 'said', against?, big?, sensitive_classes? }]——健康、财务以外六维；
 *              只取过了范围那道闸的情节（visibleIds）；「敏感类不给」时「关系和婚育」那一类整条不出（同 reads.events），
 *              别的带类的标 sensitive_classes，世界按你开没开那一类过闸
 *   summaries  [{ reason, text, sensitive_classes: [维] }]——健康、财务两维：Gedo 这边照世界同一套门槛挑好，只给一句概括、不带数；
 *              要调用方明确带上授权（sensitiveDims）。取的是 gedoSideIds（同一道闸、只放开敏感类那一层：原始记录不出 Gedo，
 *              出去的只有这一句，所以健康的事本身不挡；「不让 AI 碰」、点名排除的人、勾掉的维、虚构的照旧不算）
 *   pending    窗里过了闸、还没判过的条数（判那一趟还没轮到；被挡下的不数）
 * @param {object} a
 * @param {object[]} a.episodes      原始情节（已不含「不让 AI 碰」与被取代的）
 * @param {Set<string>} a.visibleIds 过了范围那道闸的 id
 * @param {Set<string>} [a.gedoSideIds] 同一道闸只放开敏感类那一层的 id；不给＝和 visibleIds 一样
 * @param {Date|string|number} a.now
 * @param {string} [a.lang]          概括句的语言（zh / en / ja）
 */
export function shapeReasons({ episodes, visibleIds, gedoSideIds = null, entities = [], share, sensitiveDims = [], now, lang = 'en' } = {}) {
  const s = shareOf(share);
  const nowMs = now instanceof Date ? now.getTime() : typeof now === 'number' ? now : Date.parse(now ?? '');
  if (!Number.isFinite(nowMs)) throw invalid('reads.reasons: now is required');
  const hidden = hiddenDimsOf(s, sensitiveDims);
  const home = gedoSideIds ?? visibleIds;
  const relCards = relationshipCardIds(entities);
  const evidence = []; const gedoPoints = new Map(GEDO_SIDE_DIMS.map((d) => [d, []]));
  let pending = 0;
  for (const ep of arr(episodes)) {
    if (!ep?.id || !inReasonWindow(ep, nowMs)) continue;
    const visible = visibleIds.has(ep.id);
    if (!isReasonJudged(ep)) { if (visible) pending += 1; continue; }
    let classes = null;
    for (const p of evidencePointsOf(ep, nowMs)) {
      const dim = reasonById(p.reason)?.dim;
      if (!dim || hidden.has(dim)) continue;
      if (GEDO_SIDE_DIMS.includes(dim)) { if (home.has(ep.id)) gedoPoints.get(dim).push(p); continue; }
      if (!visible) continue;
      classes ??= worldClassesOf({ text: String(ep.content_raw || ''), tags: arr(ep.sensitive), lifeEvent: ep.life_event, entityIds: arr(ep.entity_ids), relCards });
      if (s.sensitive === 'none' && classes.includes(RELATIONSHIP_CLASS)) continue;
      evidence.push({ ...p, ...(classes.length ? { sensitive_classes: [...classes] } : {}) });
    }
  }
  evidence.sort((a, b) => a.weeks_ago - b.weeks_ago || a.reason.localeCompare(b.reason) || Number(Boolean(a.against)) - Number(Boolean(b.against)));
  const summaries = [];
  for (const dim of GEDO_SIDE_DIMS) {
    if (hidden.has(dim)) continue;
    for (const id of pickGedoSideReasons(gedoPoints.get(dim))) summaries.push({ reason: id, text: summaryTextOf(id, lang), sensitive_classes: [dim] });
  }
  return { schema: REASONS_SCHEMA, window_weeks: REASON_WINDOW_WEEKS, evidence, summaries, pending };
}

/** 暂停记忆时的信封（同 reads.events）。 */
export const pausedReasons = () => ({ schema: REASONS_SCHEMA, window_weeks: REASON_WINDOW_WEEKS, evidence: [], summaries: [], pending: 0, notice: 'memory_paused_by_owner' });

// ── G4 身份模型 ───────────────────────────────────────────────────────────────

const IDENTITY_FIELDS = Object.freeze(['risk_tendency', 'decision_style']);

/** @param {object|null} a.identity 最新一版身份模型（identity-engine 的 version 行） */
export function shapeIdentityModel({ identity } = {}) {
  const model = {};
  for (const k of IDENTITY_FIELDS) {
    const value = identity?.model?.[k];
    if (typeof value !== 'string' || !value) continue;
    const c = Number(identity?.confidence?.[k]);
    model[k] = { value, confidence: Number.isFinite(c) ? Math.max(0, Math.min(1, c)) : null };
  }
  const has = Object.keys(model).length > 0;
  return { schema: IDENTITY_MODEL_SCHEMA, computed_at: has ? identity?.computed_at ?? null : null, model: has ? model : null };
}

// ── G5 基础事实与时期 ─────────────────────────────────────────────────────────

const timeOf = (t) => (t && typeof t === 'object' && t.value ? { value: String(t.value), precision: t.precision ?? null } : null);
/** 标签是人名的两种时期（伴侣、同住）不出标签；住处的标签是地名，走 place。 */
const LABEL_KINDS = Object.freeze(['school', 'work', 'stage']);

function placeRef(p, cardIds) {
  if (!p || typeof p !== 'object') return null;
  const place = toCity({ name: p.name });
  if (!place) return null;
  const out = { city: place.city, country: place.country };
  if (p.entity_id && cardIds.has(String(p.entity_id))) out.entity_id = String(p.entity_id);
  return out;
}

/**
 * @param {object} a
 * @param {object|null} a.basics    profile.core_identity.basics
 * @param {object[]} a.periods      时期（确认的带 status:'confirmed'，现算的草稿带 'draft'）
 * @param {object[]} a.entities     这个人的全部图鉴卡
 */
export function shapeBasics({ basics, periods, entities, share } = {}) {
  const s = shareOf(share);
  const b = basics && typeof basics === 'object' ? basics : {};
  const people = personCards(entities);
  const left = Share.excludedPeopleOf(s, arr(entities));
  const cards = shareableCards(entities, s);
  const cardIds = new Set(cards.map((e) => String(e.id)));
  const allIds = new Set(arr(entities).map((e) => String(e?.id)));

  // 「关系和婚育」（G15）：配偶、伴侣、前任、孩子，婚姻状况，伴侣那一种时期。「敏感类不给」时不出，否则标上这一类
  const relHeld = s.sensitive === 'none';
  const relCards = relationshipCardIds(entities);

  // 家里有谁：只给关系词。指着一张出不去的卡（不让 AI 碰、点名排除）的那一位整条不给
  const family = s.people === 'hide' ? [] : arr(b.family).flatMap((m) => {
    if (!m || typeof m !== 'object') return [];
    const id = m.entity_id ? String(m.entity_id) : null;
    if (id && allIds.has(id) && !cardIds.has(id)) return [];
    if (Share.mentionsExcluded(left, { ids: id ? [id] : [], text: String(m.name || '') })) return [];
    const relClass = isRelationshipRelation(m.relation) || Boolean(id && relCards.has(id));
    if (relClass && relHeld) return [];
    const relation = sensitiveHeld(m.relation, s) ? null : safeText(m.relation, people, s, 20);
    if (!relation) return [];
    return [{ relation, ...(id && cardIds.has(id) ? { entity_id: id } : {}), ...(relClass ? { sensitive_classes: [RELATIONSHIP_CLASS] } : {}) }];
  });

  // 兄弟姐妹（G14）：同家里有谁，只给关系词；没写关系的只给「有一位」（sibling），名字不出
  const siblings = s.people === 'hide' ? [] : arr(b.siblings).flatMap((m) => {
    if (!m || typeof m !== 'object') return [];
    const id = m.entity_id ? String(m.entity_id) : null;
    if (id && allIds.has(id) && !cardIds.has(id)) return [];
    if (Share.mentionsExcluded(left, { ids: id ? [id] : [], text: String(m.name || '') })) return [];
    const relation = m.relation && !sensitiveHeld(m.relation, s) ? safeText(m.relation, people, s, 20) : null;
    return [{ relation: relation || 'sibling', ...(id && cardIds.has(id) ? { entity_id: id } : {}) }];
  });

  // 婚姻状况（G14 存、G15 出）：属「关系和婚育」，「敏感类不给」时不出；出的时候在 sensitive_classes 里标上
  const marital = !relHeld && typeof b.marital === 'string' && b.marital ? b.marital : null;

  // 出口的几项：确认时间与来源等级（G14：每项带来源等级）
  const OUT_KEYS = ['birth', 'birthplace', 'hometown', 'family', 'gender', 'siblings', 'parents_city', ...(marital ? ['marital'] : [])];
  const confirmedAt = {};
  const source = {};
  for (const k of OUT_KEYS) {
    if (typeof b.confirmed_at?.[k] === 'string') confirmedAt[k] = b.confirmed_at[k];
    if (SOURCE_GRADES.includes(b.source?.[k])) source[k] = b.source[k];
  }

  const outPeriods = arr(periods).flatMap((p) => {
    if (!p || typeof p !== 'object' || !p.kind || !timeOf(p.start)) return [];
    // 伴侣那一种时期属「关系和婚育」（G15）
    const relClass = p.kind === 'partner';
    if (relClass && relHeld) return [];
    // 草稿的 id 是拿标签拼的（drv_work_2020_<标签>），不出
    const confirmed = p.status === 'confirmed';
    const row = { id: confirmed && p.id ? String(p.id) : null, kind: p.kind, start: timeOf(p.start), end: timeOf(p.end), status: confirmed ? 'confirmed' : 'draft', ...(relClass ? { sensitive_classes: [RELATIONSHIP_CLASS] } : {}) };
    if (LABEL_KINDS.includes(p.kind) && !sensitiveHeld(p.label, s)) {
      const label = safeText(p.label, people, s, 60);
      if (label) row.label = label;
    }
    // 用工形式（11-26）：只在工作时期上，四个固定的值
    if (p.kind === 'work' && ['regular', 'fixed_term', 'dispatch', 'self_employed'].includes(p.employment_form)) row.form = p.employment_form;
    // G16：伴侣、同住时期点名的人物卡——只给出得去的卡号（人一律隐去时不给），名字照旧不出
    if ((p.kind === 'partner' || p.kind === 'cohabit') && s.people !== 'hide') {
      const ids = arr(p.entity_ids).map(String).filter((id) => cardIds.has(id));
      if (ids.length) row.entity_ids = ids;
    }
    const place = placeRef(p.place ?? (p.kind === 'residence' ? { name: p.label } : null), cardIds);
    if (place) row.place = place;
    if (p.org && typeof p.org === 'object' && !sensitiveHeld(p.org.name, s)) {
      const org = safeText(p.org.name, people, s, 60);
      if (org) row.org = { name: org, ...(p.org.entity_id && cardIds.has(String(p.org.entity_id)) ? { entity_id: String(p.org.entity_id) } : {}) };
    }
    return [row];
  });

  return {
    schema: BASICS_SCHEMA,
    // 称呼（call_me）不出：你的名字不进世界
    basics: {
      birth: timeOf(b.birth),
      birthplace: placeRef(b.birthplace, cardIds),
      hometown: placeRef(b.hometown, cardIds),
      family,
      gender: typeof b.gender === 'string' && b.gender !== 'undisclosed' ? b.gender : null,
      siblings,
      parents_city: placeRef(b.parents_city, cardIds),
      ...(marital ? { marital } : {}),
    },
    // 哪几项带敏感类（只有类名）；家里人、时期按行标在行上
    ...(marital ? { sensitive_classes: { marital: [RELATIONSHIP_CLASS] } } : {}),
    confirmed_at: confirmedAt,
    source,
    periods: outPeriods,
  };
}
