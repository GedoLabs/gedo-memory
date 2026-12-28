// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (c) 2026 GEDO PTE. LTD.
/**
 * 问题库 v0、问答账的算法与挑题（MEMORY_UNDERSTANDING_LOOP_2026-11 §5.2 问题库、§5.3 优先级、§5.5 额度与退让、§5.7 问法、
 * §9 P0 ③④⑤）。纯函数：不读不写任何存储，读写在 ./asks.service.mjs；假实现（core/memory/contract/fake.mjs）也用这一份。
 *
 * 题库 v0 只有深度档 1 的 6 题（附录 B 的 Q-B-01…06）。编号稳定，和 Gedo World 初始化提问共用。「答过没有」看数据本身，不看账：世界写回 Gedo、你在画像里自己填的，都算答过。
 *
 * 分数 = 价值 × 不确定 × 好答 × 时机 − 打扰（§5.3）：
 *   - 不确定：没答过的都是 1，答过的是 0（不出）；
 *   - 预填：先看你自己给过、但还没写进基础事实的旧字段（退役问卷的称呼、生日），再看推测（./guess-rules.mjs，§4，P1 规则一步）。
 *     问法跟着把握走（§5.7）：旧字段、推测把握 ≥ 0.7 或只有一个候选——「认一下」；几个候选、最高的不到 0.7——「选一个」（加「都不是」）；
 *     把握不到 0.3 或没有——开放式。能点一下就答的排前面；
 *   - 时机：你这一句话里提到了相关的事（说到妈妈 → 家里有谁）翻倍；
 *   - 打扰：跳过一次减半；跳过两次，对话里 90 天、空界面 30 天不出；你说过「不对」的预填 180 天不再拿来问；
 *     空界面和熟悉度卡上刚跳过或说了「不是」的那一题三天里不出（不然关掉再打开首页，同一张卡又在那里）。
 * 对话里顺带一问的额度（§5.5）：每段对话 ≤ 1、每天 ≤ 1（按账号时区）、每周 ≤ 3；只数模型真问了的（askedInReply）。
 */

import { detectPlacesInText } from '../lib/geo/cities.mjs';

export const ASK_LEDGER_KEY = 'memory_asks';
/** 开关 MEMORY_ASK_V2（off | on，缺省 off）：只管自动出现的两处——对话里顺带一问、对话空界面那张卡。 */
export function askV2On(env = process.env) {
  return /^(1|on|true)$/i.test(String(env?.MEMORY_ASK_V2 ?? '').trim());
}
/** 几处入口：chat＝对话里顺带一问；talk＝你自己要的「聊聊」一段（§5.4 F）；empty＝对话空界面那张卡；card＝熟悉度卡 / 画像；brief＝简报每周那一张（§5.4 E）；import＝导入结果页（§5.4 末尾）。 */
export const ASK_WHERE = Object.freeze(['chat', 'talk', 'empty', 'card', 'brief', 'import']);
/** 对话里的两种（顺带一问、聊聊）：问过的那一题都在等你下一句接话、都能在回复下面那张小卡上答。 */
export const CHAT_WHERES = Object.freeze(['chat', 'talk']);
/**
 * 几种结果（§5.8）。asked＝对话里模型真问了（shown 不记，看见不算问）；replied / ignored＝问过之后你下一句接没接话；
 * stopped＝你说了「别问了」，对话里顺带一问关了。
 */
export const ASK_RESULTS = Object.freeze(['asked', 'confirmed', 'answered', 'denied', 'skipped', 'replied', 'ignored', 'stopped']);
export const ASK_LIMITS = Object.freeze({
  chat_per_conversation: 1, chat_per_day: 1, chat_per_week: 3,
  skips_to_back_off: 2, back_off_days: { chat: 90, talk: 30, empty: 30, card: 30, brief: 30, import: 30 }, deny_days: 180,
  keep_days: 30, entries_max: 200,
  // §5.5 退让：连续三次顺带一问都没接话，对话里停 14 天；头三段对话什么都不问（只对还在「初识」的人，见 chatSkipReason）
  ignored_streak: 3, ignored_pause_days: 14, first_conversations: 3, new_user_percent: 25,
  // §5.4 F、§10 第 8 条：「聊聊」一段至多 5 题；隔了这么久没动静的一段不再接着聊（回执再留一天）
  talk_max: 5, talk_idle_hours: 12, talk_receipt_hours: 24,
});

// ── 对话里不问的时候（§5.5「不在的时候」）：服务端先挡一道，给模型的那一段里还会再说一遍 ─────────────────
/** 心情不好（三语，宁可少挡）。 */
export const LOW_MOOD_RE = /难过|伤心|好累|累死|心累|崩溃|焦虑|抑郁|想哭|哭了|烦死|心情(?:很)?(?:不好|差|糟)|不开心|撑不住|\b(?:sad|depressed|anxious|exhausted|overwhelmed|upset|miserable|burned out|burnt out)\b|つらい|辛い|しんどい|悲しい|落ち込|泣きたい|疲れ果て/i;
/** 刚纠正过智伴。 */
export const CORRECTION_RE = /不对|不是这样|你(?:搞|弄|记|说)错|错了吧|我没(?:这么)?说过|你误会|\b(?:that's|that is) (?:wrong|not right|not what i)|you(?:'ve| have)? got (?:it|that) wrong|i never said|not what i (?:said|meant)|違う|間違って|そうじゃない|言ってない/i;
/** 「别问了」：说了就关掉对话里顺带一问（§5.5 退让最后一条）。 */
export const STOP_ASKING_RE = /别再?问了|不要再问|不用再?问了|别问我这些|别老问|\bstop asking\b|don'?t ask me (?:that|these|anymore)|no more questions|もう聞かないで|聞かないで(?:ください)?/i;
/**
 * 「聊聊」开一段（§5.4 F）：你说「聊聊我自己」，或者从熟悉度卡上的「聊聊」、还没聊到的芯片、空界面那道题点进来
 *（那几处发的「我想补全画像…」三语原句都在这里认）。
 */
export const TALK_START_RE = /聊聊我自己|和我聊聊我|聊一聊我自己|多了解(?:一下)?我|补全画像|和我聊聊\s*\d{4}\s*[–\-〜~]\s*\d{4}\s*(?:年\s*)?那几年|\btalk about me\b|\btalk about my \d{4}\s*[–\-]\s*\d{4} years\b|\bget to know me\b|\bfill in (?:the .{1,40}? part of )?my portrait|私のことを(?:話|聞)|自分のことを話|ポートレート(?:の.{1,40}?)?を埋め/i;
/**
 * 熟悉度卡上「2003–2006 年空着」点进来的那句（§6 第 4 条）里带着哪一段：回 Q-P-03 的实例号「2003-2006」，没有回 null。
 * 三语的年份段写法都认（「2003–2006」「2003〜2006」「2003-2006」）。
 */
