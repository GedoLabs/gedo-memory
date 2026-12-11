// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (c) 2026 GEDO PTE. LTD.
/**
 * 人生节点判定契约。
 *
 * 这套用例守的是「里程碑徽标显示的到底是什么」。旧实现把 type ∈ {milestone,
 * key_event} 当里程碑，而 key_event 是「发生过一件事」的宽桶 —— 平行人生的每个
 * 虚构回合都在里面。所以下面每一条硬否决都必须能独立立住：任何一条被拿掉，
 * 都应该有用例变红（变异验证见文件末尾注释）。
 *
 */
import { describe, it, expect } from 'vitest';
import {
  LIFE_EVENT_KINDS,
  normalizeLifeEvent,
  createEpisode,
  FICTIONAL_TAGS,
  MAX_TAG_CHARS,
} from '../../src/memory/types.mjs';
import {
  classifyLifeEventByRules,
  resolveExtractedLifeEvent,
  passesSubjectGate,
  detectKind,
} from '../../src/memory/life-event.mjs';
import { lookupPlace, detectPlacesInText } from '../../src/lib/geo/cities.mjs';

const MAJOR = { kind: 'career', level: 'major', status: 'happened', confidence: 0.9 };

describe('normalizeLifeEvent — 归一与钳制', () => {
  it('完整输入原样通过，国家码大写', () => {
    const le = normalizeLifeEvent({
      kind: 'relocation', level: 'major', status: 'happened',
      transition: { from: '上海', to: '新加坡' },
      place: { name: '新加坡', city: 'Singapore', country: 'sg' },
      confidence: 0.9, provenance: 'extracted',
    });
    expect(le).toMatchObject({ kind: 'relocation', level: 'major' });
    expect(le.place.country).toBe('SG');
    expect(le.transition).toEqual({ from: '上海', to: '新加坡' });
  });

  it('非法 kind → 整体 null（不落缺省类目）', () => {
    expect(normalizeLifeEvent({ kind: 'bogus', level: 'major' })).toBeNull();
    expect(normalizeLifeEvent({ level: 'major' })).toBeNull();
    expect(normalizeLifeEvent(null)).toBeNull();
    expect(normalizeLifeEvent('relocation')).toBeNull();
  });

  it('非法 level / status / provenance 落安全缺省', () => {
    const le = normalizeLifeEvent({ kind: 'career', level: 'huge', status: 'maybe', provenance: 'oracle' });
    expect(le).toMatchObject({ level: 'minor', status: 'happened', provenance: 'extracted' });
  });

  it('硬否决：upcoming 永远不是 major', () => {
    expect(normalizeLifeEvent({ ...MAJOR, status: 'upcoming' }).level).toBe('minor');
  });

  it('硬否决：规则档永远不是 major', () => {
    expect(normalizeLifeEvent({ ...MAJOR, provenance: 'rule' }).level).toBe('minor');
  });

  it('机器判 major 但置信 < 0.7 → 降为节点；用户标注不受此限', () => {
    expect(normalizeLifeEvent({ ...MAJOR, confidence: 0.5 }).level).toBe('minor');
    expect(normalizeLifeEvent({ ...MAJOR, confidence: 0.69 }).level).toBe('minor');
    expect(normalizeLifeEvent({ ...MAJOR, confidence: 0.7 }).level).toBe('major');
    expect(normalizeLifeEvent({ ...MAJOR, confidence: 0.1, provenance: 'user' }).level).toBe('major');
  });

  it('读不懂的国家码落 null（前端据它出国旗，脏值会画出乱码方块）', () => {
    const le = normalizeLifeEvent({ kind: 'journey', place: { name: '火星', country: 'Mars' } });
    expect(le.place.country).toBeNull();
    expect(le.place.name).toBe('火星');
  });

  it('空 transition 落 null，不留 {from:null,to:null} 这种半截对象', () => {
    expect(normalizeLifeEvent({ kind: 'career', transition: { from: '', to: '  ' } }).transition).toBeNull();
  });
});

