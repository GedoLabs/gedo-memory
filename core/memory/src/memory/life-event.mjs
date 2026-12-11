// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (c) 2026 GEDO PTE. LTD.
/**
 * 人生节点判定。
 *
 * 判定链优先级：user > record > extracted > rule。这个模块负责最后两档：
 *   · resolveExtractedLifeEvent() —— 把 LLM 抽出来的 life_event 补全并钳制
 *   · classifyLifeEventByRules()  —— 无 LLM / LLM 失败时的关键词兜底
 *
 * **规则档只给 minor，永远不给 major。** 关键词认得出「搬家了」，认不出「这次
 * 搬家之后我的生活变了吗、变多久」——那正是第二三道门在问的东西。把 major 交给
 * 关键词，等于把里程碑变回原来那个宽桶。normalizeLifeEvent 里也有一道同样的钳制，
 * 两处独立成立（这里漏了那里也拦得住）。
 */

import { normalizeLifeEvent, FICTIONAL_TAGS, LIFE_EVENT_SUBKINDS } from './types.mjs';
import { detectPlacesInText, lookupPlace } from '../lib/geo/cities.mjs';

/**
 * 类目关键词（zh / en / ja）。命中即定类目——不是定等级。
 * 顺序有意义：一句话可能同时命中多个类目（「入职后搬去新加坡」），按此表先后
 * 取第一个命中的，把更能定义那件事的类目排在前面。
 */
export const KIND_KEYWORDS = [
  ['relocation', [
    '移民', '搬家', '搬到', '搬去', '搬来', '迁居', '定居', '落户', '落地手续',
    '签证', '准证', '永居', '绿卡', '国籍', '户口', '入籍',
    'employment pass', 'ep 申请', 'ep申请', 'pr 申请', 'pr申请',
    'relocat', 'moved to', 'moved from', 'moving to', 'immigrat', 'visa', 'green card',
    'permanent resid', 'work permit', 'citizenship',
    '引っ越', '移住', '転居', 'ビザ', '永住',
  ]],
  ['education', [
    '入学', '开学', '毕业', '畢業', '学位', '硕士', '博士', '本科', '录取', '考研', '留学',
    'graduat', 'enrolled', 'admitted', 'degree', 'master’s', 'phd', 'university', 'study abroad',
    '入学', '卒業', '進学', '留学', '学位',
  ]],
  ['career', [
    '入职', '离职', '辞职', '跳槽', '升职', '晋升', '转行', '创业', '开公司', '注册公司',
    '被裁', '裁员', '退休', '转正', '试用期结束', '接手团队',
    'new job', 'joined', 'resign', 'quit my job', 'laid off', 'promot', 'career change',
    'founded', 'startup', 'retire', 'first day at',
    '入社', '退職', '転職', '昇進', '起業', '独立', '定年',
  ]],
  ['family', [
    '结婚', '結婚', '离婚', '订婚', '怀孕', '生了', '出生', '满月', '领证',
    '去世', '过世', '离世', '走了', '葬礼', '搬去和', '同居',
    'married', 'wedding', 'divorce', 'engaged', 'pregnan', 'born', 'birth of',
    'passed away', 'funeral', 'moved in together',
    '結婚', '離婚', '妊娠', '出産', '葬儀', '入籍',
  ]],
  ['health', [
    '确诊', '確診', '手术', '手術', '住院', '出院', '康复', '复查', '化疗', '骨折',
    '慢性', '诊断为',
    'diagnos', 'surgery', 'hospitaliz', 'operation', 'recovered from', 'chemo',
    '診断', '手術', '入院', '退院',
  ]],
  ['finance', [
    '买房', '買房', '卖房', '贷款', '还清', '融资', '天使轮', '拿到投资', '破产',
    '买车', '首付', '债务',
    'bought a house', 'mortgage', 'paid off', 'raised a round', 'seed round',
    'series a', 'bankrupt', 'down payment',
    '住宅購入', 'ローン', '完済', '資金調達',
  ]],
  ['journey', [
    '出差', '旅行', '旅游', '出国', '自驾', '探亲', '度假', '驻外',
    'business trip', 'travel', 'vacation', 'trip to', 'flew to', 'road trip',
    '出張', '旅行', '帰省', '休暇',
  ]],
  ['achievement', [
    '获奖', '得奖', '拿到冠军', '发布', '上线', '出版', '出书', '通过考试', '拿到证书',
    '第一个客户', '完赛', '马拉松',
    'award', 'won', 'published', 'launched', 'shipped', 'certified', 'passed the exam',
    'first customer', 'marathon',
    '受賞', '出版', 'リリース', '合格',
  ]],
  ['relationship', [
    '在一起', '分手', '认识了', '重逢', '和好', '绝交', '拉黑', '加入了社群',
    'started dating', 'broke up', 'met ', 'reconnect', 'fell out',
    '付き合', '別れ', '出会',
  ]],
  ['turning', [
    '决定', '想通了', '转折', '转向', '放弃了', '开始相信', '不再', '价值观',
    'decided to', 'turning point', 'gave up on', 'changed my mind', 'realized that',
    '決めた', '転機', '諦め',
  ]],
];

