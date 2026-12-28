// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (c) 2026 GEDO PTE. LTD.
/**
 * 给外面的 AI 的话里，住址怎么遮（src/memory/place-mask.mjs）：
 *   ① 平常话一个字不遮；② 真地名，共用规则遮掉的字这里一个都不许露；③ 门牌；④ 别的隐私、别的调用方照旧。
 * 往规则里加词、加字，先看 ② 过不过。每个读口子上的整条行为在 ./hidden-words-cases.mjs（两棵树跑同一份）。
 */
import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { redactOutside } from '../src/memory/place-mask.mjs';
import { redact } from '../src/persona/redactor.mjs';

const read = (path) => readFileSync(new URL(path, import.meta.url), 'utf8');
const lines = (name) => read(`./fixtures/${name}`).split('\n').filter((l) => l && !l.startsWith('#'));
const NAMES = lines('place-names.txt').flatMap((l) => l.split(' '));
const out = (s) => redactOutside(s).text;

/** 原句里哪些字被遮掉了。 */
function hiddenIn(source, masked) {
  const gone = new Array(source.length).fill(true);
  const parts = masked.split('[ADDRESS]');
  let pos = 0;
  parts.forEach((part, i) => {
    const at = i === 0 ? 0 : i === parts.length - 1 ? source.length - part.length : source.indexOf(part, pos);
    gone.fill(false, at, at + part.length);
    pos = at + part.length;
  });
  return gone;
}
/** 名字里，共用规则遮掉、这里却露出来的。 */
const leaks = (names, frames) => names.flatMap((name) => frames.filter((frame) => {
  const s = frame.replace('X', name);
  const before = redact(s).text;
  if (before === s) return false;
  const [was, now] = [hiddenIn(s, before), hiddenIn(s, out(s))];
  const at = s.indexOf(name);
  return was.slice(at, at + name.length).some((gone, i) => gone && !now[at + i]);
}).map((frame) => `${frame.replace('X', name)} → ${out(frame.replace('X', name))}`));

describe('① 平常话一个字不遮', () => {
  it('六百多句，没有一句被当成住址；共用规则会遮掉其中大半', () => {
    const all = lines('place-everyday.txt');
    expect(all.filter((s) => out(s) !== s)).toEqual([]);
    expect(all.length).toBeGreaterThan(600);
    expect(all.filter((s) => redact(s).changed).length).toBeGreaterThan(all.length / 2);
  });

  it('平常词和真住址在同一句里：住址遮住，离得开的平常词留着', () => {
    expect(out('下班顺路去超市，再回文三路')).toBe('下班顺路去超市，[ADDRESS]');
    expect(out('十二月三号去静安寺街道办事')).toBe('十二月三号[ADDRESS]办事');
    expect(out('办公室在朝阳区望京街道，楼下有家超市')).toBe('[ADDRESS][ADDRESS]，楼下有家超市'); // 和真地名连成一截的，一起遮
  });
});

describe('② 真地名：共用规则遮掉的字，一个都不露', () => {
  it('四千多个名字放进常见的句子里', () => {
    expect(NAMES.length).toBeGreaterThan(4000);
    expect(leaks(NAMES, ['我住在X', '他在X上班', 'X的超市', '公司在X中心', '把车停在X路边', '去X办公室'])).toEqual([]);
  });

  /** 平常词的一半正好是真地名，或者真地名里正好有平常词。 */
  const TRICKY = `聊城市 成都市 个旧市 厦门市 和县 新县 新乡市 大同市 那大镇 大同乡 旧城镇 旧县镇 新街口街道 十字路街道 鼓楼 高楼镇 古镇镇 老城区 新城区 大厂区
    虎跑路 叶挺路 轻骑路 火把路 自在路 看丹路 和顺路 大顺路 新马路 大马路 跑马路 走马路 沿山路 靠山路 它山路 沿江路 北门路 大门路 水电路 前进路 未来路 慎思路 弘道路 关公路 旅游路 技术路 公交路 大通路
    市场路 市场东路 市民路 园区一号路 公园路 花园路 广场路 小区路 城市花园小区 城市之光小区 都市花园小区 玉带路 沪青平公路 宁波经济开发区 苏州工业园区 翠苑社区 良乡校区 珠江新城小区
    牛市口街道 花市大街 东花市大街 花市胡同 夜市街 早市巷
    镇江市 镇海区 市北区 市中区 路桥区 乡宁县 浙江省钱塘区 广东省电白区`.split(/\s+/);
  const FRAMES = [
    'X', '我住在X', '家在X', '周末去X', '从X开车回家', 'X下雨了', 'X上午停水', '搬到X附近的小区', '老家是X', '和X', '有X', '看X', '去过X', '大X', '城市X', '在超市X', '你们公司就在X',
    '他在X上班', '她在X上学', 'X超市', 'X办公室', 'X楼下', 'X口', '去X路上', '每天走X回家', '我和X的朋友', '我家小区在X', '他说X堵车', 'X里有家店', '在X等你',
  ];
  it('最容易放错的那些，换着句子放', () => {
    expect(leaks(TRICKY, FRAMES)).toEqual([]);
  });

  it('「牛市口」「集市桥」是地名，不当成「牛市」「集市」放过；后面剩一个「口」「桥」字的，名字遮住就行', () => {
    for (const name of ['牛市口', '花市口', '集市桥']) for (const frame of FRAMES) {
      const s = frame.replace('X', name);
      if (redact(s).changed) expect(out(s), s).not.toContain(name.slice(0, 2));
    }
  });

  it('名字后面剩一个「场」「城」字的：名字遮住就行', () => {
    for (const s of ['他在杭州二手车市场上班', '上海人才市场办公室', '搬到桐庐县城附近的小区']) expect(out(s), s).toMatch(/^[^杭州上海桐庐]*\[ADDRESS\][场城]?/);
  });

  it('名字自己以「镇」「市」「路」开头的，前面那个字也不露', () => {
    for (const s of ['我在路环等你', '我们去镇北堡玩', '周末去室韦看草原', '明天到街道口见', '我在路桥上班', '他们在市桥开店']) expect(out(s), s).toBe(redact(s).text);
  });
});

