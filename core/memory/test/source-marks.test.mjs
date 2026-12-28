// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (c) 2026 GEDO PTE. LTD.
/**
 * 原文里标亮（12-25，1.0 界面第 3 批；图 08、100）：挑出来的那几句，是原文的第几个字到第几个字。
 *   ① 对原句：字和数一个不差才算，标点、空白、全角半角、大小写当一样；
 *   ② 找位置：同一句出现两次的标它出自的那一段里的，跨页的不把页记号标进去，重叠的切开；
 *   ③ 真管线 + 真接口：贴一段字 → 模型照抄的那一句存进候选 → 取原文时给位置和「等你勾 / 记住了」。模型是桩。
 */
import { describe, it, expect, afterAll, beforeEach, vi } from 'vitest';
import { Readable } from 'node:stream';
import { randomUUID } from 'node:crypto';

// 这份不测向量：钉成没配置，别去连本机的 Ollama
process.env.EMBEDDING_PROVIDER = 'openai-compatible';
delete process.env.EMBEDDING_API_KEY;

const llmCalls = [];
let reply = () => [];
vi.mock('../src/llm/router.mjs', () => ({
  getLLMRouter: () => ({
    runTask: async (taskId, messages, opts) => {
      llmCalls.push({ taskId, system: messages[0].content, text: messages[1].content, opts });
      const items = reply(messages[1].content);
      return { json: items, content: JSON.stringify(items) };
    },
  }),
}));

const { Store, ported } = await import('./helpers/ported-host.mjs');
const { quoteIn, marksIn } = await import('../src/memory/source-marks.mjs');
const { chunkDocument } = await import('../src/memory/chunking.mjs');
const SourceStore = await import('../src/memory/source-store.mjs');
const { runSourceIngest } = await import('../src/services/source-pipeline.service.mjs');
const { wipeUserMemory } = await import('../src/memory/memory-file.service.mjs');
const { createRoutes } = await import('../routes.mjs');

describe('① 模型抄来的那一句，真在这一段里才算', () => {
  const PASSAGE = '搬家清单\n\n我在「上海」住了 6 年，**周末**常去近郊徒步。\n冬天会去北海道滑雪。\n\nI’m allergic to peanuts — my wife Dana isn’t.';

  it('一字不差：回的是原文里的原样，不是它抄的那份', () => {
    expect(quoteIn(PASSAGE, '冬天会去北海道滑雪。')).toBe('冬天会去北海道滑雪');
    expect(quoteIn(PASSAGE, '我在上海住了6年，周末常去近郊徒步')).toBe('我在「上海」住了 6 年，**周末**常去近郊徒步');
    expect(quoteIn(PASSAGE, "I'm allergic to peanuts")).toBe('I’m allergic to peanuts');
    expect(quoteIn(PASSAGE, 'i’m ALLERGIC to　peanuts')).toBe('I’m allergic to peanuts');
    expect(quoteIn(PASSAGE, '近郊徒步。冬天会去北海道')).toBe('近郊徒步。\n冬天会去北海道');
  });

  it('差一个字、漏一个词、省略了中间、翻译过的，都不算', () => {
    for (const q of ['冬天会去北海道滑冰', '我在上海住了 7 年', '我在上海住，周末常去近郊徒步', '我在上海……近郊徒步', 'He skis in Hokkaido in winter', '用户在上海住了 6 年']) {
      expect(quoteIn(PASSAGE, q), q).toBeNull();
    }
    for (const q of ['', '  ', '。', '我', null, undefined, 42, ['冬天会去北海道滑雪'], {}]) expect(quoteIn(PASSAGE, q)).toBeNull();
    expect(quoteIn('', '冬天')).toBeNull();
  });

  it('不把一个词、一个数、一个带音标的字母切开', () => {
    expect(quoteIn('The party starts at 2012 Main St.', 'art')).toBeNull();
    expect(quoteIn('The party starts at 2012 Main St.', '12 Main St')).toBeNull();
    expect(quoteIn('门牌 2012 号，三楼', '12 号，三楼')).toBeNull();
    expect(quoteIn('Lunch at Café Mori', 'Lunch at Cafe')).toBeNull();
    expect(quoteIn('Lunch at Cafe\u0301 Mori', 'Lunch at Café Mori')).toBe('Lunch at Cafe\u0301 Mori');
    expect(quoteIn('打算去カ\u3099ウディの家', 'ガウディの家')).toBe('カ\u3099ウディの家');
  });

  it('短的在这一段里出现两次，说不清是哪一处就不要；整句重复的标头一处', () => {
    expect(quoteIn('周三去体检。周三也要开会。', '周三')).toBeNull();
    expect(quoteIn('周三去体检。周四要开会。', '周三')).toBe('周三');
    expect(quoteIn('Dana came. I like Dana.', 'Dana')).toBeNull();
    const twice = '我每天早上跑五公里再去上班。中间隔着别的。我每天早上跑五公里再去上班。';
    expect(quoteIn(twice, '我每天早上跑五公里再去上班')).toBe('我每天早上跑五公里再去上班');
  });

  it('抄了一大段的不算一句', () => {
    const long = '这是很长的一段话里的一句'.repeat(60);
    expect(quoteIn(long, long)).toBeNull();
  });
});