/** 未来时标记 → status='upcoming'。预告不是里程碑，是时间轴顶部的「接下来」。 */
const UPCOMING_MARKERS = [
  '计划', '打算', '准备去', '即将', '将于', '下个月', '下周', '明年', '预计', '待办',
  'plan to', 'planning to', 'will ', 'going to', 'upcoming', 'next month', 'next year',
  '予定', 'つもり', '来月', '来年',
];

/**
 * 第三方主语标记（门①）。同事结婚不是你的节点。
 * **只有在句子里找不到第一人称时才据此否决**——「陪妈妈去医院」是你的事，
 * 「同事老王结婚了」不是；两者的区别就在有没有「我/陪/我们」。
 */
const THIRD_PARTY_MARKERS = [
  '同事', '朋友', '同学', '老板', '客户', '邻居', '网友',
  'my colleague', 'a friend of mine', 'my classmate', 'my boss', 'my neighbor',
  '同僚', '友人', '同級生',
];
const FIRST_PERSON_MARKERS = [
  '我', '咱', '自己', '俺',
  // 英文这里**刻意不放泛用的 'my '**：第三方标记本身就是 'my colleague' /
  // 'my boss'，'my ' 会被它们自己满足，门① 当场失效（「my colleague got
  // married」会被判成你的节点）。第一人称只认真正指向自己的写法，指向直系
  // 亲属的 'my wife' 之类由 KIN_MARKERS 单独放行。
  ' i ', 'i’m', "i'm", 'i am', 'we ', 'our ',
  '私', 'ぼく', '僕', '自分',
];
/** 直系亲属：他们的事算你的节点（门①的「或直系」）。 */
const KIN_MARKERS = [
  '妈妈', '母亲', '爸爸', '父亲', '老婆', '妻子', '老公', '丈夫', '伴侣',
  '女儿', '儿子', '孩子', '宝宝', '爷爷', '奶奶', '外婆', '外公',
  'my mother', 'my father', 'my wife', 'my husband', 'my partner',
  'my daughter', 'my son', 'my kid', 'my child',
  '母', '父', '妻', '夫', '娘', '息子',
];

const hasAny = (hay, list) => list.some((k) => hay.includes(k));

/**
 * 门①：真实且关于本人。
 * @returns {boolean} false = 这条不该进人生节点判定
 */
export function passesSubjectGate(text, tags = []) {
  if ((tags || []).some((t) => FICTIONAL_TAGS.includes(t))) return false;   // 虚构世界线
  const hay = ` ${String(text || '').toLowerCase()} `;
  if (!hasAny(hay, THIRD_PARTY_MARKERS)) return true;
  // 有第三方标记：只有同时出现第一人称或直系亲属，才认为仍与本人相关。
  return hasAny(hay, FIRST_PERSON_MARKERS) || hasAny(hay, KIN_MARKERS);
}

/** 命中的第一个类目（按 KIND_KEYWORDS 顺序），无命中返回 null。 */
export function detectKind(text) {
  const hay = String(text || '').toLowerCase();
  if (!hay.trim()) return null;
  for (const [kind, words] of KIND_KEYWORDS) {
    if (words.some((w) => hay.includes(w))) return kind;
  }
  return null;
}

/**
 * 细种类的关键词（zh / en / ja）。命中即定细种类；顺序有意义，更具体的排在前面
 *（「升职」先于「入职」、「换城」的说法先于笼统的「搬家」）。认不出就是 null：留空比猜错好，
 * 世界那边会标「种类待补」。只在类目对得上的细种类里找（LIFE_EVENT_SUBKINDS）。
 */