describe('createEpisode — 虚构标签硬否决（门①）', () => {
  const base = { id: 'e1', userId: 'u1', type: 'key_event', contentRaw: '文本' };

  it('普通碎片带得上 life_event', () => {
    expect(createEpisode({ ...base, lifeEvent: MAJOR }).life_event).toMatchObject({ level: 'major' });
  });

  it.each(FICTIONAL_TAGS)('带 %s 标签的碎片 life_event 恒为 null', (tag) => {
    expect(createEpisode({ ...base, tags: [tag], lifeEvent: MAJOR }).life_event).toBeNull();
  });

  it('缺省是 null（历史行与不传的口径一致）', () => {
    expect(createEpisode(base).life_event).toBeNull();
  });

  it('tags 是脏字符串时不崩，且钳成数组', () => {
    // 库里真有这么一行（旧写入路径没校验 tags 形状）。虚构标签否决要对 tags
    // 调 .some，不钳形状就是写一条崩一条。
    // 09-20 起按分隔符拆开而不是落 []：那串标签是模型认真给的，只是形状错了。
    const ep = createEpisode({ ...base, tags: 'partnership, River Labs, Alex', lifeEvent: MAJOR });
    expect(Array.isArray(ep.tags)).toBe(true);
    expect(ep.tags).toEqual(['partnership', 'River Labs', 'Alex']);
    expect(ep.life_event).toMatchObject({ level: 'major' });
  });

  it('虚构标签藏在脏字符串里也照样否决（落 [] 的旧钳制会把它漏过去）', () => {
    const ep = createEpisode({ ...base, tags: 'sim, parallel_life', lifeEvent: MAJOR });
    expect(ep.tags).toEqual(['sim', 'parallel_life']);
    expect(ep.life_event).toBeNull();
  });

  it('单条标签封顶 MAX_TAG_CHARS —— 与 GMP 那条线同一个数', () => {
    // 标签的来路全是外部的（模型 / 别家导出 / 别家记忆包），而它要落库、进检索、
    // 随导出走。封顶放在 normalizeTags，所以数组与字符串两条进法结果一致。
    const long = 'x'.repeat(200);
    expect(createEpisode({ ...base, tags: [long] }).tags[0]).toHaveLength(MAX_TAG_CHARS);
    expect(createEpisode({ ...base, tags: `${long},${long}` }).tags)
      .toEqual([ 'x'.repeat(MAX_TAG_CHARS), 'x'.repeat(MAX_TAG_CHARS) ]);
    // 正常长度的标签一个字都不动。
    expect(createEpisode({ ...base, tags: ['work', '合作'] }).tags).toEqual(['work', '合作']);
  });
});

describe('门① 真实且关于本人', () => {
  it.each([
    ['同事老王结婚了', false],
    ['朋友升职了', false],
    ['my colleague got married', false],
    ['我和同事一起搬去了新加坡', true],
    ['I moved to Singapore with my colleague', true],
    ['My wife is pregnant', true],
    ['陪妈妈去做了手术', true],
    ['我入职了新公司', true],
  ])('%s → %s', (text, expected) => {
    expect(passesSubjectGate(text)).toBe(expected);
  });

  it('虚构标签直接不过门', () => {
    expect(passesSubjectGate('我搬去了新加坡', ['sim', 'parallel_life'])).toBe(false);
  });
});

describe('规则兜底 classifyLifeEventByRules', () => {
  it('只产出 minor —— 关键词读不出「之后有什么不一样」', () => {
    for (const text of ['我移民去了新加坡', '我离职了开始创业', '我结婚了', '确诊了慢性病']) {
      const le = classifyLifeEventByRules(text);
      expect(le, text).not.toBeNull();
      expect(le.level, text).toBe('minor');
      expect(le.provenance, text).toBe('rule');
      expect(le.transition, text).toBeNull();
    }
  });

  it('平行人生的碎片永远判不出节点', () => {
    const text = '【平行人生】R5「全力押宝副业，主业改兼职」— 从试验到梦想的跳跃';
    expect(classifyLifeEventByRules(text, { tags: ['sim', 'parallel_life'] })).toBeNull();
  });

  it('无关句不产出节点（旧规则会把带「昨天/终于」的闲聊全收进来）', () => {
    for (const text of ['今天天气不错', '昨天终于把报告交了但还是有点累啊啊啊啊', '刚刚吃了个饭']) {
      expect(classifyLifeEventByRules(text), text).toBeNull();
    }
  });

  it('未来时 → upcoming，且不会是 major', () => {
    const le = classifyLifeEventByRules('计划下个月搬去东京');
    expect(le.status).toBe('upcoming');
    expect(le.level).toBe('minor');
  });

  it('迁徙句取目的地而不是出发地', () => {
    expect(classifyLifeEventByRules('去年从上海搬到东京定居').place.city).toBe('Tokyo');
    expect(classifyLifeEventByRules('moved from Shanghai to Singapore last year').place.city).toBe('Singapore');
  });

  it('非迁徙句取第一个地名', () => {
    expect(classifyLifeEventByRules('去东京出差三天').place.city).toBe('Tokyo');
  });
});

