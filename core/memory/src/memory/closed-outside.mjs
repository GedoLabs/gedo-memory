// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (c) 2026 GEDO PTE. LTD.
/**
 * 一条记忆只对外面的 AI 关上（12-25，1.0 界面第 4 批；图 111「妈妈体检那条，也给它看？」「不给」）。
 *
 * 「不让 AI 提起」（ai_excluded）是谁都不许提，智伴也不提。这一格（outside_ai_excluded）松一档：智伴照样能用，
 * 外面的 AI 拿不到。外面＝接上你的 AI（MCP、接口、浏览器扩展、编程工具的记忆文件夹）、导出的包、你的分身。
 * Gedo 分身世界是 Gedo 自己的，不算外面。
 *
 * 挡住那一条本身是一行判断。难的是别处还留着它的字，这个文件管的是这些：
 *   · 旧版本：改过字的，旧的那一句还在（导出带着历史）；
 *   · 出处：一句话记成了两条，关上一条，另一条的「凭什么」里还抄着那句话；它出自的那一轮原话也是；
 *   · 画像：每晚整份重写，写进去就是转述，认不出出自哪一条。所以按「可能带着它」算，宁可少给。
 *
 * 只有这一份：旧树转出它，所以不引带宿主的东西，记忆由调用方递进来。
 */

export const isClosedOutside = (ep) => ep?.outside_ai_excluded === true;

/** 盘上那一行带没带这个记号：不用解析就看得出来（落盘的每一行都是 JSON.stringify 写的，键后面不带空格）。 */
export const CLOSED_ROW = '"outside_ai_excluded":true';

/** 一条记忆现在是哪一条：改过的顺着 superseded_by 走到最新那一版（最多 32 跳，防环）。 */
function headOf(byId, ep) {
  let cur = ep;
  for (let i = 0; i < 32 && cur?.superseded_by && byId.has(String(cur.superseded_by)); i += 1) cur = byId.get(String(cur.superseded_by));
  return cur;
}

/** 这一条的旧版本里，自己也带着关上记号的那几条（改回来的时候一起改回来）。all 要连旧版本都给。 */
export function closedVersionsOf(all, id) {
  const byId = new Map(all.map((ep) => [String(ep.id), ep]));
  return all.filter((ep) => String(ep.id) !== String(id) && isClosedOutside(ep) && String(headOf(byId, ep)?.id) === String(id));
}

const listOf = (v) => (Array.isArray(v) ? v : []);
const plain = (s) => String(s ?? '').normalize('NFKC').toLowerCase().replace(/\s+/g, ' ').trim();
const turnKey = (e) => `${e.conversation_id || ''}|${e.turn_id}`;
const hashKey = (e) => `${e.conversation_id || ''}|${e.hash}`;
const chunkKey = (e) => `${e.source_id}|${e.chunk_i}`;

/**
 * 关上的是哪几条，出自哪几句。旧版本跟着最新那一版走：现在那一条关上了，它以前的说法也算关上。
 * @param {object[]} all 要连旧版本、标了「不让 AI 提起」的都给
 * @returns {{ ids: Set<string>, eps: object[], thing: Map<string, string>, turns: Set<string>, hashes: Set<string>, chunks: Set<string>, says: string[] }}
 *   thing＝每一条说的是哪件事（同一件事的几版说法，记的是最新那一版的编号）；
 *   says＝它们的正文和当时的原话（三个字以内的不算：那是一个词，不是一句话）
 */
export function closedOf(all = []) {
  const byId = new Map(all.map((ep) => [String(ep.id), ep]));
  const eps = all.filter((ep) => isClosedOutside(ep) || (ep.superseded_by && isClosedOutside(headOf(byId, ep))));
  const evidence = eps.flatMap((ep) => listOf(ep.evidence)).filter(Boolean);
  return {
    ids: new Set(eps.map((ep) => String(ep.id))),
    eps,
    thing: new Map(eps.map((ep) => [String(ep.id), String(headOf(byId, ep).id)])),
    turns: new Set(evidence.filter((e) => e.turn_id).map(turnKey)),
    hashes: new Set(evidence.filter((e) => e.hash).map(hashKey)),
    chunks: new Set(evidence.filter((e) => e.source_id && Number.isInteger(e.chunk_i)).map(chunkKey)),
    says: [...new Set([...eps.map((ep) => ep.content_raw), ...evidence.map((e) => e.excerpt)].map(plain))].filter((t) => t.length > 3),
  };
}

