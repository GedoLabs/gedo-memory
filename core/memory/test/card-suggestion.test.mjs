// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (c) 2026 GEDO PTE. LTD.
/**
 * 「妈妈提过好几回，给她立一张？」（ops/card-suggestion.mjs、/v1/memory/card-suggestion；1.0「记忆」图 82）。
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { Readable } from 'node:stream';
import { createRealTestHost } from './helpers/real-host.mjs';
import { unbindHost } from '../src/_host/binding.mjs';
import { createRoutes } from '../routes.mjs';
import { suggestPeople } from '../ops/card-suggestion.mjs';
import * as Mem from '../src/memory/memory-file.service.mjs';
import { Store } from '../src/lib/store.mjs';

const NOW = Date.parse('2026-12-23T02:00:00Z');
let seq = 0;
const said = (text, daysAgo = 1, extra = {}) => ({ id: `ep_${seq += 1}`, content_raw: text, created_at: new Date(NOW - daysAgo * 86400000).toISOString(), ...extra });
const thrice = (text) => [1, 2, 3].map((d) => said(text, d));
const ask = (episodes, { cards = [], captures = [], profile = {}, lang = 'zh' } = {}) => suggestPeople({
  episodes, captures, profile, cards, lang, now: NOW, cardOf: (name) => cards.find((c) => c.name === name) ?? null,
});
const card = (name, status, extra = {}) => ({ kind: 'entity_suggest', status, payload: { name, entity_type: 'person', ...extra } });

describe('谁算提过好几回', () => {
  it('图 82 那一句；近 60 天、三条起', () => {
    const three = ['和妈妈视频，她的体检结果都正常', '妈妈说想换个手机', '周末陪我妈去了医院'].map((t, i) => said(t, i * 20));
    expect(ask(three)).toEqual([{ name: '妈妈', text: '妈妈提过好几回，给她立一张？', evidence_count: 3, episode_ids: three.map((e) => e.id) }]);
    expect(ask(three.slice(0, 2))).toEqual([]);
    expect(ask([...three.slice(0, 2), said('妈妈来了', 61)])).toEqual([]);
  });
  it.each([
    ['今天妈妈来了', '妈妈'], ['我的爸爸爱钓鱼', '爸爸'], ['老妈又催我了', '妈妈'], ['给老婆买了花', '老婆'], ['女儿会走路了', '女儿'], ['去看了外婆', '外婆'],
    ['Called my mom tonight', '妈妈'], ['Dad fixed the bike', '爸爸'], ['母と電話した', '妈妈'], ['私の父は元気', '爸爸'], ['夫と映画を見た', '老公'],
    ['他妈妈来接他', null], ['朋友的爸爸住院了', null], ['同事妈妈做的饭', null], ['当妈妈的都不容易', null], ['母亲节买了花', null], ['和父母吃饭', null], ['买了一盒老婆饼', null],
    ['Her mom is a doctor', null], ["Tom's dad called", null], ["Mother's Day brunch", null], ['彼の母に会った', null], ['大丈夫だと言われた', null], ['母の日の準備', null], ['夫婦で旅行', null],
  ])('「%s」→ %s', (text, name) => { expect(ask(thrice(text))[0]?.name ?? null).toBe(name); });
  it('夜里提过还没定的、过期了的，画像里写着的人，也按提到几条算；机构、宠物、你自己不算', () => {
    const eps = [...thrice('和江屿喝咖啡'), ...thrice('Kevin 改了稿子'), ...thrice('团子又吐毛球了'), ...thrice('在北极光工作室加班'), ...thrice('林知远的周报')];
    const captures = [card('江屿', 'expired'), card('团子', 'pending', { entity_type: 'pet' }), card('林知远', 'pending')];
    const profile = { core_identity: { name: '林知远', key_relationships: ['Kevin'] }, semantic_memory: { relationship_map: [{ name: '北极光工作室', relation: '公司' }] } };
    expect(ask(eps, { captures, profile }).map((p) => p.text)).toEqual(['江屿提过好几回，要立一张吗？', 'Kevin 提过好几回，要立一张吗？']);
  });
  it('提得多的在前；模拟人生里的不数', () => {
    const eps = [...thrice('和江屿喝咖啡'), ...thrice('爸爸来了'), said('爸爸走了'), ...[1, 2, 3, 4, 5].map((d) => said('老婆在平行人生里开了店', d, { nature: 'sim' }))];
    expect(ask(eps, { captures: [card('江屿', 'pending')] }).map((p) => p.name)).toEqual(['爸爸', '江屿']);
  });
  it('图鉴里已经有的不提：同名的、别的叫法的、写着真名而关系是妈妈的；知道叫什么的家里人也不按称呼提', () => {
    const eps = thrice('和妈妈视频');
    for (const cards of [[{ name: '妈妈' }], [{ name: '老妈' }], [{ name: 'Mom' }], [{ name: '李秀英', relation: '母亲' }], [{ name: '李秀英', aliases: ['妈妈'] }]]) expect(ask(eps, { cards })).toEqual([]);
    expect(ask(eps, { profile: { semantic_memory: { relationship_map: [{ name: '李秀英', relation: '妈妈' }] } } })).toEqual([]);
    expect(ask(eps, { cards: [{ name: '李建国', relation: '爸爸' }] })).toHaveLength(1);
  });
  it('定过的不再提，换个叫法也不提；没定就过期的还能提', () => {
    const eps = thrice('和妈妈视频');
    for (const status of ['rejected', 'undone', 'confirmed']) expect(ask(eps, { captures: [card('母亲', status)] })).toEqual([]);
    expect(ask(eps, { captures: [card('妈妈', 'expired')] })).toHaveLength(1);
  });
  it('英文、日文；不知道是不是「她」的不猜', () => {
    const eps = [...thrice('Called my mom tonight'), said('Mom again'), ...thrice('Coffee with Jiang Yu')];
    expect(ask(eps, { lang: 'en', captures: [card('Jiang Yu', 'pending')] }).map((p) => p.text)).toEqual(["You've mentioned your mom a few times. Make a card for her?", "You've mentioned Jiang Yu a few times. Make a card?"]);
    expect(ask(thrice('母と電話した'), { lang: 'ja' })[0]).toMatchObject({ name: 'お母さん', text: 'お母さんの話が何度か出てきました。カードを作りますか？' });
  });
});

describe('/v1/memory/card-suggestion', () => {
  let t; let routes;
  beforeAll(async () => { t = await createRealTestHost(); routes = createRoutes(t.host); });
  afterAll(() => { unbindHost(); t?.cleanup(); });
  async function call(method, path, userId, body) {
    const hit = routes.map((r) => ({ r, m: path.match(new RegExp(`^${r.path.replace(/:[^/]+/g, '([^/]+)')}$`)) })).find((x) => x.m && x.r.method === method);
    let out = ''; let status = 0;
    const req = Object.assign(Readable.from(body === undefined ? [] : [Buffer.from(JSON.stringify(body))]), { method, url: path, headers: { 'content-type': 'application/json' } });
    const res = { req, writeHead(s) { status = s; }, setHeader() {}, end(x) { out += x ?? ''; } };
    await hit.r.handler(req, res, { u: new URL(path, 'http://x'), params: { id: hit.m[1] }, user: { id: userId } });
    return { status, body: JSON.parse(out), auth: hit.r.auth };
  }
  const URL_ = '/v1/memory/card-suggestion';
  const person = (u, texts = ['和妈妈视频', '妈妈说想换手机', '陪妈妈去医院']) => {
    Store().updateSettings(u, { language: 'zh' });
    return texts.map((contentRaw) => Mem.addEpisode(u, { type: 'important_info', contentRaw, source: 'text', writeOrigin: 'manual' }));
  };
  const captures = (u) => Store().listCaptures(u, { kind: 'entity_suggest', limit: 100, maxAgeDays: 36500 });

  it('立一张：卡建好，提到她的几条都连上，不再问；撤销以后也不再问', async () => {
    const u = 'card-accept'; const eps = person(u);
    const got = await call('GET', URL_, u);
    expect(got).toEqual({ status: 200, auth: 'user', body: { suggestion: { name: '妈妈', mentions: 3, text: '妈妈提过好几回，给她立一张？' } } });
    expect(captures(u)).toEqual([]);                                          // 只看不写
    const { status, body } = await call('POST', URL_, u, { name: '妈妈', accept: true });
    expect(status).toBe(200);
    expect(Store().getEntity(u, body.entity_id)).toMatchObject({ name: '妈妈', entity_type: 'person' });
    expect(Mem.listEpisodes(u).filter((e) => e.entity_ids?.includes(body.entity_id)).map((e) => e.id).sort()).toEqual(eps.map((e) => e.id).sort());
    expect((await call('GET', URL_, u)).body).toEqual({});
    expect((await call('POST', URL_, u, { name: '妈妈', accept: true })).status).toBe(409);
    expect((await call('POST', `/v1/me/captures/${body.capture_id}/undo`, u, {})).status).toBe(200);
    expect(Store().getEntity(u, body.entity_id)).toBeNull();
    expect((await call('GET', URL_, u)).body).toEqual({});
  });
  it('「不用」：以后不再提，过了半年也不提', async () => {
    const u = 'card-dismiss'; person(u);
    const { status, body } = await call('POST', URL_, u, { name: '妈妈', accept: false });
    expect([status, Object.keys(body)]).toEqual([200, ['capture_id']]);
    expect(Store().listEntities(u)).toEqual([]);
    Store().updateCapture(u, body.capture_id, { decided_at: '2025-01-01T00:00:00Z' });
    expect((await call('GET', URL_, u)).body).toEqual({});
    expect(captures(u).map((c) => c.status)).toEqual(['rejected']);
  });
  it('待确认里已经有这一条的，定的就是那一条，不多出一条', async () => {
    const u = 'card-waiting'; person(u, ['和江屿喝咖啡', '江屿看了稿子', '江屿约下周']);
    const row = Store().createCapture(u, { kind: 'entity_suggest', payload: { name: '江屿', entity_type: 'person', episode_ids: [] }, source: 'consolidation' });
    expect((await call('GET', URL_, u)).body.suggestion.text).toBe('江屿提过好几回，要立一张吗？');
    expect((await call('POST', URL_, u, { name: '江屿', accept: true })).body.capture_id).toBe(row.id);
    expect(captures(u).map((c) => c.status)).toEqual(['confirmed']);
  });
  it.each([true, false])('夜里提过、放过期了的：界面还问，点了照样算数（收下＝%s）', async (accept) => {
    const u = `card-expired-${accept}`; const eps = person(u, ['和江屿喝咖啡', '江屿看了稿子', '江屿约下周']);
    const row = Store().createCapture(u, { kind: 'entity_suggest', payload: { name: '江屿', entity_type: 'person', episode_ids: [] }, source: 'consolidation' });
    Store().updateCapture(u, row.id, { status: 'expired', decided_at: new Date().toISOString() });
    expect((await call('GET', URL_, u)).body.suggestion.name).toBe('江屿');
    const { status, body } = await call('POST', URL_, u, { name: '江屿', accept });
    expect([status, body.capture_id]).toEqual([200, row.id]);
    expect(captures(u).map((c) => c.status)).toEqual([accept ? 'confirmed' : 'rejected']);
    expect(Mem.listEpisodes(u).filter((e) => e.entity_ids?.length).length).toBe(accept ? eps.length : 0);
    expect((await call('GET', URL_, u)).body).toEqual({});
  });
  it('不让 AI 提起的不数；暂停记忆时不提；别人的看不到', async () => {
    const u = 'card-hidden'; const [first] = person(u);
    expect((await call('GET', URL_, 'card-nobody')).body).toEqual({});
    Store().updateSettings(u, { privacy_settings: { pause_memory: true } });
    expect((await call('GET', URL_, u)).body).toEqual({});
    Store().updateSettings(u, { privacy_settings: { pause_memory: false } });
    expect((await call('GET', URL_, u)).body.suggestion.name).toBe('妈妈');
    Mem.setEpisodeFlag(u, first.id, { ai_excluded: true }, { actor: 'user' });
    expect((await call('GET', URL_, u)).body).toEqual({});
  });
  it('少了名字或没说收不收：400；没在提的人：409，不会凭空建卡', async () => {
    const u = 'card-bad'; person(u);
    for (const body of [{}, { name: '妈妈' }, { name: '妈妈', accept: 'yes' }, { accept: true }]) expect((await call('POST', URL_, u, body)).status).toBe(400);
    expect(await call('POST', URL_, u, { name: '路人', accept: true })).toMatchObject({ status: 409, body: { error: 'not_suggested' } });
    expect(Store().listEntities(u)).toEqual([]);
  });
});