describe('③ 门牌：共用规则漏掉的也遮', () => {
  it.each([
    ['住在阳光苑 3 栋 2 单元 501 室', '住在[ADDRESS]'],
    ['搬到文三路 138 号了', '[ADDRESS]了'],
    ['快递寄到文三路138号', '[ADDRESS]'],
    ['长安街 8 号', '[ADDRESS]'],
    ['在南锣鼓巷 12 号开了一家店', '在[ADDRESS]开了一家店'],
    ['新家在 1201 室', '新家在 [ADDRESS]'],
    ['在 5 号楼等你', '在 [ADDRESS]等你'],
    ['住在 12 弄 3 号 501 室', '住在 [ADDRESS]'],
    ['阳光小区 3-2-501', '[ADDRESS]'],
    ['東京都新宿区西新宿2-8-1', '[ADDRESS]'],
    ['Moved to 221 Baker Street last spring', 'Moved to [ADDRESS] last spring'],
    ['lives at 12 baker street now', 'lives at [ADDRESS] now'],
    ['Unit #05-12 at Tampines', 'Unit [ADDRESS] at Tampines'],
  ])('%s', (s, want) => expect(out(s)).toBe(want));

  it.each([
    '房租 5 号交', '12 月 25 号聚餐', '26 号那天我们见了面', '坐 10 号线上班', '9 点在 3 号会议室', '我买 42 号的鞋', '排到 138 号还要等很久',
    '背完第 3 单元的单词', '买了 3 室 2 厅的房子', '小区里有 3 栋楼', '每格最多 60 栋', '每天走路 30 分钟', '3-5 公里', '周末逛街 5 号回来', '我们频道 3 号开播',
    'a 2 hour drive to the coast', 'I ran 5 miles down the road', 'In 2019 Wall Street rallied', 'appointment at 9 am Dr. Lee', 'won 2 more street races',
  ])('只是数字，不是门牌：%s', (s) => expect(out(s)).toBe(s));

  it('文三路后面那句里的「十二号」不当日子放过', () => {
    expect(out('住在文三路，十二号就是我家')).not.toContain('十二号');
    expect(out('我十二号就到')).toBe('我十二号就到');
  });
});

describe('④ 别的照旧', () => {
  it('邮箱、电话、证件这些照样遮，提到密码的照样整条不给', () => {
    expect(out('邮箱 a@b.com，电话 13812345678')).toBe('邮箱 [EMAIL]，电话 [PHONE]');
    expect(redactOutside('办公室的密码是六个零')).toMatchObject({ blocked: true, text: '办公室的密码是六个零' });
    expect(redactOutside('')).toMatchObject({ text: '', changed: false, blocked: false });
  });

  it('原文里本来就有私用区的字：按共用规则走，不会换错', () => {
    const s = '\ue000 去超市买菜';
    expect(out(s)).toBe(redact(s).text);
  });

  it('很长的文字不会越算越慢（外面的 AI 能往自己那段对话里写）', () => {
    const started = performance.now();
    for (const unit of ['路', '周末去超市买猫粮', '街 ', `${' '.repeat(5000)}3 栋`, '[ADDRESS] 3-2 ']) out(unit.repeat(Math.ceil(20000 / unit.length)));
    expect(performance.now() - started).toBeLessThan(3000);   // 平时一共 0.1 秒上下
  });

  it('分身、训练数据、Gedo 世界用的共用规则没有动；它要是改了认住址的写法，这里也得跟着改', () => {
    expect(redact('周末去超市买猫粮').text).toBe('[ADDRESS]买猫粮');
    const shape = '[一-龥]{2,6}(?:省|市|区|县|镇|乡|街道|路|号|楼|室|单元)';
    for (const file of ['../src/persona/redactor.mjs', '../src/memory/place-mask.mjs']) expect(read(file), file).toContain(shape);
  });
});