describe('② 在整篇里找位置', () => {
  const want = (quote, chunk_i = 0, id = quote) => ({ quote, chunk_i, item: { id } });
  const words = (text, marks) => marks.map((m) => [text.slice(m.start, m.end), m.items.map((x) => x.id)]);

  it('第几个字到第几个字，切出来就是那一句；前面有表情也不错位', () => {
    const text = '🎿🏔️ 雪季\n\n冬天会去北海道滑雪。\n\n周末常去近郊徒步。';
    const marks = marksIn(text, [want('周末常去近郊徒步', 0, 'b'), want('冬天会去北海道滑雪', 0, 'a')]);
    expect(words(text, marks)).toEqual([['冬天会去北海道滑雪', ['a']], ['周末常去近郊徒步', ['b']]]);
    expect(marksIn(text, [want('夏天去冲绳潜水')])).toEqual([]);
    expect(marksIn('', [want('x')])).toEqual([]);
    expect(marksIn(text, [])).toEqual([]);
  });

  it('同一句出现两次：标它出自的那一段里的；不知道是哪一段的不标', () => {
    const pad = (n) => `第 ${n} 段，${'用来把长度撑过分块阈值的填充文字。'.repeat(60)}`;
    const text = [pad(1), '记得给妈妈打电话。', pad(2), pad(3), '记得给妈妈打电话。', pad(4)].join('\n\n');
    const chunks = chunkDocument(text);
    const own = chunks.filter((c) => c.text.includes('记得给妈妈打电话')).map((c) => c.i);
    const at = [text.indexOf('记得给妈妈打电话'), text.lastIndexOf('记得给妈妈打电话')];
    const where = (i) => marksIn(text, [want('记得给妈妈打电话', i)], { chunks: () => chunks }).map((m) => m.start);
    expect(where(own[0])).toEqual([at[0]]);
    expect(where(own.at(-1))).toEqual([at[1]]);
    expect(where(null)).toEqual([]);
    expect(where(999)).toEqual([]);
    expect(where(chunks.find((c) => !own.includes(c.i))?.i ?? 999)).toEqual([]);
  });

  it('全文只有一处的不去读那些段', () => {
    const chunks = vi.fn(() => []);
    marksIn('冬天会去北海道滑雪。', [want('冬天会去北海道滑雪')], { chunks });
    expect(chunks).not.toHaveBeenCalled();
  });

  it('跨页的一句切成两截，中间那行页记号不标；三种记号都跳过', () => {
    for (const mark of ['=== page 2 ===', '=== slide 2 ===', '=== sheet: 开支 ===']) {
      const text = `=== page 1 ===\n\n我们打算明年春天带着\n\n${mark}\n\n两个孩子搬去杭州。`;
      const [chunk] = chunkDocument(text);
      const quote = quoteIn(chunk.text, '我们打算明年春天带着两个孩子搬去杭州');
      expect(quote, mark).toBe('我们打算明年春天带着\n\n两个孩子搬去杭州');
      expect(words(text, marksIn(text, [want(quote, 0, 'x')]))).toEqual([['我们打算明年春天带着', ['x']], ['两个孩子搬去杭州', ['x']]]);
    }
  });

  it('两条出自同一句、一句套着一句：重叠的那一截挂着两条，几截互不重叠', () => {
    const text = '小雨在慕尼黑读研，明年毕业。';
    const marks = marksIn(text, [want('小雨在慕尼黑读研', 0, 'a'), want('小雨在慕尼黑读研，明年毕业', 0, 'b'), want('小雨在慕尼黑读研', 0, 'c')]);
    expect(words(text, marks)).toEqual([['小雨在慕尼黑读研', ['a', 'b', 'c']], ['，明年毕业', ['b']]]);
  });

  it('只给落在这一页里的；跨在页边上的切开，两页拼起来还是那一句', () => {
    const text = '周末常去近郊徒步。冬天会去北海道滑雪。';
    const wants = [want('周末常去近郊徒步', 0, 'a'), want('冬天会去北海道滑雪', 0, 'b')];
    const one = marksIn(text, wants, { from: 0, to: 12 });
    const two = marksIn(text, wants, { from: 12, to: 24 });
    expect(words(text, one)).toEqual([['周末常去近郊徒步', ['a']], ['冬天会', ['b']]]);
    expect(words(text, two)).toEqual([['去北海道滑雪', ['b']]]);
  });
});