describe('抽取结果归一 resolveExtractedLifeEvent', () => {
  it('地点只认词典查表，不采信模型给的国家码', () => {
    const le = resolveExtractedLifeEvent(
      { kind: 'journey', level: 'minor', place: { name: '火星', country: 'MARS' } },
      '去火星旅行',
    );
    expect(le.place).toMatchObject({ name: '火星', city: null, country: null });
  });

  it('地名给字符串也能补全 city/country', () => {
    const le = resolveExtractedLifeEvent(
      { kind: 'relocation', level: 'major', transition: { from: '无准证', to: 'EP 获批' }, place: '新加坡', confidence: 0.9 },
      'EP 申请已通过',
    );
    expect(le).toMatchObject({ kind: 'relocation', level: 'major' });
    expect(le.place).toMatchObject({ city: 'Singapore', country: 'SG' });
  });

  it('门① 在这里同样成立（模型说是 major 也拦得住）', () => {
    expect(resolveExtractedLifeEvent({ kind: 'family', level: 'major', confidence: 1 }, '同事老王结婚了')).toBeNull();
    expect(resolveExtractedLifeEvent({ kind: 'career', level: 'major', confidence: 1 }, 'R7 寻找天使投资人', { tags: ['sim'] })).toBeNull();
  });

  it('模型没标 status 时按文本判未来时', () => {
    expect(resolveExtractedLifeEvent({ kind: 'relocation', level: 'major', confidence: 1 }, '打算明年搬去东京').status).toBe('upcoming');
  });

  it('空输入 → null', () => {
    expect(resolveExtractedLifeEvent(null, '随便')).toBeNull();
    expect(resolveExtractedLifeEvent({}, '随便')).toBeNull();
  });
});

describe('setEpisodeFlag —— 编辑是合并不是替换', () => {
  // 走查里真踩到的：编辑面只给类目/等级两个开关，整体替换会把抽取算出来的
  // transition / place 一起抹掉，卡面当场少两行且不报错。
  const existing = {
    kind: 'career', level: 'major', status: 'happened',
    transition: { from: '无准证', to: 'EP 获批' },
    place: { name: '新加坡', city: 'Singapore', country: 'SG', entity_id: null },
    confidence: 0.85, provenance: 'extracted',
  };
  // setEpisodeFlag 的合并语义（同一表达式，避免为一行文件 IO 起真实目录）
  const merge = (prev, incoming) => (incoming === null
    ? null
    : normalizeLifeEvent({ ...(prev || {}), ...incoming, provenance: incoming?.provenance || 'user' }));

  it('只改类目时保住 transition 与 place', () => {
    const next = merge(existing, { kind: 'relocation', level: 'major' });
    expect(next.kind).toBe('relocation');
    expect(next.transition).toEqual({ from: '无准证', to: 'EP 获批' });
    expect(next.place).toMatchObject({ city: 'Singapore', country: 'SG' });
    expect(next.provenance).toBe('user');
  });

  it('降级为节点时同样保住', () => {
    const next = merge(existing, { kind: 'career', level: 'minor' });
    expect(next.level).toBe('minor');
    expect(next.place).not.toBeNull();
  });

  it('传 null 就是取消，不留残留', () => {
    expect(merge(existing, null)).toBeNull();
  });

  it('没有旧值时照常建立', () => {
    const next = merge(null, { kind: 'family', level: 'minor' });
    expect(next).toMatchObject({ kind: 'family', level: 'minor', provenance: 'user' });
  });
});