/**
 * 关上了几条：护照预览和两种导出写的是同一个数，只数现在还算数的。
 * 旧版本和过了期的跟着不给、不另算；也标了「不让 AI 提起」的归那一边。
 */
export const closedCount = (closed) => closed.eps
  .filter((ep) => isClosedOutside(ep) && ep.ai_excluded !== true && ep.status !== 'superseded' && ep.status !== 'expired').length;

/** 一条也没关。 */
export const NOTHING_CLOSED = Object.freeze(closedOf([]));

/** 这一轮（或这一批）原话，是不是关上的那几条出自的。指纹在证据里叫 hash，在原文层叫 src_hash。 */
export const isClosedTurn = (closed, ref) => !!closed.eps.length && !!ref
  && ((!!ref.turn_id && closed.turns.has(turnKey(ref))) || [ref.hash, ref.src_hash].some((hash) => !!hash && closed.hashes.has(hashKey({ ...ref, hash }))));

/** 关上的那几条出自哪几轮：去原文层认出那几条用（raw-layer rawEntriesForRefs）。 */
export const closedRefsOf = (closed) => closed.eps.flatMap((ep) => listOf(ep.evidence))
  .filter((e) => e && (e.turn_id || e.hash))
  .map((e) => ({ conversation_id: e.conversation_id || null, turn_id: e.turn_id || null, hash: e.hash || null }));

/** 一段字里整句抄着关上的那几条没有。 */
export function quotesClosed(closed, text) {
  const said = closed.says.length ? plain(text) : '';
  return !!said && closed.says.some((s) => said.includes(s));
}

/** 一条证据是不是关上的那几条的：同一轮、同一段资料，或者整句抄着它。 */
const isClosedEvidence = (closed, e) => isClosedTurn(closed, e)
  || (!!e?.source_id && Number.isInteger(e.chunk_i) && closed.chunks.has(chunkKey(e))) || quotesClosed(closed, e?.excerpt);

/** 开着的这一条照给，它的「凭什么」里和关上的那几条同一句的去掉。没有要去掉的，原样还回去。 */
export function withoutClosedEvidence(ep, closed) {
  if (!closed.eps.length || !Array.isArray(ep?.evidence) || !ep.evidence.length) return ep;
  const evidence = ep.evidence.filter((e) => !isClosedEvidence(closed, e));
  return evidence.length === ep.evidence.length ? ep : { ...ep, evidence };
}

// ── 画像和别的转述 ─────────────────────────────────────────────────────────────

/**
 * 写进过画像没有。夜里写的时候已经关上的那几条带 not_in_profile（consolidation.service）：没写进去过，画像不用为它少给。
 * 从别处导进来的包，画像是整份带进来的，里面可能已经有它，这边还记着「没写过」：也算写过。
 */
const inProfile = (ep) => ep.not_in_profile !== true && (ep.consolidated !== false || !!ep.content_struct?.gmp_source_id);