export const SUBKIND_KEYWORDS = [
  ['promotion', ['升职', '晋升', '涨薪', '加薪', '提拔', 'promot', 'got a raise', '昇進', '昇給']],
  ['job_end', ['离职', '辞职', '被裁', '裁员', '失业', '下岗', 'resign', 'quit my job', 'laid off', 'lost my job', '退職', '解雇', 'リストラ']],
  ['startup', ['创业', '开公司', '注册公司', '自己单干', 'founded', 'started a company', 'my own company', 'startup', '起業', '創業']],
  ['stage_change', ['退休', '全职带娃', '全职在家', '回去读书', '脱产', 'retire', 'stay-at-home', '定年', '専業主']],
  ['job_change', ['跳槽', '换工作', '换了工作', '转行', '转岗', 'new job', 'changed jobs', 'career change', '転職']],
  ['job_start', ['入职', '第一份工作', '转正', '上班第一天', 'first day at', 'joined', 'started working', '入社', '就職']],
  ['graduation', ['毕业', '畢業', '拿到学位', 'graduat', '卒業']],
  ['school_start', ['入学', '开学', '被录取', '录取', '考上', 'enrolled', 'admitted', 'got into', '入学', '合格']],
  ['exam', ['考过', '通过了考试', '拿到证书', '考证', '认证', 'passed the exam', 'certified', 'certification', '資格', '試験に合格']],
  ['course_done', ['学完', '结课', '结业', 'finished the course', 'completed the course', '修了']],
  ['move_city', ['移民', '搬到', '搬去', '搬来', '迁居', '定居', '落户', '永居', '绿卡', '入籍', 'moved to', 'relocat', 'immigrat', 'permanent resid', '移住', '転居', '永住']],
  ['move_local', ['搬家', '搬进', '乔迁', '换了住处', 'moved house', 'moved into', 'moved apartment', '引っ越']],
  ['home_purchase', ['买房', '买了房', '购房', '交房', '卖房', '卖了房', 'bought a house', 'bought an apartment', 'bought a home', 'sold the house', '家を買', 'マンションを買', '住宅購入']],
  ['separation', ['离婚', '分手', '分居', 'divorc', 'broke up', 'separated', '離婚', '別れ']],
  ['marriage', ['结婚', '领证', '婚礼', '办了酒', 'got married', 'wedding', 'married', '結婚', '入籍']],
  ['partnership', ['在一起了', '订婚', '求婚', '确定关系', 'engaged', 'started dating', 'proposed', '婚約', '付き合']],
  ['childbirth', ['出生', '生了', '生孩子', '怀孕', '当爸', '当妈', '预产期', 'was born', 'gave birth', 'pregnan', 'our baby', '出産', '妊娠', '生まれ']],
  ['bereavement', ['去世', '过世', '走了', '离世', '葬礼', '追悼', 'passed away', 'funeral', 'died', '亡くな', '葬儀']],
  ['household_change', ['搬来同住', '接来同住', '搬出去住', '一起住了', 'moved in with', 'moved out', '同居', '同棲']],
  ['hospital_stay', ['住院', '手术', '出院', '急诊', 'surgery', 'hospitali', 'operation', 'in the hospital', '入院', '手術', '退院']],
  ['illness', ['生病', '感冒', '发烧', '病了', 'got sick', 'came down with', 'the flu', '風邪', '体調を崩']],
  ['lending', ['借给', '借了', '借钱', '还钱', 'lent', 'borrowed', 'loaned', '貸し', '借り']],
  ['big_money', ['大额', '一大笔', '奖金', '遗产', '赔偿', 'bonus', 'inherit', 'windfall', 'ボーナス', '遺産']],
  ['business_trip', ['出差', 'business trip', '出張']],
  ['visit_family', ['回老家', '探亲', '回家过年', '回娘家', 'visited my parents', 'went home for', '帰省', '実家に帰']],
  ['trip', ['旅行', '旅游', '度假', '去玩', 'trip to', 'vacation', 'travel', '旅行', '観光']],
  ['meeting', ['认识了', '遇到了', '结识', 'met ', 'got to know', '出会']],
  ['farewell', ['断了联系', '不再联系', '告别', '散了', 'lost touch', 'said goodbye', 'drifted apart', '疎遠', '別れを告げ']],
  ['goal_reached', ['达成', '做到了', '完成了目标', '实现了', 'reached my goal', 'achieved', 'accomplished', '達成']],
  ['decision', ['决定', '下定决心', '想好了', 'decided to', 'made up my mind', '決め', '決心']],
];