export function gapRefIn(text) {
  const m = /(?<!\d)(\d{4})\s*[–\-〜~]\s*(\d{4})(?!\d)/.exec(String(text ?? ''));
  return m && Number(m[1]) <= Number(m[2]) ? `${m[1]}-${m[2]}` : null;
}
/** 「聊聊」里说停（「别问了」也算，在聊聊里它的意思是这一段停下，不是关掉对话里顺带问）。 */
export const TALK_END_RE = /先到这|就到这|到这里吧|够了|不聊了|聊到这|结束吧|\b(?:that['’]s enough|enough for now|let['’]s stop|stop here|i['’]m done)\b|ここまで|もういい|終わりにし/i;

/** 这句话听着该先别打扰：心情不好，或者刚纠正过智伴。都不是回 null。智伴先开口（chat 的 contract/opening.mjs）也用它。 */
export function quietReason(text) {
  const t = String(text ?? '');
  return LOW_MOOD_RE.test(t) ? 'low_mood' : CORRECTION_RE.test(t) ? 'correction' : null;
}

/**
 * 这一轮对话里不顺带问的理由；可以问回 null。
 * deep＝深究档的长任务；low_mood＝心情不好；correction＝刚纠正过；new_user＝头三段对话（只对熟悉度还在「初识」的人）。
 */
export function chatSkipReason({ text = '', mode = null, percent = 100, seen = [], conv = null } = {}) {
  if (mode?.model === 'deep') return 'deep';
  const quiet = quietReason(text);
  if (quiet) return quiet;
  const first = Array.isArray(seen) ? seen.slice(0, ASK_LIMITS.first_conversations) : [];
  const inFirst = first.length < ASK_LIMITS.first_conversations || (conv != null && first.includes(String(conv)));
  if (percent < ASK_LIMITS.new_user_percent && inFirst) return 'new_user';
  return null;
}

/** 你下一句接没接这一题（宽一点：说到这一题相关的事、像个答案、或者短短一句「是 / 对 / 嗯」都算接了）。 */
const ANSWER_SHAPES = {
  'basics.birth': /(?:19|20)\d{2}|\d{2}\s*(?:岁|歳|years? old)|年生/i,
  'basics.call_me': /^.{1,20}$/s,
};
const SHORT_YES = /^\s*(?:是的?|对的?|嗯+|没错|好的?|yes|yeah|yep|right|correct|sure|はい|うん|そう(?:です)?)\s*[。.!！]?\s*$/i;
export function repliedTo(q, text, { name = null } = {}) {
  const t = String(text ?? '').trim();
  if (!t) return false;
  if (SHORT_YES.test(t)) return true;
  const item = askById(q);
  if (!item) return Boolean(name) && t.toLowerCase().includes(String(name).toLowerCase());
  return item.topic.test(t) || item.detect.test(t) || Boolean(ANSWER_SHAPES[item.target]?.test(t));
}
/** 不是答案的短回话：不写（「随便」「不知道」当名字、当城都不对）。 */
const NOT_AN_ANSWER = /^\s*(?:随便|都行|都可以|不知道|不清楚|不记得了?|不想说|不告诉你|保密|秘密|不用了?|算了|没有|whatever|idk|no|nope|pass|skip|not sure|i don['’]t know|わからない|分からない|内緒|いいえ|ない)\s*[。.!！]?\s*$/i;
const NAME_SAID = [
  /(?:就?叫我|喊我|称呼我|就叫)\s*[「“"]?([^\s，。,.!！？?「」“”"]{1,12}?)(?=就好|就行|就可以|好了|吧|[「」“”"，。,.!！？?\s]|$)/,
  /\bcall me\s+([A-Za-z][\w'’-]{0,19})/i,
  /([^\s、。，「」]{1,12})(?:って|と)呼んで/,
];
const DEEP_TARGETS = Object.freeze(['experience.turning_point', 'values.non_negotiables', 'vision.north_star']);
/**
 * 打字答的认得出来吗（§5.5 第 4 条）：对话里问了这一题，你没点卡、直接打字回了。只认规则认得准的，认不准回 null（交给抽取）：
 * 整句「是 / 对 / 嗯」且问的是「认一下」（预填只摆一个）＝认它；出生年＝句子里唯一的四位年份；老家、现居＝句子里唯一的一座城；
 * 称呼＝「叫我 X / call me X / X って呼んで」或整句就是一个短名字；聊聊里深度档 3 的三题＝整句。家里有谁、在做什么不认（要拆结构）。
 * 回 { action: 'confirm', option: 0 } | { action: 'answer', value } | null。
 */
export function parseTypedAnswer(item, text, { prefill = null, talk = false, nowYear = new Date().getUTCFullYear() } = {}) {
  const t = String(text ?? '').trim();
  if (!item || !t || t.length > 300) return null;
  if (STOP_ASKING_RE.test(t) || TALK_END_RE.test(t) || NOT_AN_ANSWER.test(t)) return null;
  if (SHORT_YES.test(t)) return prefill && !prefill.choose ? { action: 'confirm', option: 0 } : null;
  switch (item.target) {
    case 'basics.birth': {
      const years = [...new Set([...t.matchAll(/(?<!\d)((?:19|20)\d{2})(?!\d)/g)].map((m) => Number(m[1])))]
        .filter((y) => y >= 1900 && y <= nowYear - 10);
      return years.length === 1 ? { action: 'answer', value: String(years[0]) } : null;
    }
    case 'basics.hometown':
    case 'period.residence': {
      const seen = new Map();
      for (const pl of detectPlacesInText(t) || []) {
        const city = pl?.city || pl?.name;
        if (!city || seen.has(city)) continue;
        // 记成你写的那个样子（英文里认出来的是小写）
        const name = String(pl?.name || city);
        const i = t.toLowerCase().indexOf(name.toLowerCase());
        seen.set(city, i >= 0 ? t.slice(i, i + name.length) : name);
      }
      return seen.size === 1 ? { action: 'answer', value: [...seen.values()][0] } : null;
    }
    case 'basics.call_me': {
      for (const re of NAME_SAID) {
        const m = re.exec(t);
        if (m && m[1]) return { action: 'answer', value: m[1] };
      }
      // 整句就是一个短名字（问的就是「怎么称呼你」）：不带空格标点、不带你我
      if (/^[A-Za-z][A-Za-z'’-]{0,19}(?: [A-Za-z][A-Za-z'’-]{0,19})?$/.test(t) && !/^(?:yes|no|ok|okay|sure|thanks?|hi|hello)$/i.test(t)) return { action: 'answer', value: t };
      return /^[\p{L}\p{N}·・'’-]{1,12}$/u.test(t) && !/[我你私]/.test(t) ? { action: 'answer', value: t } : null;
    }
    // 聊聊里按实例问的两题：整句就是答案（「2015 年」也算——年份写进卡上）；反问不算
    case 'periods.gap':
    case 'people.met':
      return talk && t.length >= 2 && !/[？?]\s*$/.test(t) ? { action: 'answer', value: t } : null;
    // 一生分几章：拆得出两章才算（拆不出来交给抽取）
    case 'life.chapters':
      return talk && !/[？?]\s*$/.test(t) && splitChapters(t, { nowYear }) ? { action: 'answer', value: t } : null;
    default:
      // 聊聊里深度档 3 的三题：你自己要聊的、一次一题，整句就是答案；反问不算
      if (talk && DEEP_TARGETS.includes(item.target) && t.length >= 4 && !/[？?]\s*$/.test(t)) return { action: 'answer', value: t };
      return null;
  }
}

/** 熟悉度到哪一档起能问哪一深度（§5.2：1 事实＝初识起、2 经过＝熟悉起、3 意义＝知己起；3 只在你自己进的地方问）。 */
const DEPTH_FROM_PERCENT = Object.freeze({ 1: 0, 2: 25, 3: 60 });
/** 「聊聊」是你自己要聊的：深度档放宽一档。 */
const TALK_DEPTH_FROM_PERCENT = Object.freeze({ 1: 0, 2: 0, 3: 25 });
/** 到「懂你」（85%）以后，空界面只出有预填的题（§5.4 C：只在有高价值的推测时出；P0 用预填代）。 */
export const KNOWN_PERCENT = 85;
const DAY = 86_400_000;

const t3 = (zh, en, ja) => Object.freeze({ zh, en, ja });
const q = (o) => Object.freeze({ cells: 1, sensitive: false, ...o });

/**
 * 题库 v0。value＝价值（§5.3：出生年、长大的城最高——能让所有「大二那年」落到年份上、一生的地图从这里开始）。
 * confirm 带 {value}；open 是开放式；purpose 是用途一句（§5.1 第 6 条）。
 * topic：你这句话里提到这些就算「话题相关」；detect：模型的回复末尾问句里有这些，算它真问了这一题。
 */
export const ASK_BANK = Object.freeze([
  q({
    id: 'Q-B-01', depth: 1, target: 'basics.call_me', world: 'names', value: 2,
    confirm: t3('我以后叫你「{value}」，可以吗？', 'Should I call you {value}?', 'これからは「{value}」と呼んでいい？'),
    open: t3('你希望我怎么称呼你？', 'What would you like me to call you?', 'なんて呼べばいい？'),
    label: t3('称呼', 'Call me', '呼び方'),
    purpose: t3('以后就这么叫你', "I'll call you that from now on", 'これからそう呼ぶね'),
    topic: /称呼|名字|叫我|call me|my name|nickname|呼んで|名前/i,
    detect: /称呼|叫你|怎么叫|call you|呼んで|呼べば|呼び方/i,
  }),
  q({
    id: 'Q-B-02', depth: 1, target: 'basics.birth', world: 'birth_year', value: 5,
    confirm: t3('你是 {value} 年出生的吧？', 'You were born in {value}, right?', '{value} 年生まれだよね？'),
    open: t3('你是哪一年出生的？', 'What year were you born?', '何年生まれ？'),
    label: t3('出生', 'Born', '生まれ'),
    purpose: t3('记下来以后，时间轴上的年份就能对上', 'Once I have it, the years on your timeline line up', 'これがあると、タイムラインの年がそろう'),
    topic: /生日|出生|岁|年纪|属相|birthday|years old|\bage\b|born|誕生日|歳|生まれ/i,
    detect: /出生|哪一年生|哪年生|几几年|born|birth year|生まれ/i,
  }),
  q({
    id: 'Q-B-03', depth: 1, target: 'period.residence', world: 'home_city', value: 5,
    confirm: t3('你现在住在{value}吧？', 'You live in {value} now, right?', '今は{value}に住んでるよね？'),
    open: t3('你现在主要住在哪座城？', 'Which city do you mainly live in now?', '今はおもにどの街に住んでる？'),
    label: t3('现居', 'Lives in', '住まい'),
    purpose: t3('天气、时区和身边的事都按这座城算', 'Weather, time zone and local things go by that city', '天気や時差、身の回りのことをその街で考えられる'),
    topic: /搬家|搬到|城市|住在|住的地方|天气|move[ds]?\b|moving|\bcity\b|live in|weather|引っ越|住んで|天気/i,
    detect: /住在|住哪|哪座城|哪个城市|哪里住|live in|living in|which city|where do you live|住んで|どの街/i,
  }),
  q({
    id: 'Q-B-04', depth: 1, target: 'basics.hometown', world: null, value: 4, cells: 2,
    confirm: t3('你是在{value}长大的吧？', 'You grew up in {value}, right?', '{value}で育ったんだよね？'),
    open: t3('你在哪里出生、在哪里长大？', 'Where were you born, and where did you grow up?', 'どこで生まれて、どこで育った？'),
    label: t3('长大的地方', 'Grew up in', '育った場所'),
    purpose: t3('一生的地图从这里开始', 'Your life map starts here', '一生の地図がここから始まる'),
    topic: /老家|家乡|小时候|长大|童年|回家过年|hometown|grew up|growing up|childhood|実家|地元|子どもの頃|育った/i,
    detect: /长大|出生地|老家|家乡|grow up|grew up|hometown|born and|育っ|出身|地元/i,
  }),
  q({
    id: 'Q-B-05', depth: 1, target: 'period.stage', world: 'current_stage', value: 3,
    confirm: t3('你现在是在{value}吧？', "You're {value} these days, right?", '今は{value}だよね？'),
    open: t3('你现在主要在做什么？', 'What do you mainly do these days?', '今はおもに何をしてる？'),
    label: t3('现在在做', 'Doing now', 'いまやっていること'),
    purpose: t3('安排事情时按你现在的节奏来', 'I can plan things around where you are right now', '今のペースに合わせて予定を考えられる'),
    topic: /工作|上班|公司|辞职|创业|上学|读书|毕业|退休|\bjob\b|\bwork|office|quit|startup|school|graduat|retire|仕事|会社|学校|卒業|退職/i,
    detect: /在做什么|做什么工作|在读|上班吗|现在的阶段|what do you do|do for work|these days|studying|何をして|仕事は|学生/i,
  }),
  q({
    id: 'Q-B-06', depth: 1, target: 'basics.family', world: null, value: 3,
    confirm: t3('现在家里有{value}，对吗？', 'Right now your household is {value}, right?', '今の家族は{value}で合ってる？'),
    open: t3('现在家里有谁？', "Who's in your family now?", '今の家族は誰？'),
    label: t3('家里有谁', 'Family', '家族'),
    purpose: t3('提到他们时我知道是谁', "When you mention them, I'll know who they are", '話に出てきたとき、誰のことかわかる'),
    topic: /妈妈|爸爸|父母|母亲|父亲|家人|老婆|老公|妻子|丈夫|孩子|儿子|女儿|\bmom\b|\bdad\b|parents|family|wife|husband|\bkids?\b|son|daughter|母|父|家族|妻|夫|子ども|息子|娘/i,
    detect: /家里有|家人|family|live with|household|家族/i,
  }),
  // ── 深度档 2「一串认」（附录 B Q-P-01 / Q-P-02，11-28）：题面带上你还没认的那几段草稿（至多 5 段），一下认完；
  // 没有草稿就不出（算答过了）。只在「聊聊」和熟悉度卡出。「改」去画像 › 一生里一段段改（11-28 用户定）。
  q({
    id: 'Q-P-01', depth: 2, target: 'periods.residence', world: null, value: 4, cells: 5, list: Object.freeze({ kinds: Object.freeze(['residence']) }),
    confirm: t3('你住过这些地方，对不对？', 'Are these the places you have lived?', '住んできた場所はこれで合ってる？'),
    open: t3('你住过这些地方，对不对？', 'Are these the places you have lived?', '住んできた場所はこれで合ってる？'),
    label: t3('住过的城', 'Places you have lived', '住んできた場所'),
    purpose: t3('一生按住处分章', 'Your life can be laid out by where you lived', '住んだ場所で人生を章に分けられる'),
    topic: /搬家|搬到|住过|住在|老家|城市|lived|moved|moving|\bcity\b|引っ越|住んで|住んだ/i,
    detect: /住过|这些地方|这几座城|places you(?:'ve| have) lived|lived in these|住んできた|住んだ場所/i,
  }),
  q({
    id: 'Q-P-02', depth: 2, target: 'periods.career', world: null, value: 4, cells: 5, list: Object.freeze({ kinds: Object.freeze(['school', 'work']) }),
    confirm: t3('你上学和工作的经过是这样吗？', 'Is this how your school and work years went?', '学校と仕事の流れはこれで合ってる？'),
    open: t3('你上学和工作的经过是这样吗？', 'Is this how your school and work years went?', '学校と仕事の流れはこれで合ってる？'),
    label: t3('上学和工作', 'School and work', '学校と仕事'),
    purpose: t3('一生按阶段分章', 'Your life can be laid out by stage', '人生を段階ごとに章に分けられる'),
    topic: /上学|读书|毕业|大学|工作|上班|公司|入职|school|college|university|graduat|\bwork\b|\bjob\b|学校|大学|卒業|仕事|会社/i,
    detect: /上学和工作|这段经过|经过是这样|school and work|学校と仕事/i,
  }),
  // ── 深度档 2「按实例问」（附录 B Q-P-03 / Q-P-04，11-28）：题面按你自己的时期、人物卡现拼，题号后面带上问的是哪一个
  // （Q-P-03@2011-2013、Q-P-04@<卡 id>），账按这一个记。只在「聊聊」和熟悉度卡出；开放式，答的那句记成一条碎片 ──
  q({
    id: 'Q-P-03', depth: 2, target: 'periods.gap', world: null, value: 3, cells: 2, instance: 'gap',
    confirm: t3('{span} 这几年几乎没有留下记录。这几年你在哪里、在做什么？', 'Your records from {span} are almost empty. Where were you in those years, and what were you doing?', '{span} 年の記録はほとんどない。その頃はどこで、何をしていた？'),
    open: t3('{span} 这几年几乎没有留下记录。这几年你在哪里、在做什么？', 'Your records from {span} are almost empty. Where were you in those years, and what were you doing?', '{span} 年の記録はほとんどない。その頃はどこで、何をしていた？'),
    label: t3('空着的几年', 'Empty years', '空白の年'),
    purpose: t3('把空着的几年补上', 'So the empty years on your timeline get filled in', 'タイムラインの空いた年が埋まる'),
    topic: /那几年|那些年|那段时间|那时候|空白|those years|back then|that time|あの頃|その頃|当時/i,
    detect: /这几年|那几年|几乎没有留下|在哪里、?在做什么|those years|almost empty|where were you|その頃|記録はほとんど/i,
  }),
  q({
    id: 'Q-P-04', depth: 2, target: 'people.met', world: null, value: 2, cells: 2, instance: 'person',
    confirm: t3('你和{name}是怎么认识的？哪一年？', 'How did you and {name} meet? What year was that?', '{name}とはどうやって知り合った？何年のこと？'),
    open: t3('你和{name}是怎么认识的？哪一年？', 'How did you and {name} meet? What year was that?', '{name}とはどうやって知り合った？何年のこと？'),
    label: t3('怎么认识的', 'How you met', '出会い'),
    purpose: t3('记下你们从哪一年认识', 'So I know since when you two have known each other', 'いつからの知り合いかわかる'),
    topic: /认识|朋友|同事|同学|伙伴|met\b|meet|friend|colleague|classmate|知り合|友達|同僚|同級生/i,
    detect: /怎么认识|认识的|how did you (?:two |both )?meet|how you met|知り合った|出会っ/i,
  }),
  // ── 深度档 3（§5.2、附录 B）：只在你自己进的地方问——「聊聊」和熟悉度卡；空界面和对话里顺带问都不出。没有预填，都是开放式 ──
  q({
    id: 'Q-M-01', depth: 3, target: 'life.chapters', world: null, value: 3, cells: 2,
    confirm: t3('如果把这些年分成几章，你会怎么分、每章叫什么？', 'If you split your life so far into chapters, how would you divide it, and what would you call each one?', 'これまでの人生をいくつかの章に分けるなら、どう分けて、それぞれ何と呼ぶ？'),
    open: t3('如果把这些年分成几章，你会怎么分、每章叫什么？', 'If you split your life so far into chapters, how would you divide it, and what would you call each one?', 'これまでの人生をいくつかの章に分けるなら、どう分けて、それぞれ何と呼ぶ？'),
    label: t3('一生的几章', 'Chapters of your life', '人生の章'),
    purpose: t3('一生视图的章节用你的叫法', 'Your Lifetime view can use your own chapter names', '「一生」の章をあなたの呼び方で並べられる'),
    topic: /一生|这些年|这辈子|回顾|人生|阶段|life story|my life|looking back|chapters?|人生|振り返/i,
    detect: /分成几章|几章|每章|每一章|chapters?|章に分け|何と呼ぶ/i,
  }),
  q({
    id: 'Q-M-02', depth: 3, target: 'experience.turning_point', world: null, value: 3, cells: 2,
    confirm: t3('有没有哪一年，回头看是个转折？那一年发生了什么？', 'Was there a year that, looking back, was a turning point? What happened that year?', '振り返って、転機だった年はある？その年に何があった？'),
    open: t3('有没有哪一年，回头看是个转折？那一年发生了什么？', 'Was there a year that, looking back, was a turning point? What happened that year?', '振り返って、転機だった年はある？その年に何があった？'),
    label: t3('关键经历', 'Pivotal experiences', '転機になった経験'),
    purpose: t3('讲你的故事时有一条主线', 'So your story has a through line', 'あなたの話に一本の筋が通る'),
    topic: /转折|转变|改变了我|人生|那一年|那几年|turning point|changed my life|that year|looking back|転機|人生が変わ|あの年/i,
    detect: /转折|哪一年|turning point|which year|転機|どの年/i,
  }),
  q({
    id: 'Q-M-03', depth: 3, target: 'values.non_negotiables', world: null, value: 3,
    confirm: t3('有什么事，是你无论如何都不会做的？', "Is there anything you won't do, no matter what?", 'どんなことがあっても、絶対にしないことはある？'),
    open: t3('有什么事，是你无论如何都不会做的？', "Is there anything you won't do, no matter what?", 'どんなことがあっても、絶対にしないことはある？'),
    label: t3('底线原则', 'Non-negotiables', '譲れない一線'),
    purpose: t3('替你做安排时不碰这条线', "When I plan things for you, I won't cross that line", '予定を考えるとき、その一線は越えない'),
    topic: /原则|底线|绝不|不会做|价值观|\bprinciples?\b|never do|won'?t do|\bvalues\b|信条|絶対に|譲れない/i,
    detect: /无论如何|绝不|不会做|底线|won'?t do|never do|no matter what|絶対に|譲れない/i,
  }),
  q({
    id: 'Q-M-04', depth: 3, target: 'vision.north_star', world: null, value: 3,
    confirm: t3('五年后，你希望自己在过什么样的日子？', 'Five years from now, what kind of life do you hope to be living?', '5 年後、どんな毎日を過ごしていたい？'),
    open: t3('五年后，你希望自己在过什么样的日子？', 'Five years from now, what kind of life do you hope to be living?', '5 年後、どんな毎日を過ごしていたい？'),
    label: t3('长期愿景', 'Long-term vision', '長期のビジョン'),
    purpose: t3('目标和计划往这里排', 'Goals and plans can line up behind it', '目標や計画をそこに向けて並べられる'),
    topic: /将来|以后|五年|十年|梦想|目标|future|five years|ten years|dream|\bgoals?\b|夢|目標|将来/i,
    detect: /五年后|5 ?年后|将来|future|five years|years from now|5 年後|将来/i,
  }),
]);
const BY_ID = new Map(ASK_BANK.map((x) => [x.id, x]));
/** 题号拆成题和实例：'Q-P-04@ent_1' → { base: 'Q-P-04', ref: 'ent_1' }；普通题 ref 为 null。 */
export function splitAskId(id) {
  const s = String(id ?? '');
  const i = s.indexOf('@');
  return i < 0 ? { base: s, ref: null } : { base: s.slice(0, i), ref: s.slice(i + 1) };
}
/** 题库里的那一题（按实例问的题号带着实例也认得）。 */
export const askById = (id) => BY_ID.get(splitAskId(id).base) || null;

const hasText = (v) => typeof v === 'string' && v.trim().length > 0;
const sm = (profile) => profile?.semantic_memory || {};
const openOf = (periods, kinds) => (Array.isArray(periods) ? periods : [])
  .some((p) => p && kinds.includes(p.kind) && !p.end && hasText(p.start?.value) && p.status !== 'draft' && !String(p.id || '').startsWith('drv_'));

/** 这一题答过没有：看数据本身（基础事实、确认过的时期；旧问卷字段照认，和熟悉度的口径一致）。 */
export function isAnswered(item, profile = {}) {
  const ci = profile?.core_identity || {};
  const b = ci.basics || {};
  const periods = profile?.semantic_memory?.life?.periods || [];
  switch (item?.target) {
    case 'basics.call_me': return hasText(b.call_me);
    case 'basics.birth': return hasText(b.birth?.value);
    case 'period.residence': return openOf(periods, ['residence']) || hasText(ci.location);
    case 'basics.hometown': return hasText(b.hometown?.name) || hasText(b.birthplace?.name);
    case 'period.stage': return openOf(periods, ['stage', 'work', 'school']) || hasText(ci.profession);
    case 'basics.family': return Array.isArray(b.family) && b.family.length > 0;
    // 深度档 3：和熟悉度的核心槽位同一口径（core-slots.mjs isSlotFilled）
    case 'experience.turning_point': {
      const sm = profile?.semantic_memory || {};
      return (Array.isArray(sm.milestone_events) && sm.milestone_events.length > 0) || (Array.isArray(sm.failure_learnings) && sm.failure_learnings.length > 0);
    }
    case 'values.non_negotiables': return Array.isArray(ci.values?.non_negotiables) && ci.values.non_negotiables.length > 0;
    case 'vision.north_star': return hasText(ci.vision?.north_star) || hasText(ci.vision?.five_year);
    // 一串认：答没答过看还有没有没认的草稿（pickAsk 里没有就不出），这里不算答过
    case 'periods.residence':
    case 'periods.career': return false;
    // 按实例问的两题：答没答过按实例看（pickAsk 里找空白、找人，问答账里「答过」的不再问）
    case 'periods.gap':
    case 'people.met': return false;
    case 'life.chapters': return Array.isArray(sm(profile).life?.chapters) && sm(profile).life.chapters.length > 0;
    default: return true;
  }
}

/** 旧问卷的生日里认出年（和月）：'1990-05-12' / '1990年5月' / '1990' → '1990-05' / '1990'。认不出回 null。 */
export function birthFromLegacy(s, nowYear = new Date().getUTCFullYear()) {
  const m = /((?:19|20)\d{2})(?:\s*[-/.年]\s*(\d{1,2}))?/.exec(String(s ?? ''));
  if (!m) return null;
  const year = Number(m[1]);
  if (year < 1900 || year > nowYear) return null;
  const month = m[2] ? Number(m[2]) : 0;
  return month >= 1 && month <= 12 ? `${m[1]}-${String(month).padStart(2, '0')}` : m[1];
}

/** 推测的把握：低于这个不拿来预填（§5.7：< 0.3 问开放式）；高于 CONFIRM_P 才用「认一下」，几个候选时用「选一个」。 */
export const GUESS_MIN_P = 0.3;
const CONFIRM_P = 0.7;

/**
 * 预填：先看你自己给过、还没写进这一项的旧字段，再看推测（guesses[target]，./guess-rules.mjs deriveGuesses 的形状）。
 * 回 { value, display, from, p?, options?, choose? } 或 null。推测来的总带 options（把握够的候选，至多 3 个；
 * 画像里那一栏和答题都按它的编号认）；choose＝问的时候用「选一个」（两个以上候选、最高的不到 0.7）。
 */
const LIST_KIND_WORD = Object.freeze({
  zh: { school: '上学', work: '工作' }, en: { school: 'School', work: 'Work' }, ja: { school: '学校', work: '仕事' },
});
/**
 * 「一串认」那两题拿哪几段：还没认的草稿（status draft）里种类对得上的，按起始年排，至多 5 段。
 * 回 [{ id, kind, label, start, end, place, display }]；display 按语言写成一行（「厦门 2014–2015」「上海 2015 至今」，上学和工作前面带种类）。
 */
export function listRowsFor(item, drafts = [], lang = 'zh') {
  if (!item?.list) return [];
  const L = langOfKey(lang);
  const dash = L === 'ja' ? '〜' : '–';
  const open = (y) => (L === 'en' ? `since ${y}` : L === 'ja' ? `${y}〜` : `${y} 至今`);
  return (Array.isArray(drafts) ? drafts : [])
    .filter((d) => d && d.status === 'draft' && item.list.kinds.includes(d.kind) && hasText(d.label) && hasText(d.start?.value))
    .sort((a, b) => String(a.start.value).localeCompare(String(b.start.value)))
    .slice(0, 5)
    .map((d) => {
      const y0 = String(d.start.value).slice(0, 4);
      const span = d.end?.value ? `${y0}${dash}${String(d.end.value).slice(0, 4)}` : open(y0);
      const kind = item.list.kinds.length > 1 ? `${LIST_KIND_WORD[L][d.kind] ?? d.kind} · ` : '';
      return {
        id: d.id, kind: d.kind, label: d.label, start: d.start, end: d.end ?? null, ...(d.place ? { place: d.place } : {}),
        display: `${kind}${d.label} ${span}`,
      };
    });
}

// ── 按实例问的两题拿什么问（Q-P-03 空着的几年、Q-P-04 怎么认识的）────────────────────────────────
/** 算「这几年有着落」的时期：住处、上学、工作、阶段（伴侣、同住不算——那是和谁，不是在哪、在做什么）。 */
const COVER_KINDS = Object.freeze(['residence', 'school', 'work', 'stage']);
/** 两段之间整整空了这么多年才问；那几年碎片超过这么多条就不算「几乎没有留下记录」。 */
export const GAP_MIN_YEARS = 3;
export const GAP_MAX_RECORDS = 2;
const yearOf = (v) => { const m = /^(\d{4})/.exec(String(v ?? '')); return m ? Number(m[1]) : null; };
/**
 * 一生里空着的几段（Q-P-03）：时期（确认的和草稿）连起来，两段之间整整空了 GAP_MIN_YEARS 年以上、那几年的碎片不超过
 * GAP_MAX_RECORDS 条。最早那段之前、还开着的那段之后都不算（只问「两段之间」）。回 [{ ref: '2011-2013', from, to }]，最长的在前、一样长的近的在前。
 */
export function gapsFor({ periods = [], episodes = [], nowYear = new Date().getUTCFullYear() } = {}) {
  const spans = (Array.isArray(periods) ? periods : [])
    .filter((p) => p && COVER_KINDS.includes(p.kind))
    .map((p) => {
      const a = yearOf(p.start?.value);
      const b = p.end?.value ? yearOf(p.end.value) : nowYear;
      return a && b && b >= a ? [a, b] : null;
    })
    .filter(Boolean)
    .sort((x, y) => x[0] - y[0]);
  const merged = [];
  for (const [a, b] of spans) {
    const last = merged[merged.length - 1];
    if (last && a <= last[1] + 1) last[1] = Math.max(last[1], b);
    else merged.push([a, b]);
  }
  const recs = (Array.isArray(episodes) ? episodes : []).map((e) => {
    const a = yearOf(e?.event_time?.value);
    if (!a) return null;
    const b = yearOf(e.event_time.end?.value) ?? a;
    return [a, Math.max(a, b)];
  }).filter(Boolean);
  const out = [];
  for (let i = 0; i < merged.length - 1; i++) {
    const from = merged[i][1] + 1;
    const to = merged[i + 1][0] - 1;
    if (to - from + 1 < GAP_MIN_YEARS || to > nowYear) continue;
    if (recs.filter(([a, b]) => a <= to && b >= from).length > GAP_MAX_RECORDS) continue;
    out.push({ ref: `${from}-${to}`, from, to });
  }
  return out.sort((x, y) => (y.to - y.from) - (x.to - x.from) || y.from - x.from);
}
/** 空着的那几年按语言写：「2011–2013」「2011〜2013」。 */
export const gapSpan = (from, to, lang = 'zh') => `${from}${langOfKey(lang) === 'ja' ? '〜' : '–'}${to}`;
/** 家里人（父母、孩子、兄弟姐妹、祖辈、亲戚）：不问「怎么认识的」。配偶、伴侣照问。 */
const KIN_RE = /^(?:父亲|母亲|爸|妈|老爸|老妈|爹|娘|儿子|女儿|孩子|哥(?!们|儿们)|姐(?!妹)|弟|妹|兄(?!弟们)|爷爷|奶奶|外公|外婆|姥姥|姥爷|祖父|祖母|孙|叔|婶|阿姨|舅|姑|伯|表|堂|亲戚|家人|岳父|岳母|公公|婆婆)|\b(?:father|mother|mom|mum|dad|parents?|sons?|daughters?|child(?:ren)?|kids?|brothers?|sisters?|siblings?|grand\w*|uncles?|aunts?|cousins?|nephews?|nieces?|in-laws?|relatives?)\b|^(?:お?父|お?母|息子|娘|兄|姉|弟|妹|祖父|祖母|おじいちゃん|おばあちゃん|叔父|叔母|伯父|伯母|いとこ|親戚|義父|義母)/i;
/**
 * 还不知道从哪年认识的人（Q-P-04）：人物卡上没有「从哪天起」、关系也没有起点；不让 AI 提起的、家里人不问。
 * 按提到的次数排（多的在前）。回 [{ ref, id, name, relation }]。
 */
export function peopleFor(entities = []) {
  return (Array.isArray(entities) ? entities : [])
    .filter((e) => e && e.entity_type === 'person' && e.ai_excluded !== true && hasText(e.name)
      && !e.span?.from && !(Array.isArray(e.relations) && e.relations.length)
      && !KIN_RE.test(String(e.relation || e.role || '').trim()))
    .sort((a, b) => (b.interaction_count || 0) - (a.interaction_count || 0) || String(b.updated_at || '').localeCompare(String(a.updated_at || '')))
    .map((e) => ({ ref: e.id, id: e.id, name: e.name.trim().slice(0, 30), relation: hasText(e.relation || e.role) ? String(e.relation || e.role).trim().slice(0, 30) : null }));
}
/** 这一题拿哪几个实例：gap＝空着的几段，person＝还不知道从哪年认识的人。deep＝{ gaps, people }（asks.service 现算）。 */
const instancesOf = (item, deep) => (item?.instance === 'gap' ? deep?.gaps : item?.instance === 'person' ? deep?.people : null) || [];
/** 实例填进题面的那几个字。 */
function instanceVars(item, x, lang) {
  if (item.instance === 'gap') return { span: gapSpan(x.from, x.to, lang) };
  // 中日文里欧文名字前后留半角空格：「你和 Mia 是怎么认识的」「Mia とは」
  if (item.instance === 'person') return { name: langOfKey(lang) === 'en' ? x.name : `${/^[A-Za-z0-9]/.test(x.name) ? ' ' : ''}${x.name}${/[A-Za-z0-9]$/.test(x.name) ? ' ' : ''}` };
  return {};
}
/** 题号带着实例时找回那个实例（问过以后再渲染卡、答题时用）：空白按年份认，人按卡 id 认。认不出回 null。 */
export function instanceFor(item, ref, deep = null) {
  if (!item?.instance || !ref) return null;
  if (item.instance === 'gap') {
    const m = /^(\d{4})-(\d{4})$/.exec(String(ref));
    if (!m || Number(m[1]) > Number(m[2])) return null;
    return { ref: String(ref), from: Number(m[1]), to: Number(m[2]) };
  }
  return (deep?.people || []).find((x) => x.ref === String(ref)) || null;
}

// ── Q-M-01 一生分几章：按规则把你的回答拆成章名（11-28 用户定「拆成章名、存下、显示在一生视图上」）──────────
const CHAPTER_MAX = 8;
const CHAPTER_NAME_MAX = 24;
/** 开头的编号：「第一章」「一、」「1.」「(2)」「①」「Chapter 3:」「第3章」。 */
const CHAPTER_ENUM_RE = /(?:第\s*[一二三四五六七八九十\d]+\s*[章部段]\s*[:：,，、.]?|(?<![\d\p{L}])[一二三四五六七八九十]+\s*[、.．]|(?<![\d\p{L}])\d{1,2}\s*[.．、)）]|[(（]\s*\d{1,2}\s*[)）]|[①-⑩]|\bchapter\s+(?:\d+|one|two|three|four|five|six|seven)\b\s*[:：.,-]?)/giu;
/** 去掉一章前后的套话：「叫」「叫做」「是」「called」「算一章」「是一章」，和引号。 */
function cleanChapter(raw) {
  let t = String(raw ?? '').trim();
  t = t.replace(/^(?:然后是?|接着是?|再然后|之后是?|后来是?|最后是?|再到|再就是|还有|以及|and then|then|and|finally|lastly|最後に|それから|次に)\s*/i, '');
  t = t.replace(/^(?:叫做?|名叫|就叫|是|算是|called|named|is|was|は)\s*/i, '');
  t = t.replace(/(?:算(?:是)?一章|是一章|一章|这一章|那一章|吧|啊|呢)\s*$/u, '');
  t = t.replace(/^[「『“"'‘《【\[(（\s]+|[」』”"'’》】\])）\s.。,，、;；!！]+$/gu, '').trim();
  return t;
}
/**
 * 拆章：先去掉「我会分成三章：」这样的开场（冒号后面有分隔符才认），把编号换成分隔，再按换行、分号、逗号、顿号、「、然后、」切；
 * 每章名字后面（或括号里）的年份段认成起止（「求学（2000–2010）」「北漂 2010 到 2016」「现在 2016 至今」）。
 * 两章起才算拆出来，至多 8 章，名字至多 24 字；拆不出来回 null。回 [{ name, from?, to? }]（from / to 是四位年份，to 可以是 null＝至今）。
 */
export function splitChapters(text, { nowYear = new Date().getUTCFullYear() } = {}) {
  let t = String(text ?? '').replace(/\r/g, '').trim();
  if (!t || t.length > 600) return null;
  // 开场：「分三章：」「I'd split it into three: 」——冒号后面还要能切开才把前面丢掉
  const colon = /^[^\n:：]{0,40}[:：]\s*/.exec(t);
  if (colon && /[\n,，、;；]|\d\s*[.)）]/.test(t.slice(colon[0].length))) t = t.slice(colon[0].length);
  t = t.replace(CHAPTER_ENUM_RE, '\n');
  const pieces = t.split(/\n+|[;；。]|[,，、](?![^（(]*[)）])|\s+(?:然后|接着|再到|之后|后来|最后|and then|then|finally)\s+|\s*(?:→|->|—>|=>|>)\s*/i)
    .map((x) => x.trim()).filter(Boolean);
  const out = [];
  const seen = new Set();
  for (const piece of pieces) {
    let from = null; let to;
    let name = piece;
    const range = /[（(]?\s*((?:19|20)\d{2})\s*(?:年)?\s*(?:[-–—~〜～]|到|至|to|until)\s*((?:19|20)\d{2}|至今|现在|今|now|present|today|いま|現在)?\s*(?:年)?\s*[)）]?/i.exec(name);
    if (range) {
      const a = Number(range[1]);
      const b = range[2] && /^\d{4}$/.test(range[2]) ? Number(range[2]) : null;
      if (a >= 1900 && a <= nowYear && (b == null || (b >= a && b <= nowYear))) { from = String(a); to = b == null ? null : String(b); }
      name = (name.slice(0, range.index) + name.slice(range.index + range[0].length)).trim();
    }
    name = cleanChapter(name);
    if (!name || name.length > CHAPTER_NAME_MAX || /[?？]$/.test(name)) continue;
    const key = name.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    out.push({ name, ...(from ? { from, to } : {}) });
    if (out.length >= CHAPTER_MAX) break;
  }
  return out.length >= 2 ? out : null;
}
/** 几章按语言接成一行（回执、画像里用）：「求学 · 北漂 · 安家」。 */
export const chaptersDisplay = (chapters) => (Array.isArray(chapters) ? chapters.map((c) => c?.name).filter(hasText).join(' · ') : '');

export function prefillFor(item, profile = {}, { nowYear, guesses = null, drafts = null, lang = 'zh' } = {}) {
  // 「一串认」：预填就是那几段草稿；没有就不出这一题
  if (item?.list) {
    const rows = listRowsFor(item, drafts || [], lang);
    return rows.length ? { value: rows.map(({ display, ...r }) => r), display: rows.map((r) => r.display), from: 'drafts', list: true } : null;
  }
  const ci = profile?.core_identity || {};
  if (item?.target === 'basics.call_me' && hasText(ci.name)) {
    const v = ci.name.trim().slice(0, 30);
    return { value: v, display: v, from: 'profile.name' };
  }
  if (item?.target === 'basics.birth' && hasText(ci.birthday)) {
    const v = birthFromLegacy(ci.birthday, nowYear);
    if (v) return { value: v, display: v.slice(0, 4), from: 'profile.birthday' };
  }
  const g = guesses?.[item?.target];
  const opts = (g?.options || []).filter((o) => o && o.value != null && o.p >= GUESS_MIN_P);
  if (!opts.length) return null;
  const top = opts[0];
  return {
    value: top.value, display: top.display, from: 'guess', p: top.p,
    options: opts.slice(0, 3).map((o) => ({ value: o.value, display: o.display, p: o.p })),
    choose: opts.length > 1 && top.p < CONFIRM_P,
  };
}

const fill = (tpl, vars) => String(tpl).replace(/\{(\w+)\}/g, (_, k) => (vars[k] ?? ''));
export const langOfKey = (lang) => (lang === 'en' || lang === 'ja' ? lang : 'zh');
/**
 * 家里有谁这种一串名字的：按语言接起来。一项可以是 { name, relation }——中日文写「Mei（妻子）」，英文写「Mei (wife)」。
 */
const personDisplay = (x, L) => (x && typeof x === 'object'
  ? (x.relation ? (L === 'en' ? `${x.name} (${x.relation})` : `${x.name}（${x.relation}）`) : String(x.name ?? ''))
  : String(x ?? ''));
export const joinDisplay = (d, L) => (Array.isArray(d) ? d.map((x) => personDisplay(x, L)).join(L === 'en' ? ', ' : '、') : personDisplay(d, L));

/** 一题在某语言下的样子（§5.7 问法：有预填＝认一下，没有＝开放）。 */
export function renderAsk(item, { prefill = null, lang = 'zh', inst = null } = {}) {
  const L = langOfKey(lang);
  // 按实例问的（Q-P-03 / Q-P-04）：题号带上实例，题面按实例现拼；开放式
  if (item.instance && inst) {
    return {
      id: `${item.id}@${inst.ref}`, depth: item.depth, target: item.target, world: item.world, cells: item.cells, form: 'open',
      text: fill(item.open[L], instanceVars(item, inst, L)).trim(), purpose: item.purpose[L], label: item.label[L],
    };
  }
  // 一串认（Q-P-01 / Q-P-02）：题目照写，下面列这几段（只给显示字，认哪几段由服务端按当时的草稿算）
  if (item.list && prefill?.list) {
    return {
      id: item.id, depth: item.depth, target: item.target, world: item.world, cells: item.cells, form: 'list',
      text: item.confirm[L], purpose: item.purpose[L], label: item.label[L],
      prefill: { display: prefill.display.join(L === 'en' ? ', ' : '、'), from: 'drafts' },
      list: prefill.display.map((d) => ({ display: d })),
    };
  }
  const form = !prefill ? 'open' : prefill.choose ? 'choose' : 'confirm';
  const display = prefill ? joinDisplay(prefill.display, L) : '';
  return {
    id: item.id, depth: item.depth, target: item.target, world: item.world, cells: item.cells, form,
    // 选一个：题目用开放式的问法，候选另给（客户端画成几个按钮，再加「都不是」）
    text: form === 'confirm' ? fill(item.confirm[L], { value: display }) : item.open[L],
    purpose: item.purpose[L],
    // 写进一生的那一题（一生分几章）：回执要这一项的名字（「记到了：一生 · 一生的几章 …」）
    ...(item.target === 'life.chapters' ? { label: item.label[L] } : {}),
    ...(prefill ? { prefill: { value: prefill.value, display, from: prefill.from, ...(prefill.p != null ? { p: prefill.p } : {}) } } : {}),
    ...(form === 'choose' ? { options: prefill.options.map((o) => ({ value: o.value, display: joinDisplay(o.display, L) })) } : {}),
  };
}

// ── 问答账 ────────────────────────────────────────────────────────────────────
// settings.memory_asks＝{ v: 1, entries: [{ q, at, where, result, conv? }], totals: { [q]: { skipped, denied, last_skip_at, last_denied_at } } }
// entries 只留 30 天、至多 200 条（§3：30 天以上的只留计数）；跳过和「不对」另记在 totals，过了 30 天退让照样算得出。

export function readLedger(raw) {
  const r = raw && typeof raw === 'object' ? raw : {};
  return {
    v: 1,
    entries: Array.isArray(r.entries) ? r.entries.filter((e) => e && typeof e.q === 'string' && typeof e.at === 'string') : [],
    totals: r.totals && typeof r.totals === 'object' ? r.totals : {},
    // 见过的头几段对话（只记前三段的 id，判「头三段对话什么都不问」）
    seen: Array.isArray(r.seen) ? r.seen.map(String).slice(0, ASK_LIMITS.first_conversations) : [],
    // 「聊聊」这一段（§5.4 F）：{ conv, started_at, at＝最近一次动静, n＝问了几题, done? }；同一时刻只有一段
    talk: r.talk && typeof r.talk === 'object' && typeof r.talk.conv === 'string' && typeof r.talk.at === 'string' ? r.talk : null,
    // 按实例问的题答过哪几个（{ 'Q-P-03@2011-2013': at }）：不随 30 天的流水过期，答过的这一个不再问
    answered: r.answered && typeof r.answered === 'object' && !Array.isArray(r.answered) ? r.answered : {},
  };
}
/** 按实例问的题，「答过」一栏至多留这么多个（旧的先丢）。 */
const ANSWERED_MAX = 200;

/** 记下见过的这段对话（只到前三段为止，之后不再写）。回新的账；不用改回 null。 */
export function markSeen(raw, conv) {
  const led = readLedger(raw);
  if (!conv || led.seen.length >= ASK_LIMITS.first_conversations || led.seen.includes(String(conv))) return null;
  const { answered, ...rest } = led;
  return { ...rest, ...(Object.keys(answered).length ? { answered } : {}), seen: [...led.seen, String(conv)] };
}

/** 对话里一题问过以后，哪几种结果算收了尾：接了话 / 没接话（下一句话），或者在回复下面那张小卡上答了（认 · 填 · 不对 · 跳过）。 */
const CHAT_ASK_CLOSED = ['replied', 'ignored', 'confirmed', 'answered', 'denied', 'skipped'];

/**
 * 这段对话里上一轮问的那一题还在等你接话吗：同一段对话里最近一笔对话的账是 asked、后面没有收尾的那一笔。回那一笔或 null。
 * 卡上答过的也算收尾——不然你点了「跳过」再随便说一句，又会多记一笔「没接话」，连着三次就停 14 天。
 */
export function pendingChatAsk(raw, conv) {
  if (!conv) return null;
  const mine = readLedger(raw).entries.filter((e) => CHAT_WHERES.includes(e.where) && e.conv === String(conv) && (e.result === 'asked' || CHAT_ASK_CLOSED.includes(e.result)));
  const last = mine[mine.length - 1];
  return last && last.result === 'asked' ? last : null;
}

/** 连续三次顺带一问都没接话：最后那次起 14 天里对话里不再问（§5.5）。 */
export function ignoredStreakActive(raw, now = new Date()) {
  const outcomes = readLedger(raw).entries.filter((e) => e.where === 'chat' && (e.result === 'replied' || e.result === 'ignored'));
  const tail = outcomes.slice(-ASK_LIMITS.ignored_streak);
  if (tail.length < ASK_LIMITS.ignored_streak || !tail.every((e) => e.result === 'ignored')) return false;
  return now.getTime() - Date.parse(tail[tail.length - 1].at) < ASK_LIMITS.ignored_pause_days * DAY;
}

/** 记一笔，回新的账（不改入参）。 */
export function appendLedger(raw, { q, where, result, conv = null, by = null }, now = new Date()) {
  const led = readLedger(raw);
  const at = now.toISOString();
  const cutoff = now.getTime() - ASK_LIMITS.keep_days * DAY;
  const entries = [...led.entries.filter((e) => Date.parse(e.at) >= cutoff), { q, at, where, result, ...(conv ? { conv: String(conv).slice(0, 80) } : {}), ...(by ? { by } : {}) }]
    .slice(-ASK_LIMITS.entries_max);
  const totals = { ...led.totals };
  if (result === 'skipped' || result === 'denied') {
    const cur = { skipped: 0, denied: 0, ...(totals[q] || {}) };
    if (result === 'skipped') { cur.skipped += 1; cur.last_skip_at = at; }
    else { cur.denied += 1; cur.last_denied_at = at; }
    totals[q] = cur;
  }
  let answered = led.answered;
  if ((result === 'answered' || result === 'confirmed') && splitAskId(q).ref) {
    answered = Object.fromEntries([...Object.entries({ ...led.answered, [q]: at })].sort((a, b) => String(a[1]).localeCompare(String(b[1]))).slice(-ANSWERED_MAX));
  }
  // 头三段对话、聊聊、按实例答过的没记过就不落这几个键（账的形状和以前一样）
  return { v: 1, entries, totals, ...(led.seen.length ? { seen: led.seen } : {}), ...(led.talk ? { talk: led.talk } : {}), ...(Object.keys(answered).length ? { answered } : {}) };
}

// ── 「聊聊」一段（§5.4 F）────────────────────────────────────────────────────
/** 这段对话里还在进行的「聊聊」（没收尾、最近一次动静在 talk_idle_hours 小时内）；没有回 null。 */
export function activeTalk(raw, conv, now = new Date()) {
  const t = readLedger(raw).talk;
  if (!t || !conv || t.conv !== String(conv) || t.done) return null;
  return now.getTime() - Date.parse(t.at) < ASK_LIMITS.talk_idle_hours * 3_600_000 ? t : null;
}
/** 开一段（同一时刻只有一段：新开的盖掉旧的）。回新的账。 */
export function startTalk(raw, conv, now = new Date()) {
  const led = readLedger(raw);
  const at = now.toISOString();
  return { ...appendLedgerShape(led), talk: { conv: String(conv).slice(0, 80), started_at: at, at, n: 0 } };
}
/** 问了一题：n + 1。 */
export function bumpTalk(raw, now = new Date()) {
  const led = readLedger(raw);
  if (!led.talk) return appendLedgerShape(led);
  return { ...appendLedgerShape(led), talk: { ...led.talk, at: now.toISOString(), n: (Number(led.talk.n) || 0) + 1 } };
}
/** 收尾。 */
export function endTalk(raw, now = new Date()) {
  const led = readLedger(raw);
  if (!led.talk) return appendLedgerShape(led);
  return { ...appendLedgerShape(led), talk: { ...led.talk, at: now.toISOString(), done: now.toISOString() } };
}
/** 这一段里问过的题（按先后、不重复）。 */
export function talkAskedIds(raw, conv) {
  const led = readLedger(raw);
  const since = led.talk && led.talk.conv === String(conv) ? Date.parse(led.talk.started_at || led.talk.at) : Infinity;
  const ids = led.entries.filter((e) => e.where === 'talk' && e.result === 'asked' && e.conv === String(conv) && Date.parse(e.at) >= since).map((e) => e.q);
  return [...new Set(ids)];
}
function appendLedgerShape(led) {
  return { v: 1, entries: led.entries, totals: led.totals, ...(led.seen.length ? { seen: led.seen } : {}), ...(led.talk ? { talk: led.talk } : {}), ...(Object.keys(led.answered).length ? { answered: led.answered } : {}) };
}

/**
 * 这一项现在记成什么（回执用：§5.4 F「列出记下了什么」）；还没记下回 null。
 * 按实例问的题要带上题号（id，带实例）和账（ledger）：答过的空白回那几年，答过的人回名字和认识的那年（entities 里找）。
 */
export function answeredValue(item, profile = {}, lang = 'zh', { id = null, ledger = null, entities = null } = {}) {
  const L = langOfKey(lang);
  const ci = profile?.core_identity || {};
  const b = ci.basics || {};
  const sm = profile?.semantic_memory || {};
  const openPeriod = (kinds) => (Array.isArray(sm.life?.periods) ? sm.life.periods : [])
    .filter((p) => p && kinds.includes(p.kind) && !p.end && p.status !== 'draft' && !String(p.id || '').startsWith('drv_'))
    .map((p) => p.label || p.place?.name).find(hasText) || null;
  const last = (arr) => (Array.isArray(arr) && arr.length ? arr[arr.length - 1] : null);
  const cut = (v) => (hasText(v) ? (v.length > 60 ? `${v.slice(0, 59)}…` : v) : null);
  switch (item?.target) {
    case 'basics.call_me': return cut(b.call_me);
    case 'basics.birth': return cut(b.birth?.value);
    case 'period.residence': return cut(openPeriod(['residence']) || ci.location);
    case 'basics.hometown': return cut(b.hometown?.name || b.birthplace?.name);
    case 'period.stage': return cut(openPeriod(['stage', 'work', 'school']) || ci.profession);
    case 'basics.family': return Array.isArray(b.family) && b.family.length ? cut(joinDisplay(b.family.map((x) => ({ name: x.name, relation: x.relation })), L)) : null;
    case 'experience.turning_point': { const e = last(sm.milestone_events); return cut(typeof e === 'string' ? e : e?.event); }
    case 'values.non_negotiables': { const v = last(ci.values?.non_negotiables); return cut(typeof v === 'string' ? v : v?.text); }
    case 'vision.north_star': return cut(ci.vision?.north_star || ci.vision?.five_year);
    // 一串认：现在认过的那几段（名字接起来）
    case 'periods.gap':
    case 'people.met': {
      const full = id && splitAskId(id).ref ? String(id) : null;
      if (!full || !readLedger(ledger).answered[full]) return null;
      const ref = splitAskId(full).ref;
      if (item.target === 'periods.gap') { const g = instanceFor(item, ref); return g ? gapSpan(g.from, g.to, L) : null; }
      const card = (Array.isArray(entities) ? entities : []).find((e) => e?.id === ref);
      return card?.name ? cut(card.span?.from ? `${card.name} · ${card.span.from}` : card.name) : null;
    }
    case 'life.chapters': return cut(chaptersDisplay(sm.life?.chapters)) || null;
    case 'periods.residence':
    case 'periods.career': {
      const kinds = item.list?.kinds || [];
      const names = (Array.isArray(sm.life?.periods) ? sm.life.periods : []).filter((p) => p && kinds.includes(p.kind) && p.status !== 'draft' && !String(p.id || '').startsWith('drv_')).map((p) => p.label).filter(hasText);
      return names.length ? cut(names.join(L === 'en' ? ', ' : '、')) : null;
    }
    default: return null;
  }
}

/** 这一题（或图鉴补缺的那一格）最近 days 天里在对话里真问过没有。 */
export function askedWithin(raw, q, days, now = new Date()) {
  return readLedger(raw).entries.some((e) => e.q === q && e.result === 'asked' && now.getTime() - Date.parse(e.at) < days * DAY);
}

/** 账号时区里的日期（YYYY-MM-DD）。tz 不合法时按 UTC。 */
export function localDay(tz, at = new Date()) {
  try {
    return new Intl.DateTimeFormat('en-CA', { timeZone: tz || 'UTC', year: 'numeric', month: '2-digit', day: '2-digit' }).format(at);
  } catch {
    return at.toISOString().slice(0, 10);
  }
}

/** 对话里顺带一问还有没有额度（§5.5）：每段 ≤ 1、每天 ≤ 1（账号时区）、每周 ≤ 3。只数 asked。 */
export function chatQuotaLeft(raw, { conv = null, tz = 'UTC', now = new Date() } = {}) {
  const asked = readLedger(raw).entries.filter((e) => e.where === 'chat' && e.result === 'asked');
  const today = localDay(tz, now);
  if (asked.filter((e) => localDay(tz, new Date(e.at)) === today).length >= ASK_LIMITS.chat_per_day) return false;
  if (asked.filter((e) => now.getTime() - Date.parse(e.at) < 7 * DAY).length >= ASK_LIMITS.chat_per_week) return false;
  if (conv && asked.filter((e) => e.conv === String(conv)).length >= ASK_LIMITS.chat_per_conversation) return false;
  return true;
}

/** 这一题此刻被退让压住了没有；没压住回乘数（跳过一次减半）。 */
function backOff(item, led, where, now) {
  const tot = led.totals[item.id] || {};
  if (where !== 'chat' && led.entries.some((e) => e.q === item.id && (e.result === 'skipped' || e.result === 'denied') && now.getTime() - Date.parse(e.at) < 3 * DAY)) return 0;
  if ((tot.skipped || 0) >= ASK_LIMITS.skips_to_back_off) {
    const days = ASK_LIMITS.back_off_days[where] ?? 30;
    if (now.getTime() - Date.parse(tot.last_skip_at || 0) < days * DAY) return 0;
  }
  let k = (tot.skipped || 0) >= 1 ? 0.5 : 1;
  // 最近三天里问过（对话里真问了、或空界面 / 熟悉度卡上跳过）还没答：再减半，不连着几天换着地方问同一题
  const recent = led.entries.some((e) => e.q === item.id && now.getTime() - Date.parse(e.at) < 3 * DAY && (e.result === 'asked' || e.result === 'skipped'));
  if (recent) k *= 0.5;
  return k;
}

/** 预填被你说过「不对」：180 天里不再拿它来问（改问开放式）。led 可以是读过的账，也可以是原样的 settings.memory_asks。 */
export function prefillDenied(item, ledOrRaw, now = new Date()) {
  const led = ledOrRaw && Array.isArray(ledOrRaw.entries) && ledOrRaw.totals ? ledOrRaw : readLedger(ledOrRaw);
  const at = led.totals[item.id]?.last_denied_at;
  return Boolean(at) && now.getTime() - Date.parse(at) < ASK_LIMITS.deny_days * DAY;
}

/**
 * 挑一题（§5.3）。回 renderAsk 的形状 + score，没有合适的回 null。
 * @param {object} o
 * @param {object} o.profile   画像（core_identity / semantic_memory.life.periods）
 * @param {object} o.ledger    settings.memory_asks
 * @param {number} o.percent   熟悉度（核心槽位百分比）
 * @param {'chat'|'empty'|'card'} o.where
 * @param {string} [o.topic]   你这一句话（对话里用；看话题相关）
 * @param {string} [o.lang]
 * @param {Date}   [o.now]
 * @param {string[]} [o.exclude] 这些题号不出（同一张界面上已经摆着的）
 */
export function pickAsk({ profile = {}, ledger = null, percent = 0, where = 'empty', topic = '', lang = 'zh', now = new Date(), exclude = [], guesses = null, drafts = null, deep = null, focus = null } = {}) {
  const led = readLedger(ledger);
  const nowYear = now.getUTCFullYear();
  // 排除按题算：按实例问的题问过一个实例，这一段里就不再问它的别的实例
  const skip = new Set((exclude || []).map((x) => splitAskId(x).base));
  // focus：只出这一题（带实例的题号只出那一个实例）——熟悉度卡上点了「2003–2006 年空着」进来的聊聊，第一题问的就是那一段
  const only = focus ? splitAskId(focus) : null;
  let best = null;
  for (const item of ASK_BANK) {
    if (skip.has(item.id)) continue;
    if (only && item.id !== only.base) continue;
    if (percent < ((where === 'talk' ? TALK_DEPTH_FROM_PERCENT : DEPTH_FROM_PERCENT)[item.depth] ?? 100)) continue;
    // 深度档 3 只在你自己进的地方问（§5.2）：聊聊、熟悉度卡；对话里顺带问、空界面都不出
    if (item.depth >= 3 && (where === 'chat' || where === 'empty')) continue;
    // 一串认的两题：只在聊聊和熟悉度卡出（11-28）；说过不对的 180 天不再问；没有还没认的草稿就不出
    if (item.list && where !== 'talk' && where !== 'card') continue;
    if (item.list && prefillDenied(item, led, now)) continue;
    // 按实例问的两题（Q-P-03 / Q-P-04）：同样只在聊聊和熟悉度卡出；挑第一个没答过、没被退让压住的实例
    if (item.instance) {
      if (where !== 'talk' && where !== 'card') continue;
      const inst = pickInstance(item, deep, led, where, now, only?.ref ?? null);
      if (!inst) continue;
      const timing = topic && item.topic.test(String(topic)) ? 2 : 1;
      const score = item.value * (item.cells > 1 ? 0.5 : 0.7) * timing * inst.k;
      if (!best || score > best.score) best = { item, prefill: null, inst: inst.x, score };
      continue;
    }
    if (isAnswered(item, profile)) continue;
    const k = backOff(item, led, where, now);
    if (!k) continue;
    const prefill = prefillDenied(item, led, now) ? null : prefillFor(item, profile, { nowYear, guesses, drafts, lang });
    if (item.list && !prefill) continue;
    if (where === 'empty' && percent >= KNOWN_PERCENT && !prefill) continue;
    // 好答（§0 第 6 条：能点一下就认的题先问，要想一想的后问）：认一下 2、选一个 1.2、开放一格 0.7、两格 0.5
    const easy = !prefill ? (item.cells > 1 ? 0.5 : 0.7) : prefill.list ? 1.5 : prefill.choose ? 1.2 : 2;
    const timing = topic && item.topic.test(String(topic)) ? 2 : 1;
    const score = item.value * easy * timing * k;
    if (!best || score > best.score) best = { item, prefill, score };
  }
  if (!best) return null;
  return { ...renderAsk(best.item, { prefill: best.prefill, lang, inst: best.inst }), score: Math.round(best.score * 100) / 100 };
}

/**
 * 按实例问的题挑哪一个：按 instancesOf 的先后，跳过答过的、被跳过 / 说不对压住的（退让按「题号@实例」算）。回 { id, x, k } 或 null。
 * ref 给了就只看那一个实例。
 */
function pickInstance(item, deep, led, where, now, ref = null) {
  for (const x of instancesOf(item, deep)) {
    if (ref && x.ref !== ref) continue;
    const id = `${item.id}@${x.ref}`;
    if (led.answered[id]) continue;
    if (prefillDenied({ id }, led, now)) continue;
    const k = backOff({ id }, led, where, now);
    if (k) return { id, x, k };
  }
  return null;
}

/**
 * 熟悉度卡到「懂你」以后的下一步（§6 第 4 条）：一生里最该补的那一段空白——和聊聊里 Q-P-03 挑实例同一个判法
 *（空得最久的在前、一样长的近的在前；答过、刚跳过、说过不对的那一段不出）。「懂你」以下回 null（卡上照旧是「再补 n 项」）。
 * deep 是 asks.service 现算的 { gaps, people }。回 { from, to } 或 null。
 */
export function lifeGapNext({ deep = null, ledger = null, percent = 0, now = new Date() } = {}) {
  if (!(percent >= KNOWN_PERCENT)) return null;
  const item = BY_ID.get('Q-P-03');
  if (!item) return null;
  const inst = pickInstance(item, deep, readLedger(ledger), 'card', now);
  return inst ? { from: inst.x.from, to: inst.x.to } : null;
}

/**
 * 模型这一轮真问了这一题没有（§5.5 第 3 条：模型真的问了才算用掉当天这一次）。
 * 看回复的最后 300 个字符里以问号收尾的句子，有这一题的关键词才算。拿不准就当没问——下次还能再给它。
 */
const tailQuestions = (text) => String(text ?? '').slice(-300).split(/(?<=[?？])/).filter((s) => /[?？]\s*$/.test(s));
export function askedInReply(item, text) {
  return tailQuestions(text).some((s) => item.detect.test(s));
}

/** 图鉴补缺那一路（题号 entity:…）：回复末尾的问句里提到了那张卡的名字，算问了。 */
export function askedAboutName(name, text) {
  const n = String(name ?? '').trim().toLowerCase();
  return n.length > 0 && tailQuestions(text).some((s) => s.toLowerCase().includes(n));
}

// ── 给模型的那两段（新组合根的上下文块与旧 conversation.service 的 buildSystemBlocks 共用同一段话）──────────────
/** 你说了「别问了」（§5.5 退让最后一条）：这一轮先答应、说怎么再打开；回合后关掉「对话里顺带问我」。 */
export function askStopSectionText() {
  return [
    '## 不再顺带问（这一轮）',
    '用户刚说不要再顺带问关于自己的问题了。先简短答应一句（比如「好，不再问了」），再告诉用户想重新打开可以去 设置 › 隐私 › 对话里顺带问我。这一轮不要问任何关于用户的问题，然后照常接着回应用户这句话。',
  ].join('\n');
}

/**
 * 每日一问升级成「顺带一问」（MEMORY_UNDERSTANDING_LOOP_2026-11 §5.5，开关 MEMORY_ASK_V2）：服务端按规则挑好一题，模型只决定问不问、怎么说顺。
 * ask＝题库里的一题（text、purpose、form）或图鉴补缺（label、hint）。问了没有由回合后看回复末尾的问句判（ask-bank.mjs askedInReply）。
 */
/**
 * 预填怎么问（顺带一问和聊聊共用）：旧字段是用户自己给过的；推测是从用户说过的话里拼出来的，只能当猜测问，不能当事实说（§4.4、§5.7）。
 * basis：推测用到的背景常识（学制，asks.service guessBasis）——问的时候要说出来（§4.7「问法里用到时要说出来」）。只进给模型的这一段，不进卡。
 */
function prefillNote(ask, basis = '') {
  const guessed = ask.prefill?.from === 'guess';
  const why = guessed && basis ? `；依据：${basis}。问的时候把这条依据说出来（先说那里一般几岁上学，再问是不是那一年生的），别说成知道的事` : '';
  return prefillForm(ask, guessed) + why;
}
function prefillForm(ask, guessed) {
  if (ask.form === 'list') return `——这几段是从用户说过的话里整理出来的草稿：${(ask.list || []).map((x) => x.display).join('、')}。念给用户听、请他一次认；有不对的，回复下面的卡上能去画像 › 一生里改`;
  return ask.form === 'confirm'
    ? (guessed ? '——这是从用户说过的话里推测的，问的时候当成猜测（用「…吧？」），不要当成知道的事说' : '——这是用户以前给过的，只请用户认一下')
    : ask.form === 'choose' && ask.options?.length
      ? `——可以带上这几个推测的选项让用户挑：${ask.options.map((o) => o.display).join(' · ')}（都不是也行）`
      : '';
}

export function askSectionText(ask, { basis = '' } = {}) {
  const what = ask.text ? `「${ask.text}」` : `${ask.label}（${ask.hint}）`;
  const confirm = prefillNote(ask, basis);
  const purpose = ask.purpose ? `可以带上一句用途：${ask.purpose}。` : '';
  return [
    '## 可以顺带问的一题（非必须）',
    `只在这一轮是闲聊、或用户在讲自己的事，并且你已经把用户这一句完整答完时，才在回复最后用一句话顺带问：${what}${confirm}。可以换成自然的说法，一次只问这一件；${purpose}`,
    '这些时候不要问：用户在办事或在等你做完一件事、这一轮你调了工具、用户情绪低落、用户刚纠正过你。不问就当没有这一段。用户不接就放下，不追问。',
  ].join('\n');
}

/** 这一句打字答下了上一轮那一题（§5.5 第 4 条）：告诉模型记下了哪一项，别再问、别复述。 */
export function notedSectionText(noted) {
  return [
    '## 刚记下的一项',
    `用户这一句答了上一轮问的那一题，已经按他说的记进画像：${noted.label}＝${noted.value}。不要再问这一项，也不用复述或确认；想的话顺口一句「记下了」就够。`,
  ].join('\n');
}

// ── 「聊聊」一段（§5.4 F）给模型的几段话：服务端挑题、管第几题和收尾，模型只负责接住你的话、把题问顺 ─────────────
/** 这一轮问哪一题。k＝第几题，start＝这一段刚开头。 */
export function talkSectionText(ask, { k = 1, max = ASK_LIMITS.talk_max, start = false, prev = null, basis = '' } = {}) {
  const purpose = ask.purpose ? `问完可以带一句用途：${ask.purpose}。` : '';
  // prev：上一题在回复下面的卡上答了 / 跳过了（asks.service cardAnswered）——这一句多半只是「下一题」，没有要接住的话
  const opening = start
    ? '用户想让你多了解他一些。先用一句话答应（比如「好，我们一次聊一件」），告诉他随时说「先到这」就停，然后问下面这一题。'
    : prev && prev.value
      ? `上一题用户已经在卡上答了（记下了：${prev.label}＝${prev.value}），不用再提它，也别说「先放一边」；直接问下面这一题。`
      : prev
        ? '上一题用户在卡上跳过了，不提它，也别追问；直接问下面这一题。'
        : '先用一两句接住用户刚才说的（不评价、不追问细节；他没答这一题也没关系），然后问下面这一题。';
  return [
    `## 聊聊（用户自己要聊的，这一轮问第 ${k} 题，至多 ${max} 题）`,
    opening,
    `这一轮的题：「${ask.text}」${prefillNote(ask, basis)}。可以换成自然的说法；${purpose}`,
    '规矩：一次只问这一题，放在回复最后；问场景和事实（哪一年、在哪、和谁），不问感受；用户不想答就跳过，不劝；不要一次列几道题，也不要说「为了更好地了解你」这类话。这一轮不要调工具。',
  ].join('\n');
}

/** 收尾这一轮：问满了（limit）、用户说停（stopped）、没题可问（none）。 */
export function talkEndSectionText(reason = 'stopped', { prev = null } = {}) {
  const why = reason === 'limit' ? '这一段已经问满了' : reason === 'none' ? '能问的题都问完了' : '用户说先到这';
  // prev：上一题在回复下面的卡上答了 / 跳过了（asks.service cardAnswered）——别当成没答、别说「先跳过」
  const last = prev && prev.value
    ? `上一题用户已经在卡上答了（记下了：${prev.label}＝${prev.value}），不用再提它，也别说「先跳过」。`
    : prev ? '上一题用户在卡上跳过了，不提它。' : '';
  return [
    '## 聊聊收尾（这一轮）',
    `${why}。${last}这一轮不要再问任何关于用户的问题：先接住用户刚才说的，再用一两句收尾，告诉他刚才说的都记在 记忆 里，随时能改；想接着聊，下次说「聊聊我自己」就行。回复下面会有一张「这次聊到的」，不用在正文里逐条列出来。`,
  ].join('\n');
}

/** 聊着聊着用户心情不好：这一轮先陪着，不问题（聊聊先放着，下一句再接着聊或收尾）。 */
export function talkHoldSectionText() {
  return [
    '## 聊聊先放一放（这一轮）',
    '用户这一句情绪不太好。这一轮先好好回应他，不要问任何关于他的问题，也不要提「聊聊」还剩几题。',
  ].join('\n');
}

/** 用户想聊聊，可题库里此刻没有能问的（都答过了、或刚跳过）。 */
export function talkEmptySectionText() {
  return [
    '## 聊聊（这一轮）',
    '用户想让你多了解他，但画像里能问的这几项他都已经答过了。照实说一句（比如「你的基本情况我都记着了」），可以请他随便讲讲最近在忙的事、或者去 记忆 › 画像 看看有没有要改的。这一轮不要自己编问题。',
  ].join('\n');
}