const CJK = /[\u3040-\u30ff\u3400-\u9fff]/;
/** 两个字全是这些、或者全在下面那种谁都说的词里，撞上了也说明不了什么（「想去」「打算明年」里的「算明」）。 */
const FILLER = new Set('的了着过和与及就都也很太还再又在是我你他她它这那有没不请吗呢啊吧把被给让对从向到地得个些么去来要会能想说做'.split(''));
/** 谁的话里都有的词：撞上了不算说的是同一件事。 */
const EVERYDAY = new Set((
  '今天 昨天 明天 后天 现在 最近 以前 以后 之前 之后 时候 时间 有时 平时 每天 每周 每月 每年 今年 去年 明年 上周 下周 本周 周末 早上 上午 中午 下午 晚上 '
  + '一个 一次 一下 一些 一点 一直 一起 一样 两个 几个 已经 开始 觉得 感觉 喜欢 希望 想要 打算 准备 需要 可以 可能 应该 因为 所以 但是 不过 如果 还是 就是 还有 '
  + '没有 不是 不要 什么 怎么 这个 那个 这样 那样 事情 东西 自己 我们 他们 用户 本人 比较 非常 特别 经常 有点 '
  + '今日 昨日 明日 最近 時間 自分 毎日 毎週 来年 先週 来週 週末 一緒 必要 場合 予定 '
  + 'こと もの ため から まで ので けど です ます した して する いる ある なる よう そう とても もう まだ また その この あの どの という について ところ とき ほう など さん ちゃん くん いつも '
  + 'an of to in on at by as is am it be do so we he me my us or if no up go oh ok '
  + 'the and for with from into that this these those not but are was were been being have has had will would can could should may might must about after before when where which who what how why '
  + 'you your they their them his her its our she him out off over under more most some any all one two very just also only than then there here new now today tomorrow yesterday week month year day time '
  + 'like want need feel think know get got make made going really user person people thing things lot often usually always never every each '
  + 'first last next good great much many few long little other another same such own well back still even maybe since until while again'
).split(/\s+/));
/** 去掉最常见的英文词尾，让 run / running、checkup / checkups 对得上；去完不足 3 个字母就不去。 */
const stem = (w) => {
  const s = w.replace(/(?:ing|ed|es|s)$/, '').replace(/([b-df-hj-np-tv-z])\1$/, '$1');
  return s.length >= 3 ? s : w;
};
const KANA_WORDS = typeof Intl?.Segmenter === 'function' ? new Intl.Segmenter('ja', { granularity: 'word' }) : null;

/** 一段字里能拿来认的词：汉字两个两个地取，片假名整串，平假名按词，别的文字按词（英文去词尾），两位以上的数（年份不算）。 */
function wordsOf(text) {
  const s = plain(text);
  const out = new Set();
  const add = (w) => { if (w && !EVERYDAY.has(w)) out.add(w); };
  for (const run of s.match(/[\u3400-\u9fff々]{2,}/g) || []) {
    const pairs = [...run].slice(1).map((_, i) => run.slice(i, i + 2));
    const empty = (i) => FILLER.has(run[i]) || EVERYDAY.has(pairs[i]) || EVERYDAY.has(pairs[i - 1]);
    pairs.forEach((pair, i) => { if (!(empty(i) && empty(i + 1))) add(pair); });
  }
  for (const run of s.match(/[\u30a1-\u30ffー]{2,}/g) || []) add(run);
  if (KANA_WORDS && /[\u3041-\u309f]{2}/.test(s)) {
    for (const x of KANA_WORDS.segment(s)) if (/^[\u3041-\u309f]{2,}$/.test(x.segment)) add(x.segment);
  }
  const spaced = s.replace(/[\u3040-\u30ff\u3400-\u9fff々]+/g, ' ').replace(/\p{L}+n['’]t(?!\p{L})|['’](?:s|d|m|re|ve|ll)(?!\p{L})/gu, ' '); // don't、it's 里拆不出有用的词
  for (const w of spaced.match(/[\p{L}\p{N}]+/gu) || []) {
    if (/^\d+$/.test(w)) { if (w.length >= 2 && !/^(?:19|20)\d\d$/.test(w)) add(w); continue; }
    if (w.length >= 2 && !EVERYDAY.has(w)) add(stem(w));
  }
  return { s, words: out, cjk: CJK.test(s) };
}

/** 折好的一段字里有没有这个词；拉丁字母的要从词头算起（「art」不算在「start」里）。 */
const hasWord = (s, w) => s.includes(w) && (CJK.test(w) || new RegExp(`(?<![\\p{L}\\p{N}])${w}`, 'u').test(s));

const tagsOf = (ep) => (Array.isArray(ep.tags) ? ep.tags.map(String) : []);
/** 一条记忆拿来比的字：正文、点到的人和地方、它教会画像的那项技能（规则版整理按 `skill:` 标签写技能）。 */
const factsOf = (ep) => [
  ep.content_raw,
  ...['people', 'locations', 'skills', 'traits', 'conclusions'].flatMap((k) => (Array.isArray(ep.content_struct?.[k]) ? ep.content_struct[k] : [])),
  ...tagsOf(ep).filter((t) => t.startsWith('skill:')).map((t) => t.slice(6)),
].filter(Boolean).join(' ');

