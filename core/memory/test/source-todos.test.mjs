// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (c) 2026 GEDO PTE. LTD.
/**
 * 资料里写着的待办（12-25，1.0 界面第 3 批；图 08、89、100）：「里面有两件待办，要加上吗？」
 *   ① 只问你自己写的那几类；
 *   ② 模型说的每一件先把关：原句对得上、没打勾、日子真写着、没过；
 *   ③ 问你的那句话，三种语言；
 *   ④ 答：加上的建成待办、带「外来」记号，不要的留着记号；
 *   ⑤ 真管线 + 真接口：同一次抽取里问、不进候选、答过的不再问。模型是桩。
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
      const items = await reply(messages[1].content);
      return { json: items, content: JSON.stringify(items) };
    },
  }),
}));

const { Store, ported } = await import('./helpers/ported-host.mjs');
const { isOwnWordsSource, writtenOn, newTodos, todosToAsk, answerTodos, settleTodos } = await import('../src/memory/source-todos.mjs');
const SourceStore = await import('../src/memory/source-store.mjs');
const { runSourceIngest } = await import('../src/services/source-pipeline.service.mjs');
const { wipeUserMemory } = await import('../src/memory/memory-file.service.mjs');
const { createRoutes } = await import('../routes.mjs');

describe('① 哪几类才问', () => {
  const file = (filename, more = {}) => ({ type: 'file', origin: { channel: 'manual', filename, ...more } });

  it('贴的字、文件、图片：问；聊天里发的附件也是你自己放进来的', () => {
    for (const m of [
      { type: 'text', origin: { channel: 'manual', chars: 20 } }, { type: 'text', origin: {} }, { type: 'text' },
      file('搬家清单.docx'), file('notes.md'), file('合同.PDF'), file('开支.xlsx'), file('IMG_0001.HEIC'), file(null, { mime: 'image/jpeg' }),
      file('会议 12.25'), file('todo.txt', { channel: 'chat' }),
      file('计划.docx', { mime: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document' }),
    ]) expect(isOwnWordsSource(m), JSON.stringify(m)).toBe(true);
  });

  it('网页、邮件、聊天记录、别家导出、同步和采集来的、Gedo 自己写的：不问', () => {
    for (const m of [
      { type: 'url', origin: { url: 'https://example.com/a' } },
      { type: 'text', origin: { url: 'https://example.com/a' } },
      { type: 'text', platform: 'chatgpt', origin: {} },
      { type: 'text', origin: { format: 'memory_move' } },
      { type: 'chat_export', platform: 'whatsapp', origin: {} },
      { ...file('chat.txt'), personal_chat: { platform: 'line' } },
      { ...file('My Clippings.txt'), parsed: { kind: 'doc', exported: true } },
      ...['page.html', 'page.htm', 'save.mhtml', 'mail.eml', 'mail.msg', 'box.mbox', 'export.zip', 'result.json', 'tweets.js', 'book.epub'].map((n) => file(n)),
      file(null, { mime: 'text/html' }), file(null, { mime: 'message/rfc822' }), file(null, { mime: 'application/zip' }),
      ...['sync', 'collector', 'forward', 'gedo', 'gmp'].map((channel) => file('a.txt', { channel })),
      null, undefined, {},
    ]) expect(isOwnWordsSource(m), JSON.stringify(m)).toBe(false);
  });

  it('照片按拍的那天、PDF 按导出那天算；Word 记的那天常是老模板，按加进来那天', () => {
    const at = (from, value) => writtenOn({ origin: { original_time: { from, value } } }, '2026-12-25');
    expect(at('exif', '2025-03-10')).toBe('2025-03-10');
    expect(at('pdf', '2026-11-01')).toBe('2026-11-01');
    expect(at('docx', '2019-01-01')).toBe('2026-12-25');
    expect(at('exif', '2027-05-01')).toBe('2026-12-25');   // 相机钟不准
    expect(writtenOn({}, '2026-12-25')).toBe('2026-12-25');
  });
});

describe('② 每一件先把关', () => {
  const todo = (title, quote, due) => ({ kind: 'todo', title, quote, ...(due === undefined ? {} : { due }) });
  const take = (passage, said, ctx = {}) => newTodos(said, { passage, chunk_i: 0, from: '2026-12-25', today: '2026-12-25', ...ctx });
  const dueIn = (passage, due, ctx) => {
    const [t] = take(`交房租：${passage}`, [todo('交房租', '交房租', due)], ctx);
    return t ? t.due_date ?? null : 'none';
  };

  it('原句对得上才要，存的是原文里的原样', () => {
    const [t, ...rest] = take('- [ ] 给房东回个「电话」，问押金\n- 买牛奶', [
      todo('给房东回电话', '给房东回个电话，问押金'), todo('订机票', '订去大阪的机票'), todo('', '买牛奶'), todo('买牛奶', null), null, 'x', todo({}, '买牛奶'),
    ]);
    expect(rest).toEqual([]);
    expect(t).toEqual({ id: expect.stringMatching(/^todo_[\w-]{36}$/), title: '给房东回电话', quote: '给房东回个「电话」，问押金', chunk_i: 0, state: 'open' });
  });

  it('打了勾的、划掉的不要；看离它最近的那个框，前面没有才看后面', () => {
    const lines = ['- [x] 交水电', '- [X] 退押金', '☑ 约搬家公司', '~~买纸箱~~', '续签护照 ✅', '- [ ] 给房东回电话', '☐ 办居住证 ☑ 换锁芯', '□ 约体检', '- 换驾照'];
    const names = ['交水电', '退押金', '约搬家公司', '买纸箱', '续签护照', '给房东回电话', '办居住证', '换锁芯', '约体检', '换驾照'];
    const got = names.flatMap((n) => take(lines.join('\n'), [todo(n, n)]).map((t) => t.title));
    expect(got).toEqual(['给房东回电话', '办居住证', '约体检', '换驾照']);
    // 连方框一起抄来的
    const copied = ['- [x] 交水电', '[X] 退押金', '☑ 约搬家公司', '续签护照 ✅', '- [ ] 给房东回电话', '☐ 办居住证'];
    expect(copied.flatMap((q) => take(lines.join('\n'), [todo(q.replace(/[^\p{Script=Han}]/gu, ''), q)]).map((t) => t.quote))).toEqual(['给房东回电话', '办居住证']);
    expect(take('[ ] 办居住证 [x] 换锁芯', [todo('换锁芯', '[x] 换锁芯'), todo('办居住证', '[ ] 办居住证')]).map((t) => t.title)).toEqual(['办居住证']);
    expect(take('搬家的事\n- [x] 换锁芯', [todo('换锁芯', '搬家的事\n- [x] 换锁芯')])).toEqual([]);
  });

  it('日子：几月几日真写在这一段里才带，写法不拘', () => {
    for (const p of ['12 月 30 日前', '12月30号', '十二月三十日', '１２月３０日', '12/30', '12.30 之前', '2026-12-30', '2026/12/30', '2026.12.30', 'by Dec 30', 'December 30th', 'Dec. 30, 2026', '30 Dec', 'the 30th of December', '30/12', '30.12.2026']) {
      expect(dueIn(p, '12-30'), p).toBe('2026-12-30');
      expect(dueIn(p, '2026-12-30'), p).toBe('2026-12-30');
    }
    expect(dueIn('1 月 5 日', '01-05')).toBe('2027-01-05');
    expect(dueIn('一月五日', '1/5')).toBe('2027-01-05');
    expect(dueIn('Sept 9', '09-09', { from: '2026-08-01', today: '2026-08-01' })).toBe('2026-09-09');
    expect(dueIn('May 5', '05-05', { from: '2026-04-01', today: '2026-04-01' })).toBe('2026-05-05');
  });

  it('核不到的只留事、不留日子：明天、月底、只有几号、模型自己算的、不存在的日子', () => {
    for (const [p, due] of [['明天', '12-26'], ['月底前', '12-31'], ['30 号前', '12-30'], ['12 月 3 日', '12-30'], ['2 月 30 日', '02-30'], ['二月三日', '12-03'],
      ['12 月 30 日', '十二月三十日'], ['12 月 30 日', ''], ['12 月 30 日', null], ['12 月 30 日', 1230]]) {
      expect(dueIn(p, due), `${p} ← ${due}`).toBeNull();
    }
  });

  it('5/6：中文、日文是 5 月 6 日；英文里两头都说得通，不认；13/5 只有一种读法', () => {
    const [from, today] = ['2026-05-01', '2026-05-01'];
    const en = (text, due) => newTodos([todo('Pay rent', 'Pay rent', due)], { passage: `Pay rent by ${text}`, from, today })[0].due_date ?? null;
    expect(dueIn('5/6', '05-06', { from, today })).toBe('2026-05-06');
    expect(en('5/6', '05-06')).toBeNull();
    expect(en('5/6', '06-05')).toBeNull();
    expect(en('13/5', '05-13')).toBe('2026-05-13');
    expect(en('5/13', '05-13')).toBe('2026-05-13');
    expect(en('6/6', '06-06')).toBe('2026-06-06');
  });

  it('没写年份的取最近的一次；模型自己编的年份不认；写明的年份照写', () => {
    expect(dueIn('12 月 30 日', '2024-12-30')).toBe('2026-12-30');
    expect(dueIn('8 月 1 日', '08-01')).toBe('2027-08-01');
    expect(dueIn('2028 年 2 月 29 日', '2028-02-29')).toBe('2028-02-29');
    expect(dueIn('2 月 29 日', '02-29')).toBeNull();   // 明年没有这一天
  });

  it('已经过了的整件不问：写明了年份的、刚过去的、老照片上的', () => {
    expect(dueIn('2025 年 12 月 30 日', '2025-12-30')).toBe('none');
    expect(dueIn('12 月 20 日', '12-20')).toBe('none');
    expect(dueIn('12 月 30 日', '12-30', { from: '2027-01-02', today: '2027-01-02' })).toBe('none');
    expect(dueIn('3 月 20 日', '03-20', { from: '2025-03-10' })).toBe('none');
    expect(dueIn('12 月 25 日', '12-25')).toBe('2026-12-25');   // 就是今天的照问
  });

  it('一份至多 5 件，答过的也算；同一句、同一件事不再问', () => {
    const many = Array.from({ length: 9 }, (_, i) => `第${i + 1}件要办的事情`);
    const said = many.map((x) => todo(x, x));
    const first = take(many.join('\n'), said);
    expect(first.map((t) => t.title)).toEqual(many.slice(0, 5));
    expect(take(many.join('\n'), said, { known: first })).toEqual([]);
    expect(take(many.join('\n'), said, { known: first.slice(0, 3) }).map((t) => t.title)).toEqual(many.slice(3, 5));

    const known = [{ title: '交房租', quote: '12 月 30 日前交房租', state: 'declined' }];
    const passage = '12 月 30 日前交房租，给房东。\n记得交房租！\n约体检';
    expect(take(passage, [todo('把房租交了', '交房租，给房东'), todo('把房租给房东', '12月30日前交房租')], { known })).toEqual([]);
    expect(take(passage, [todo('交 房租', '记得交房租')], { known })).toEqual([]);
    expect(take(passage, [todo('约体检', '约体检')], { known })).toHaveLength(1);
    expect(take('把合同寄给 Dana，再约体检', [todo('约体检', '再约体检')], { known: [{ title: '寄合同', quote: '把合同寄给 Dana', state: 'open' }] })).toHaveLength(1);
  });

  it('一句话说了两件事，同一次里两件都要', () => {
    const line = '周五前把合同寄给 Dana，再约体检';
    expect(take(line, [todo('把合同寄给 Dana', line), todo('约体检', line), todo('约体检', line)]).map((t) => t.title)).toEqual(['把合同寄给 Dana', '约体检']);
  });
});

describe('③ 问你的那句话', () => {
  const meta = (n, state = 'open') => ({ todos: Array.from({ length: n }, (_, i) => ({ id: `t${i}`, title: `事${i}`, quote: `原句${i}`, state })) });
  const say = (n, lang) => todosToAsk(meta(n), { lang, today: '2026-12-25' })?.text;

  it('三种语言，一件和几件分开说', () => {
    expect(say(1, 'zh')).toBe('里面有一件待办，要加上吗？');
    expect(say(2, 'zh')).toBe('里面有两件待办，要加上吗？');
    expect(say(5, 'zh')).toBe('里面有五件待办，要加上吗？');
    expect(say(1, 'en')).toBe("There's one to-do in here. Add it?");
    expect(say(2, 'en')).toBe('There are two to-dos in here. Add them?');
    expect(say(1, 'ja')).toBe('この中にタスクが 1 件あります。追加しますか？');
    expect(say(3, 'ja')).toBe('この中にタスクが 3 件あります。追加しますか？');
  });

  it('只数还没答的；日子已经过了的不再问；没有要问的就是没有', () => {
    const open = meta(4);
    open.todos[0].state = 'added';
    open.todos[1].state = 'declined';
    open.todos[2].due_date = '2026-12-24';
    expect(todosToAsk(open, { lang: 'zh', today: '2026-12-25' })).toEqual({
      text: '里面有一件待办，要加上吗？', items: [{ id: 't3', title: '事3', due_date: null, quote: '原句3' }],
    });
    for (const m of [meta(0), meta(3, 'declined'), {}, null]) expect(todosToAsk(m, { lang: 'zh', today: '2026-12-25' })).toBeNull();
  });
});

describe('④ 你答了', () => {
  const meta = { id: 'src_1', todos: [
    { id: 'a', title: '交房租', due_date: '2026-12-30', quote: '交房租', state: 'open' },
    { id: 'b', title: '约体检', quote: '约体检', state: 'open' },
    { id: 'c', title: '买纸箱', quote: '买纸箱', state: 'declined' },
    { id: 'd', title: '退押金', due_date: '2026-12-20', quote: '退押金', state: 'open' },
  ] };
  const now = '2026-12-25T04:00:00.000Z';
  const fake = (rows) => ({ createTasks: vi.fn((_u, list) => list.map((t, i) => rows[i] ?? { id: `task-${t.title}`, created_at: now })), getTask: (_u, id) => (id ? { id } : null) });

  it('加上的照原样建、带「外来」记号；说得出是新建的还是本来就有的；不认识的、答过的、过期的编号跳过', async () => {
    const store = fake([{ id: 'old', created_at: '2026-12-01T00:00:00.000Z' }]);
    const answer = await answerTodos('u1', meta, { add: ['a', 'b', 'c', 'd', 'nope'], decline: ['b'] }, { store, today: '2026-12-25', now });
    expect(answer).toEqual({ added: [{ id: 'a', task_id: 'old', existed: true }, { id: 'b', task_id: 'task-约体检', existed: false }], declined: [] });
    const origin = { type: 'source', untrusted: true, source: { key: 'source:src_1' } };
    expect(store.createTasks.mock.calls).toEqual([['u1', [
      { title: '交房租', due_date: '2026-12-30', priority: 'medium', created_via: 'user', metadata: { origin } },
      { title: '约体检', due_date: null, priority: 'medium', created_via: 'user', metadata: { origin } },
    ]]]);
  });

  it('只说不要的不去碰待办；建不出来就什么都不记', async () => {
    const store = fake([]);
    expect(await answerTodos('u1', meta, { decline: ['a', 'c'] }, { store, today: '2026-12-25' })).toEqual({ added: [], declined: ['a'] });
    expect(store.createTasks).not.toHaveBeenCalled();
    expect(await answerTodos('u1', meta, { add: ['a'] }, { store: { ...store, getTask: async () => null }, today: '2026-12-25' })).toBeNull();
  });

  it('答过的记在原处，别的不动', () => {
    const after = settleTodos(meta.todos, { added: [{ id: 'a', task_id: 't1', existed: false }], declined: ['b'] }, now);
    expect(after[0]).toEqual({ ...meta.todos[0], state: 'added', task_id: 't1', decided_at: now });
    expect(after[1]).toEqual({ ...meta.todos[1], state: 'declined', decided_at: now });
    expect(after.slice(2)).toEqual(meta.todos.slice(2));
    expect(settleTodos(undefined, { added: [], declined: [] })).toEqual([]);
  });
});

describe('⑤ 从贴一段字到问你、到你答', () => {
  const store = Store();
  const routes = createRoutes(ported.host);
  const users = [];
  const U = (settings = {}) => {
    const u = store.createUser({ email: `todos-${randomUUID().slice(0, 8)}@example.com` });
    store.updateSettings(u.id, { language: 'zh', timezone: 'Asia/Singapore', ...settings });
    users.push(u.id);
    return u.id;
  };
  afterAll(() => { vi.useRealTimers(); for (const id of users) wipeUserMemory(id); });
  beforeEach(() => { llmCalls.length = 0; reply = () => []; vi.useFakeTimers({ now: new Date('2026-12-25T02:00:00Z'), toFake: ['Date'] }); });

  async function call(userId, method, path, body) {
    for (const r of routes) {
      const [a, b] = [r.path.split('/'), path.split('?')[0].split('/')];
      if (r.method !== method || a.length !== b.length || !a.every((s, i) => s.startsWith(':') || s === b[i])) continue;
      const sent = typeof body === 'function' ? body() : body === undefined ? [] : [Buffer.from(JSON.stringify(body))];
      const req = Object.assign(Readable.from(sent), { method, url: path, headers: {} });
      let status = 0; let out = '';
      const res = { req, writeHead(s) { status = s; }, setHeader() {}, end(x) { out += x ?? ''; } };
      const params = Object.fromEntries(a.flatMap((s, i) => (s.startsWith(':') ? [[s.slice(1), b[i]]] : [])));
      await r.handler(req, res, { u: new URL(path, 'http://local'), params, user: { id: userId } });
      return { status, body: JSON.parse(out) };
    }
    throw new Error(`no route ${method} ${path}`);
  }
  const ingest = (userId, id) => runSourceIngest({ id: `job-${id}`, user_id: userId, source_id: id }, { isCanceled: () => false });
  const paste = async (userId, text, fields = {}) => {
    const src = SourceStore.createSource(userId, { type: 'text', title: '贴的', origin: { chars: text.length }, ...fields }, Buffer.from(text, 'utf8'));
    await ingest(userId, src.id);
    return src.id;
  };
  const detail = async (u, id) => (await call(u, 'GET', `/v1/memory/sources/${id}`)).body;
  const TEXT = '搬家的事\n\n- [ ] 12 月 30 日前给房东回电话\n- [x] 约搬家公司\n- [ ] 去派出所办居住证\n\n新家在三楼，没有电梯。';
  const todo = (title, quote, due) => ({ kind: 'todo', title, quote, ...(due ? { due } : {}) });
  const mem = (content, quote) => ({ kind: 'memory', type: 'important_info', content, confidence: 0.9, quote });
  const SAID = [todo('给房东回电话', '12 月 30 日前给房东回电话', '12-30'), mem('新家在三楼没有电梯', '新家在三楼，没有电梯'), todo('约搬家公司', '约搬家公司'), todo('办居住证', '去派出所办居住证')];

  it('只调一次模型；待办不进候选、不算进挑出几条，另外在详情里问；列表和别处的资料样子不变', async () => {
    const u = U();
    reply = () => SAID;
    const id = await paste(u, TEXT);
    expect(llmCalls).toHaveLength(1);
    expect(store.listCaptures(u, { sourceId: id, limit: 50 }).map((c) => c.payload.content)).toEqual(['新家在三楼没有电梯']);
    const got = await detail(u, id);
    expect(got.candidates).toEqual({ pending: 1, total: 1 });
    expect(got.source.progress.candidates_created).toBe(1);
    expect(got.todos).toEqual({
      text: '里面有两件待办，要加上吗？',
      items: [
        { id: expect.any(String), title: '给房东回电话', due_date: '2026-12-30', quote: '12 月 30 日前给房东回电话' },
        { id: expect.any(String), title: '办居住证', due_date: null, quote: '去派出所办居住证' },
      ],
    });
    expect(got.source).not.toHaveProperty('todos');
    const list = (await call(u, 'GET', '/v1/memory/sources')).body;
    expect(JSON.stringify(list)).not.toContain('居住证');
    expect((await call(u, 'PATCH', `/v1/memory/sources/${id}`, { title: '搬家' })).body).not.toHaveProperty('todos');
  });

  it('没有待办的，详情一格都不多', async () => {
    const u = U();
    reply = () => [mem('新家在三楼没有电梯', '新家在三楼，没有电梯')];
    expect(Object.keys(await detail(u, await paste(u, TEXT)))).toEqual(['source', 'candidates']);
  });

  it('不要的记下来，下次不问；重新提取也不再问同一句', async () => {
    const u = U();
    reply = () => SAID;
    const id = await paste(u, TEXT);
    const [a, b] = (await detail(u, id)).todos.items;
    const said = await call(u, 'POST', `/v1/memory/sources/${id}/todos`, { decline: [a.id] });
    expect(said).toMatchObject({ status: 200, body: { added: [], todos: { text: '里面有一件待办，要加上吗？', items: [{ id: b.id }] } } });
    SourceStore.updateSource(u, id, { extract_cursor: null, extract_totals: null });
    reply = () => [todo('回房东电话', '给房东回电话'), todo('办居住证', '派出所办居住证')];
    await ingest(u, id);
    expect((await detail(u, id)).todos.items.map((t) => t.id)).toEqual([b.id]);
    expect(await call(u, 'POST', `/v1/memory/sources/${id}/todos`, { decline: [b.id] })).toEqual({ status: 200, body: { added: [] } });
    expect(await detail(u, id)).not.toHaveProperty('todos');
  });

  it('这套新装配里建不出待办（任务模块还没接）：回 503，不记「加过了」，下次照问', async () => {
    const u = U();
    reply = () => SAID;
    const id = await paste(u, TEXT);
    const ids = (await detail(u, id)).todos.items.map((t) => t.id);
    expect(await call(u, 'POST', `/v1/memory/sources/${id}/todos`, { add: ids })).toEqual({ status: 503, body: { error: 'tasks_unavailable' } });
    expect((await detail(u, id)).todos.items.map((t) => t.id)).toEqual(ids);
  });

  it('连点两下：第二下看得见第一下答了什么', async () => {
    const u = U();
    reply = () => SAID;
    const id = await paste(u, TEXT);
    const [a, b] = (await detail(u, id)).todos.items.map((t) => t.id);
    const path = `/v1/memory/sources/${id}/todos`;
    let first;
    const second = call(u, 'POST', path, async function* () { await first; yield Buffer.from(JSON.stringify({ add: [a, b] })); });   // 先到，字晚到
    first = call(u, 'POST', path, { decline: [a, b] });
    expect(await first).toEqual({ status: 200, body: { added: [] } });
    expect(await second).toEqual({ status: 200, body: { added: [] } });
    expect(SourceStore.getSource(u, id).todos.map((t) => t.state)).toEqual(['declined', 'declined']);
  });

  it('说不清要哪几件的 400；别人的、没有的 404', async () => {
    const u = U();
    reply = () => SAID;
    const id = await paste(u, TEXT);
    const path = `/v1/memory/sources/${id}/todos`;
    for (const body of [undefined, {}, { add: 'all' }, { add: [], decline: [] }]) expect((await call(u, 'POST', path, body)).status, JSON.stringify(body)).toBe(400);
    expect((await call(u, 'POST', path, { add: ['nope'] })).body.todos.items).toHaveLength(2);
    expect((await call(U(), 'POST', path, { add: ['nope'] })).status).toBe(404);
  });

  it('说明里只有你自己写的那几类多一段，还能记几件就问几件，问满了不再问；语言那句还是最后一句', async () => {
    const u = U();
    const para = (n) => `第 ${n} 段。${'这里是把长度撑过分块阈值的填充文字。'.repeat(90)}`;
    const text = [1, 2, 3, 4, 5].map((n) => `${para(n)}\n\n要办第${n}批的甲事\n要办第${n}批的乙事`).join('\n\n');
    reply = (chunk) => [...chunk.matchAll(/要办第(\d)批的(.)事/g)].map((m) => todo(m[0], m[0]));
    const id = await paste(u, text);
    const asked = llmCalls.map((c) => Number(/最多 (\d) 项，不占前面那 8 项的名额/.exec(c.system)?.[1] ?? 0));
    expect(asked[0]).toBe(5);
    expect(asked.at(-1)).toBe(0);
    expect(new Set(asked)).toEqual(new Set([5, 3, 1, 0]));
    expect(asked).toEqual([...asked].sort((x, y) => y - x));
    expect((await detail(u, id)).todos.items).toHaveLength(5);
    for (const c of llmCalls) expect(c.system.split('\n').at(-1)).toContain('请用简体中文撰写所有输出文本');

    llmCalls.length = 0;
    reply = () => [todo('给房东回电话', '12 月 30 日前给房东回电话')];
    const mail = await paste(u, TEXT, { origin: { channel: 'forward', external: { kind: 'email', id: '<1@x>' } } });
    const page = await paste(u, TEXT, { origin: { url: 'https://example.com/a' } });
    const html = await paste(u, `<!doctype html><title>搬家</title><p>${TEXT.replace(/\n/g, '</p><p>')}</p><p>${'别的内容。'.repeat(40)}</p>`, { type: 'file', origin: { filename: '存下来的.txt' } });
    const kindle = await paste(u, 'Book One (Author)\n- Your Highlight on page 3 | Added on Monday, May 5, 2025 9:00:00 AM\n\n12 月 30 日前给房东回电话\n==========\nBook One (Author)\n- Your Highlight on page 4 | Added on Monday, May 5, 2025 9:01:00 AM\n\n第二条标注\n==========\n', { type: 'file', origin: { filename: 'My Clippings.txt' } });
    expect(SourceStore.getSource(u, kindle).title).toBe('贴的');
    expect(SourceStore.getSource(u, kindle).parsed.exported).toBe(true);
    expect(llmCalls).toHaveLength(4);
    for (const c of llmCalls) expect(c.system).not.toContain('"todo"');
    for (const x of [mail, page, html, kindle]) expect(await detail(u, x)).not.toHaveProperty('todos');
  });

  it('预览那一步不问；真开始提取才问', async () => {
    const u = U();
    reply = () => SAID;
    const id = await paste(u, TEXT, { preview: { state: 'requested' } });
    expect(llmCalls[0].system).not.toContain('"todo"');
    expect(SourceStore.getSource(u, id).preview.sample.map((s) => s.content)).toEqual(['新家在三楼没有电梯']);
    expect(await detail(u, id)).not.toHaveProperty('todos');
  });

  it('问模型的那一会儿你先答了前一段的：不会被盖回去', async () => {
    const u = U();
    const para = `${'这里是把长度撑过分块阈值的填充文字。'.repeat(120)}`;
    let id = null;
    reply = async (chunk) => {
      if (chunk.includes('去派出所办居住证')) {
        const [first] = (await detail(u, id)).todos.items;
        await call(u, 'POST', `/v1/memory/sources/${id}/todos`, { decline: [first.id] });
        return [todo('办居住证', '去派出所办居住证')];
      }
      return chunk.includes('给房东回电话') ? [todo('给房东回电话', '给房东回电话')] : [];
    };
    const src = SourceStore.createSource(u, { type: 'text', title: '贴的', origin: {} }, Buffer.from(`给房东回电话\n\n${para}\n\n${para}\n\n去派出所办居住证`, 'utf8'));
    id = src.id;
    await ingest(u, id);
    expect(SourceStore.getSource(u, id).todos.map((t) => [t.title, t.state])).toEqual([['给房东回电话', 'declined'], ['办居住证', 'open']]);
  });

  it('日子按你那边的今天算：新加坡已经 26 号，25 号那件就过了', async () => {
    vi.setSystemTime(new Date('2026-12-25T17:00:00Z'));
    reply = () => [todo('去派出所办居住证', '去派出所办居住证'), todo('给房东回电话', '12 月 25 日给房东回电话', '12-25')];
    const text = '12 月 25 日给房东回电话\n\n去派出所办居住证';
    const sg = U();
    const la = U({ timezone: 'America/Los_Angeles', language: 'en' });
    expect((await detail(sg, await paste(sg, text))).todos.items.map((t) => t.title)).toEqual(['去派出所办居住证']);
    const id = await paste(la, text);
    expect((await detail(la, id)).todos.text).toBe('There are two to-dos in here. Add them?');
    vi.setSystemTime(new Date('2026-12-26T17:00:00Z'));
    expect((await detail(la, id)).todos.items.map((t) => t.title)).toEqual(['去派出所办居住证']);
  });
});