describe('地名词典', () => {
  it('三语别名指向同一条', () => {
    for (const n of ['新加坡', 'Singapore', 'シンガポール', 'SINGAPORE']) {
      expect(lookupPlace(n), n).toEqual({ city: 'Singapore', country: 'SG' });
    }
  });

  it('只说国家时 city 留 null', () => {
    expect(lookupPlace('日本')).toEqual({ city: null, country: 'JP' });
  });

  it('查不到返回 null，不瞎猜', () => {
    expect(lookupPlace('火星')).toBeNull();
    expect(lookupPlace('')).toBeNull();
    expect(lookupPlace(null)).toBeNull();
  });

  it('两字母拉丁缩写不进自由文本扫描 —— last year 里的 la 不是洛杉矶', () => {
    expect(detectPlacesInText('moved from Shanghai to Singapore last year').map(p => p.city))
      .toEqual(['Shanghai', 'Singapore']);
    expect(detectPlacesInText('had a great class today')).toEqual([]);
    expect(detectPlacesInText('I love plain oatmeal')).toEqual([]);
    // 但显式查它仍然认（调用方明确拿一个地名来查，不是猜）
    expect(lookupPlace('la')).toEqual({ city: 'Los Angeles', country: 'US' });
  });

  it('三字母以上的拉丁别名要整词匹配 —— Chrome 里没有罗马', () => {
    // 这两条守的是词边界本身，不是长度闸：rome ⊂ chrome、usa ⊂ usage，
    // 两个词都够长、都在扫描表里，只有边界判定拦得住它们。
    expect(detectPlacesInText('switched to Chrome yesterday')).toEqual([]);
    expect(detectPlacesInText('my API usage went up')).toEqual([]);
    expect(detectPlacesInText('my usage of Rome metro').map(p => p.city)).toEqual(['Rome']);
  });

  it('CJK 两字地名照常参与扫描（它们是主力）', () => {
    expect(detectPlacesInText('从上海搬到东京').map(p => p.city)).toEqual(['Shanghai', 'Tokyo']);
  });
});

describe('类目词表', () => {
  it('十个类目，双端与后端同一份', () => {
    expect(LIFE_EVENT_KINDS).toHaveLength(10);
    expect(LIFE_EVENT_KINDS).toContain('relocation');
    expect(LIFE_EVENT_KINDS).toContain('turning');
  });

  it('detectKind 命中的类目都在词表里', () => {
    for (const text of ['我毕业了', '我入职了', '我结婚了', '我买房了', '我去旅行了', '我获奖了']) {
      const k = detectKind(text);
      expect(LIFE_EVENT_KINDS, text).toContain(k);
    }
  });
});

/*
 * 变异验证（2026-09-06 实跑，逐条改、确认变红、复原复绿）：
 *   M1 normalizeLifeEvent 去掉 `if (status === 'upcoming') level = 'minor'`
 *        → 1 红「upcoming 永远不是 major」
 *   M2 createEpisode 去掉 FICTIONAL_TAGS 否决
 *        → 2 红「带 sim / parallel_life 标签的碎片 life_event 恒为 null」
 *   M3 把 'my ' 加回 FIRST_PERSON_MARKERS
 *        → 1 红「my colleague got married → false」
 *   M4 cities.mjs 的 matchAt 直接 return true（去掉词边界）
 *        → 1 红「Chrome 里没有罗马」
 *   M5 normalizeLifeEvent 去掉 `if (provenance === 'rule') level = 'minor'`
 *        → 1 红「规则档永远不是 major」
 *
 * M4 第一次跑是**绿的**，说明当时那条用例（last year / la）守的其实是「两字母
 * 拉丁缩写不进扫描表」这道长度闸，词边界本身没被测到。补了 rome ⊂ chrome 与
 * usa ⊂ usage 两个例子之后才真正压住 —— 长度闸与词边界是两道独立的闸，
 * 各自要有自己的用例。
 */