/**
 * 一段转述可能带着关上的那几条吗。转述认不出出处，只能拿字和方面去比，宁可少给：
 *   · 和关上的哪一条撞了词，不给；除非开着的某一条里说过同样的话（外面本来就读得到那一条，藏了没用）；
 *   · 关上的那条写进过画像，而这段字和它不是一种文字（中文的记忆、英文写的画像）：没法比，不给。
 * @param {ReturnType<typeof closedOf>} closed
 * @param {{ open: () => object[], classify: (text: string, tags?: string[]) => string[] }} deps
 *   open＝外面现在读得到的记忆（用到才取），classify＝看一句话说的是哪几个方面
 */
export function judgeOf(closed, { open, classify }) {
  const all = closed.eps.map((ep) => ({ ...wordsOf(factsOf(ep)), folded: inProfile(ep) }));
  const folded = all.filter((c) => c.folded);
  /** 写进过画像的那几件事在哪几个方面（几版说法合着看）；有一件说不出在哪个方面，就是八个都算（null）。 */
  const byThing = new Map();
  for (const ep of closed.eps.filter(inProfile)) {
    const thing = closed.thing.get(String(ep.id));
    byThing.set(thing, [...(byThing.get(thing) || []), ...listOf(ep.dimensions), ...classify(ep.content_raw, ep.tags),
      ...(tagsOf(ep).some((t) => t.startsWith('skill:')) ? ['growth'] : [])]);
  }
  const areas = [...byThing.values()].every((dims) => dims.length) ? new Set([...byThing.values()].flat()) : null;

  let openTexts = null;
  const said = (p) => {
    openTexts ??= open().map((ep) => plain(factsOf(ep)));
    return openTexts.some((t) => (p.words.size ? [...p.words].every((w) => hasWord(t, w)) : t.includes(p.s)));
  };
  const against = (list) => {
    const shares = (p) => list.some((c) => (p.words.size ? [...p.words].some((w) => c.words.has(w)) : c.s.includes(p.s)));
    return {
      /** 名字、称呼、技能：换了语言也照原样写，只看撞没撞上。 */
      nameOk: (text) => { const p = wordsOf(text); return !p.s || !shares(p) || said(p); },
      /** 一句话。cjk＝它所在的那一整块是不是中文 / 日文写的（中文画像里单独一个「Python」不算另一种文字）。 */
      textOk: (text, cjk = false) => {
        const p = wordsOf(text);
        return !p.s || (!shares(p) && !folded.some((c) => c.cjk !== (p.cjk || cjk))) || said(p);
      },
    };
  };
  return {
    /** 身份那几项聊天时就会直接写进去，不等夜里：和全部关上的比。 */
    ...against(all),
    /** 八个方面、里程碑这些只有夜里写：只和写进过画像的比；一条都没写进去过，就是 null。 */
    written: folded.length ? against(folded) : null,
    inAreas: (dims) => folded.length > 0 && (!areas || dims.some((d) => areas.has(d))),
    openly: (text) => said(wordsOf(text)),
    classify,
  };
}

/** 留下说得过去的；一条不剩就连这个键一起去掉（没有要去掉的，原来的数组原样用）。 */
function keep(obj, key, fn) {
  if (!Array.isArray(obj[key])) return;
  const list = obj[key].filter(fn);
  if (!list.length) delete obj[key];
  else if (list.length < obj[key].length) obj[key] = list;
}
const isEmpty = (obj) => !Object.keys(obj).length;
/** 说自己叫什么的那种句子：关上它，名字也不给；只是顺带提到名字的不算。 */
const NAMING = /名字|真名|本名|姓名|我叫|改名|名前|と申します|といいます|\bmy (?:real |full |legal )?name\b|\bcall me\b/i;