describe('③ 从贴一段字到取原文', () => {
  const store = Store();
  const routes = createRoutes(ported.host);
  const users = [];
  const U = () => {
    const u = store.createUser({ email: `marks-${randomUUID().slice(0, 8)}@example.com` });
    store.updateSettings(u.id, { language: 'zh' });
    users.push(u.id);
    return u.id;
  };
  afterAll(() => { for (const id of users) wipeUserMemory(id); });
  beforeEach(() => { llmCalls.length = 0; reply = () => []; });

  async function call(userId, method, path, body) {
    for (const r of routes) {
      const [a, b] = [r.path.split('/'), path.split('?')[0].split('/')];
      if (r.method !== method || a.length !== b.length || !a.every((s, i) => s.startsWith(':') || s === b[i])) continue;
      const req = Object.assign(Readable.from(body ? [Buffer.from(JSON.stringify(body))] : []), { method, url: path, headers: {} });
      let status = 0; let out = '';
      const res = { req, writeHead(s) { status = s; }, setHeader() {}, end(x) { out += x ?? ''; } };
      const params = Object.fromEntries(a.flatMap((s, i) => (s.startsWith(':') ? [[s.slice(1), b[i]]] : [])));
      await r.handler(req, res, { u: new URL(path, 'http://local'), params, user: { id: userId } });
      return { status, body: JSON.parse(out) };
    }
    throw new Error(`no route ${method} ${path}`);
  }
  const paste = async (userId, text, fields = {}) => {
    const src = SourceStore.createSource(userId, { type: 'text', title: '贴的', origin: { chars: text.length }, ...fields }, Buffer.from(text, 'utf8'));
    await runSourceIngest({ id: `job-${src.id}`, user_id: userId, source_id: src.id }, { isCanceled: () => false });
    return src.id;
  };
  const marksOf = async (userId, id, q = '') => {
    const { body } = await call(userId, 'GET', `/v1/memory/sources/${id}/content?marks=1${q}`);
    return { ...body, said: body.marks.map((m) => [body.text.content.slice(m.start - body.text.offset, m.end - body.text.offset), m.items]) };
  };
  const TEXT = '我在上海住了 6 年，周末常去近郊徒步。\n\n小雨的生日是 5 月 8 日。\n\n明年想学西班牙语。';
  const mem = (content, quote, extra = {}) => ({ kind: 'memory', type: 'important_info', content, confidence: 0.9, quote, ...extra });
  const fact = (v, quote) => ({ kind: 'entity_fact', entity_name: '小雨', entity_type: 'person', fact_key: '生日', fact_value: v, confidence: 0.9, quote });

  it('对得上的存下来，对不上的没有这一格；摘录那 300 字照旧', async () => {
    const u = U();
    reply = () => [mem('住在上海六年了', '我在上海住了6年'), mem('在学西班牙语', '他明年打算学西班牙语'), mem('周末爱徒步'), fact('5 月 8 日', '小雨的生日是 5 月 8 日。')];
    const id = await paste(u, TEXT);
    const rows = store.listCaptures(u, { sourceId: id, limit: 50 });
    expect(Object.fromEntries(rows.map((c) => [c.payload.content || c.payload.k, c.payload.quote]))).toEqual({
      住在上海六年了: '我在上海住了 6 年', 在学西班牙语: undefined, 周末爱徒步: undefined, 生日: '小雨的生日是 5 月 8 日',
    });
    expect(rows.filter((c) => 'quote' in c.payload)).toHaveLength(2);
    for (const c of rows) expect(c.evidence[0]).toMatchObject({ kind: 'chunk', chunk_i: 0, excerpt: TEXT });
  });

  it('不带参数的一个字不变；带上就给位置、是哪一条、等你勾还是记住了', async () => {
    const u = U();
    reply = () => [mem('住在上海六年了', '我在上海住了 6 年'), fact('5 月 8 日', '小雨的生日是 5 月 8 日')];
    const id = await paste(u, TEXT);
    const plain = (await call(u, 'GET', `/v1/memory/sources/${id}/content`)).body;
    expect(Object.keys(plain)).toEqual(['text', 'chunks']);
    const { marks: _marks, said: _said, ...same } = await marksOf(u, id);
    expect(same).toEqual(plain);

    const [a, b] = store.listCaptures(u, { sourceId: id, limit: 50 }).sort((x) => (x.kind === 'memory' ? -1 : 1));
    expect((await marksOf(u, id)).said).toEqual([
      ['我在上海住了 6 年', [{ kind: 'memory', id: a.id, state: 'pending', content: '住在上海六年了' }]],
      ['小雨的生日是 5 月 8 日', [{ kind: 'entity_fact', id: b.id, state: 'pending', entity_id: null, entity_name: '小雨', fact_key: '生日', fact_value: '5 月 8 日' }]],
    ]);

    await call(u, 'POST', `/v1/me/captures/${a.id}/decide`, { decision: 'approve' });
    await call(u, 'POST', `/v1/me/captures/${b.id}/decide`, { decision: 'approve' });
    const [m, f] = (await marksOf(u, id)).said;
    expect(m[1]).toEqual([{ kind: 'memory', id: a.id, state: 'remembered', content: '住在上海六年了', episode_id: store.getCapture(u, a.id).episode_id }]);
    expect(f[1]).toMatchObject([{ id: b.id, state: 'remembered', entity_id: store.matchEntityByName(u, '小雨').id, fact_value: '5 月 8 日' }]);
  });

  it('记住以后改过字的，给改过的那句；删了的、说过不要的、撤了的不标', async () => {
    const u = U();
    reply = () => [mem('住在上海六年了', '我在上海住了 6 年'), mem('周末爱徒步', '周末常去近郊徒步'), mem('想学西班牙语', '明年想学西班牙语')];
    const id = await paste(u, TEXT);
    const by = Object.fromEntries(store.listCaptures(u, { sourceId: id, limit: 50 }).map((c) => [c.payload.content, c.id]));
    for (const c of Object.values(by)) await call(u, 'POST', `/v1/me/captures/${c}/decide`, { decision: 'approve' });
    const episode = store.getCapture(u, by['住在上海六年了']).episode_id;
    const edited = await call(u, 'PATCH', `/v1/me/episodes/${episode}`, { content_raw: '在上海住了六年，明年满七年' });
    expect(edited.status).toBe(200);
    const first = async () => (await marksOf(u, id)).said.map(([w, items]) => [w, items[0].content]);
    expect(await first()).toEqual([
      ['我在上海住了 6 年', '在上海住了六年，明年满七年'], ['周末常去近郊徒步', '周末爱徒步'], ['明年想学西班牙语', '想学西班牙语'],
    ]);
    expect((await marksOf(u, id)).said[0][1][0].episode_id).not.toBe(episode);

    await call(u, 'DELETE', `/v1/me/episodes/${store.getCapture(u, by['周末爱徒步']).episode_id}`);
    await call(u, 'POST', `/v1/me/captures/${by['想学西班牙语']}/undo`);
    expect(await first()).toEqual([['我在上海住了 6 年', '在上海住了六年，明年满七年']]);
  });

  it('说过不要的不标；人物卡上那一项后来改成别的了，也不标', async () => {
    const u = U();
    reply = () => [mem('住在上海六年了', '我在上海住了 6 年'), fact('5 月 8 日', '小雨的生日是 5 月 8 日')];
    const id = await paste(u, TEXT);
    const [m, f] = store.listCaptures(u, { sourceId: id, limit: 50 }).sort((x) => (x.kind === 'memory' ? -1 : 1));
    await call(u, 'POST', `/v1/me/captures/${m.id}/decide`, { decision: 'reject' });
    await call(u, 'POST', `/v1/me/captures/${f.id}/decide`, { decision: 'approve' });
    expect((await marksOf(u, id)).said.map(([w]) => w)).toEqual(['小雨的生日是 5 月 8 日']);
    store.upsertEntityFact(u, store.matchEntityByName(u, '小雨').id, { k: '生日', v: '5 月 9 日' });
    expect((await marksOf(u, id)).marks).toEqual([]);
  });

  it('分页取的，位置按整篇数；段一条不取也照样标得出来', async () => {
    const u = U();
    reply = (text) => (text.includes('明年想学西班牙语') ? [mem('想学西班牙语', '明年想学西班牙语')] : []);
    const text = `${'这一段是用来把长度撑过分块阈值的填充文字。'.repeat(200)}\n\n明年想学西班牙语。`;
    const id = await paste(u, text);
    const from = text.indexOf('明年想学');
    expect((await marksOf(u, id, '&text_limit=1000')).marks).toEqual([]);
    expect((await marksOf(u, id, `&text_offset=${from - 5}&chunks_limit=0`)).marks).toMatchObject([{ start: from, end: from + 8 }]);
  });

  it('别人看不到你的；没有这份资料回 404', async () => {
    const u = U();
    reply = () => [mem('住在上海六年了', '我在上海住了 6 年')];
    const id = await paste(u, TEXT);
    expect((await call(U(), 'GET', `/v1/memory/sources/${id}/content?marks=1`)).status).toBe(404);
  });

  it('只有文档那一份说明多了这一格，语言那句还是最后一句；邮件、聊天、会话的不问也不收', async () => {
    const u = U();
    reply = () => [mem('住在上海六年了', '我在上海住了 6 年')];
    const doc = await paste(u, TEXT);
    const mail = await paste(u, TEXT, { origin: { channel: 'forward', connection_id: 'conn_forward', external: { kind: 'email', id: '<1@x>' } } });
    const chat = await paste(U(), '[2026-10-01, 09:00] Dana: 我在上海住了 6 年\n[2026-10-01, 09:01] Alex: 好的\n[2026-10-01, 09:02] Dana: 周末去徒步', { type: 'chat_export', platform: 'whatsapp' });
    const talk = await paste(U(), JSON.stringify([{ title: '搬家', create_time: 1, mapping: { a: { message: { author: { role: 'user' }, create_time: 1, content: { parts: ['我在上海住了 6 年'] } } } } }]), { type: 'chat_export', platform: 'chatgpt' });
    const [d, ...others] = llmCalls;
    expect(d).toMatchObject({ taskId: 'memory.import.doc', opts: { ledger: 'caller', maxTokens: 4000 } });
    expect(d.system).toContain('"quote": "这一条出自哪一句，照抄原文（≤60字）"');
    expect(d.system.split('\n').at(-1)).toContain('请用简体中文撰写所有输出文本');
    expect(others).toHaveLength(3);
    expect(others.map((c) => c.taskId)).toEqual(['memory.import.doc', 'memory.import.doc', 'memory.import']);
    for (const c of others) {
      expect(c.system).not.toContain('quote');
      expect(c.opts).toEqual({ ledger: 'caller' });
    }
    const quotes = (id, uid = users.at(-1)) => store.listCaptures(uid, { sourceId: id, limit: 50 }).map((c) => c.payload.quote);
    expect(quotes(doc, u)).toEqual(['我在上海住了 6 年']);
    expect(quotes(mail, u)).toEqual([]);   // 同一句话已经在等着了
    expect(quotes(chat, users.at(-2))).toEqual([undefined]);
    expect(quotes(talk)).toEqual([undefined]);
  });
});