/**
 * 关键词判细种类。给了类目就只在挂得上那个类目的细种类里找；没给类目时不限。
 * @returns {string|null}
 */
export function detectSubkind(text, kind = null) {
  const hay = String(text || '').toLowerCase();
  if (!hay.trim()) return null;
  for (const [subkind, words] of SUBKIND_KEYWORDS) {
    if (kind && !LIFE_EVENT_SUBKINDS[subkind]?.includes(kind)) continue;
    if (words.some((w) => hay.includes(w))) return subkind;
  }
  return null;
}

/** 文本读起来是「还没发生」吗。 */
export function detectUpcoming(text) {
  return hasAny(String(text || '').toLowerCase(), UPCOMING_MARKERS);
}

/**
 * 规则兜底判定（无 LLM 或 LLM 失败时）。**只产出 minor。**
 *
 * @param {string} text
 * @param {{ tags?: string[] }} [opts]
 * @returns {object|null} 归一后的 life_event，或 null
 */
export function classifyLifeEventByRules(text, { tags = [] } = {}) {
  if (!passesSubjectGate(text, tags)) return null;
  const kind = detectKind(text);
  if (!kind) return null;
  // 迁徙句取**最后**一个地名＝目的地（「从上海搬到东京」的重点是东京）；
  // 其他类目取第一个。方向说错的地点比没有地点更糟：章节带会把你标在旧城市。
  const places = detectPlacesInText(text);
  const hit = places.length ? (kind === 'relocation' ? places[places.length - 1] : places[0]) : null;
  return normalizeLifeEvent({
    kind,
    subkind: detectSubkind(text, kind),
    level: 'minor',            // normalizeLifeEvent 对 provenance='rule' 也会强制这个
    status: detectUpcoming(text) ? 'upcoming' : 'happened',
    transition: null,          // 规则读不出「之后有什么不一样」——这正是它只配 minor 的原因
    place: hit ? { name: hit.name, city: hit.city, country: hit.country, entity_id: null } : null,
    confidence: 0.5,
    provenance: 'rule',
  });
}

/**
 * 把抽取器给的 life_event 收拾干净：地点查表补 city/country、门① 兜底、
 * 未标 status 时按文本判未来时。归一与钳制交给 normalizeLifeEvent。
 *
 * @param {object|null} raw       LLM 输出的 life_event 子对象
 * @param {string} text           碎片正文（查地名、判未来时用）
 * @param {{ tags?: string[] }} [opts]
 */
export function resolveExtractedLifeEvent(raw, text, { tags = [] } = {}) {
  if (!raw || typeof raw !== 'object') return null;
  if (!passesSubjectGate(text, tags)) return null;

  // 地点：模型只会给个地名字符串，city/country 一律由词典补。
  // 模型自己填的 country 不采信——它会写「Singapore」而不是「SG」，
  // 也会在没把握时编一个。
  let place = null;
  const rawName = typeof raw.place === 'string'
    ? raw.place
    : (raw.place && typeof raw.place.name === 'string' ? raw.place.name : '');
  const name = rawName.trim();
  if (name) {
    const hit = lookupPlace(name);
    place = { name, city: hit?.city ?? null, country: hit?.country ?? null, entity_id: null };
  }

  const status = raw.status === 'upcoming' || raw.status === 'happened'
    ? raw.status
    : (detectUpcoming(text) ? 'upcoming' : 'happened');

  // 细种类：模型给了、认得、和类目对得上就用它的；不然关键词兜底；都认不出就留空（11-25）
  const given = typeof raw.subkind === 'string' && LIFE_EVENT_SUBKINDS[raw.subkind]?.includes(raw.kind) ? raw.subkind : null;

  return normalizeLifeEvent({
    kind: raw.kind,
    subkind: given ?? detectSubkind(text, raw.kind),
    level: raw.level,
    status,
    transition: raw.transition,
    place,
    confidence: raw.confidence,
    provenance: 'extracted',
    // 拿不准（G9）：模型说它把握不住的是哪一样（is_event / kind），给空串＝拿得准
    unsure: raw.unsure,
  });
}