/**
 * 画像里可能带着关上的那几条的，不给。形状不变：八个方面的键都在，不给的那几个是空的。
 *
 *   · 八个方面：那几条写进过画像的，它们所在的方面整段不给；别的方面里碰得到它们的词的，也整段不给；
 *   · 长期小结什么都写：只要有一条写进过，整个不给；
 *   · 跨方面的规律、里程碑、教训：看得出说的是别的方面的事才给；
 *   · 特点、看重的、职业、专长、北极星、偏好、重要的人：和关上的撞了词就不给。
 * 每一样都是：开着的某一条里说过同样的话，就照给。
 * 认不出的只有一种：换了个说法、写进了别的方面，一个词都没撞上。
 *
 * @param {{ identity: object, semantic: object }} profile 给外面的那种形状（gmp/pcp-mapping），按共享范围收过的也行
 * @param {ReturnType<typeof closedOf>} closed
 * @param {ReturnType<typeof judgeOf>} judge
 */
export function withoutClosedInProfile({ identity, semantic }, closed, judge) {
  if (!closed.eps.length) return { identity, semantic };
  const { nameOk, inAreas, openly } = judge;
  const id = { ...identity };

  // ── 你是谁
  const idCjk = CJK.test(JSON.stringify(identity));
  const ok = (text) => judge.textOk(text, idCjk);
  /** 职业与专长说的就是事业这一面：那一面有写进过画像又关上的，不给。 */
  const workOk = (text) => (inAreas(['career']) ? openly(text) : nameOk(text));
  const named = plain(id.name);
  if (named && !nameOk(id.name) && closed.eps.some((ep) => NAMING.test(String(ep.content_raw)) && plain(ep.content_raw).includes(named))) delete id.name;
  if (id.profession && !workOk(id.profession)) delete id.profession;
  if (id.expertise) {
    const domains = listOf(id.expertise.domains).filter((d) => workOk(d?.domain ?? d));
    if (domains.length) id.expertise = { ...id.expertise, domains }; else delete id.expertise;
  }
  if (id.values) {
    id.values = { ...id.values };
    keep(id.values, 'top_priorities', ok);
    keep(id.values, 'non_negotiables', ok);
    if (isEmpty(id.values)) delete id.values;
  }
  if (id.north_star && !ok(id.north_star)) delete id.north_star;
  if (id.personality?.mbti_proxy && !nameOk(id.personality.mbti_proxy)) {
    id.personality = { ...id.personality };
    delete id.personality.mbti_proxy;
    if (isEmpty(id.personality)) delete id.personality;
  }
  keep(id, 'traits', ok);
  keep(id, 'key_relationships', (r) => nameOk(r?.name) && nameOk(r?.role));
  if (id.extra?.life_preferences) {
    // 偏好带着你当时的原话：原话撞上了，这一项整个不给（值就是从那句话来的）
    const entryOk = (e) => !e || typeof e !== 'object' || (ok(e.quote) && (typeof e.value !== 'string' || nameOk(e.value)));
    const prefs = {};
    for (const [key, e] of Object.entries(id.extra.life_preferences)) {
      if (!Array.isArray(e)) { if (entryOk(e)) prefs[key] = e; continue; }
      const rows = e.filter(entryOk);
      if (rows.length) prefs[key] = rows;
    }
    id.extra = { ...id.extra, life_preferences: prefs };
    if (isEmpty(prefs)) delete id.extra.life_preferences;
    if (isEmpty(id.extra)) delete id.extra;
  }

  // ── 你的情况：一条都没写进去过的，原样给
  if (!judge.written) return { identity: id, semantic };
  const { nameOk: wordOk, textOk } = judge.written;
  const sem = { ...semantic };
  const semCjk = CJK.test(JSON.stringify(semantic));
  /** 整理时写的整句：撞不上词也可能是转述，得看得出说的是别的方面的事才给。 */
  const lineOk = (text, dims) => {
    const own = dims?.length ? dims : judge.classify(text);
    return (own.length > 0 && !inAreas(own) && textOk(text, semCjk)) || openly(text);
  };
  if (sem.dimensions) {
    sem.dimensions = Object.fromEntries(Object.entries(sem.dimensions).map(([dim, body]) => {
      if (!body || isEmpty(body)) return [dim, body];
      const parts = [body.summary, body.recent_insight, ...listOf(body.patterns), ...listOf(body.key_traits), ...listOf(body.skills)].filter(Boolean);
      return [dim, !inAreas([dim]) && textOk(parts.join('\n')) ? body : {}];
    }));
  }
  keep(sem, 'cross_dimension_patterns', (p) => lineOk(p.pattern, p.dimensions));
  keep(sem, 'milestone_events', (m) => lineOk(m.event, m.dimensions));
  keep(sem, 'failure_learnings', (f) => lineOk(f.lesson) && textOk(f.context, semCjk));
  keep(sem, 'relationship_map', (r) => wordOk(r?.name) && wordOk(r?.role));
  delete sem.long_term_summaries;
  if (sem.growth_trajectory) {
    const skills = listOf(sem.growth_trajectory.skill_delta).filter((d) => wordOk(d.skill));
    if (skills.length) sem.growth_trajectory = { ...sem.growth_trajectory, skill_delta: skills }; else delete sem.growth_trajectory;
  }
  return { identity: id, semantic: sem };
}

/**
 * 分身对访客说的那几样（名字、职业、看重的、特点、兴趣）：访客和别人的 AI 都能来问，和给外面的 AI 的画像同一条规矩。
 * 进出都是画像原件的形状；一条都没关，原件照还。
 */
export function withoutClosedForVisitors(profile, closed, judge) {
  if (!closed.eps.length) return profile;
  const { core_identity: ci = {}, semantic_memory: sm = {} } = profile || {};
  const { identity, semantic } = withoutClosedInProfile({
    identity: { name: ci.name, profession: ci.profession, expertise: ci.expertise, values: ci.values, traits: ci.traits },
    semantic: { dimensions: { hobby: sm.dimensions?.hobby || {} } },
  }, closed, judge);
  return { core_identity: identity, semantic_memory: semantic };
}

// ── 导出的包里那几份附带资料（接上的 AI 读不到，只有包里有）─────────────────────────

const recordIdsOf = (ep) => [
  ...tagsOf(ep).filter((t) => t.startsWith('record:')).map((t) => t.slice(7)),
  ...(ep.content_struct?.record?.id ? [String(ep.content_struct.record.id)] : []),
];

/**
 * 图鉴里的卡：从记忆里建出来的（source auto_suggest），名字只在关上的那几条里出现过，整张不带；你自己建的卡名字照带。
 * 智伴照着关上的那条写过的小结空掉；撞了词的事实、备注、关系去掉。
 */
export function withoutClosedCards(cards, closed, judge) {
  if (!closed.eps.length) return cards;
  const { nameOk } = judge;
  const linked = new Set(closed.eps.flatMap((ep) => listOf(ep.entity_ids).map(String)));
  return cards.filter((c) => c.source !== 'auto_suggest' || nameOk(c.name)).map((c) => ({
    ...c,
    aliases: listOf(c.aliases).filter(nameOk),
    relation: nameOk(c.relation) ? c.relation : '',
    facts: listOf(c.facts).filter((f) => nameOk(f?.v)),
    note: nameOk(c.note) ? c.note : '',
    ai_summary: !linked.has(String(c.id)) && nameOk(c.ai_summary) ? c.ai_summary : '',
  }));
}

/** 生活记录：和关上的那几条互链的、出自同一轮的，不带。 */
export function withoutClosedRecords(records, closed) {
  if (!closed.eps.length) return records;
  const linked = new Set(closed.eps.flatMap(recordIdsOf));
  return records.filter((r) => !linked.has(String(r.id)) && !listOf(r.origin?.episode_ids).some((id) => closed.ids.has(String(id))) && !isClosedTurn(closed, r.origin));
}

/** 你定下的做法和作息（procedural.json）：依据里有关上的那几条的、撞了词的，不带。 */
export function withoutClosedRules(doc, closed, judge) {
  if (!closed.eps.length) return doc;
  const { nameOk } = judge;
  return {
    ...doc,
    rules: listOf(doc.rules).filter((r) => nameOk(r?.rule_text) && !listOf(r?.evidence_episode_ids).some((id) => closed.ids.has(String(id)))),
    ...(doc.preferences ? { preferences: Object.fromEntries(Object.entries(doc.preferences).filter(([, v]) => typeof v !== 'string' || nameOk(v))) } : {}),
  };
}

/** 推测：依据里有关上的那几条的，不带。 */
export const withoutClosedGuesses = (guesses, closed) => (closed.eps.length
  ? guesses.filter((g) => !listOf(g.evidence).some((e) => closed.ids.has(String(e?.id)))) : guesses);

/**
 * 一生（基础事实、时期、分的几章）：时期从关上的那几条来的、撞了词的不带；基础事实和章名撞了词的不带。
 * @param {object|null} life pcpProfileToGmpLife 的结果
 * @param {object[]} periods 画像里存着的时期（带 sources，导出的形状里没有）
 */
export function withoutClosedLife(life, periods, closed, judge) {
  if (!life || !closed.eps.length) return life;
  const { nameOk } = judge;
  const from = new Set(listOf(periods).filter((p) => listOf(p?.sources).some((id) => closed.ids.has(String(id)))).map((p) => p.id));
  /** 一格里的字：地点、家里人这类是对象，只取名字、关系和值。 */
  const textOf = (v) => (v && typeof v === 'object' ? (Array.isArray(v) ? v : [v.name, v.relation, v.value]).map(textOf).join(' ') : String(v ?? ''));
  /** 年份在「撞了词」里不算（到处都是），出生那一格单独看。 */
  const yearOk = (v) => !(textOf(v).match(/\d{4}/g) || []).some((y) => closed.says.some((t) => t.includes(y)));
  const basics = {};
  for (const [k, v] of Object.entries(life.basics)) {
    if (k === 'source') continue;
    const kept = Array.isArray(v) ? v.filter((x) => nameOk(textOf(x))) : v;
    if (Array.isArray(v) ? kept.length : nameOk(textOf(v)) && (k !== 'birth' || yearOk(v))) basics[k] = kept;
  }
  const source = Object.fromEntries(Object.entries(life.basics.source || {}).filter(([k]) => k in basics));
  if (!isEmpty(source)) basics.source = source;
  const kept = life.periods.filter((p) => !from.has(p.id) && nameOk(textOf([p.label, p.place, p.org])));
  const chapters = listOf(life.chapters).filter((c) => nameOk(c.name));
  if (isEmpty(basics) && !kept.length && !chapters.length) return null;
  return { version: life.version, basics, periods: kept, ...(chapters.length ? { chapters } : {}) };
}

/**
 * 一段对话：关上的那几条出自的那几轮（你那句和接着的回答）、别处整句抄着它们的，不带；
 * 挨着这几轮、还在说它的，往前往后也不带，直到换了话题。
 * @param {ReturnType<typeof judgeOf>} judge
 * @param {{ fingerprint: (text: string) => string, messageIds?: Set<string> }} deps
 *   fingerprint＝一轮原话的指纹（types.mjs episodeFingerprint('turn', …)），messageIds＝原文层认出来的那几句
 */
export function withoutClosedTurns(conversationId, messages, closed, judge, { fingerprint, messageIds = new Set() }) {
  if (!closed.eps.length) return messages;
  const turns = [];
  for (const m of messages) {
    if (m.role === 'user' || !turns.length) turns.push([m]); else turns[turns.length - 1].push(m);
  }
  const fromClosed = (m) => {
    if (messageIds.has(m.id) || quotesClosed(closed, m.content)) return true;
    if (m.role !== 'user') return false;
    const said = String(m.content || '').trim();
    return [
      { turn_id: m.id, hash: said ? fingerprint(said) : null },
      { turn_id: m.metadata?.request_id ? `session:${m.metadata.request_id}` : null },
    ].some((ref) => isClosedTurn(closed, { ...ref, conversation_id: conversationId }));
  };
  const drop = turns.map((turn) => turn.some(fromClosed));
  if (!drop.includes(true)) return messages;
  const stillOnIt = turns.map((turn) => turn.some((m) => !judge.nameOk(m.content)));
  for (let i = 1; i < turns.length; i += 1) if (drop[i - 1] && stillOnIt[i]) drop[i] = true;
  for (let i = turns.length - 2; i >= 0; i -= 1) if (drop[i + 1] && stillOnIt[i]) drop[i] = true;
  return turns.filter((_, i) => !drop[i]).flat();
}
