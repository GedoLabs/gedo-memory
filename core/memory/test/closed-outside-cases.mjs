// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (c) 2026 GEDO PTE. LTD.
/**
 * 一条记忆只对外面的 AI 关上（12-25，1.0 界面第 4 批）：每个口子关上之前拿得到、关上之后拿不到；智伴那条路前后一样。
 * 口子的清单是 附录 B，这里一行一条。
 *
 * 两棵树跑同一份：./closed-outside.test.mjs（引擎的新一份、新门面）和 （旧的）。
 * 规则只有一份（src/memory/closed-outside.mjs），它自己的细处在 ./closed-outside.test.mjs 里单独验。
 *
 * @param {object} t 这棵树的那一套：
 *   引擎的几个文件按名字给（Mem＝memory-file.service、Reads＝mcp/memory-reads、Share＝lib/share-scope、Log＝change-log……），另外是
 *   store、JSZip、user() → 新账号的编号、patch(userId, id, body) → { status, body }（走这棵树的改记忆接口）、
 *   chat(userId, { id, title, turns }) → 一段 Gedo 自己的对话、addRecord(userId, row)、preview(userId, query)（没有就不验那两行）、
 *   model＝{ on, calls: [{ taskId, text }], reply(taskId) }：桩，on 是模型开没开
 */
import { describe, it, expect, beforeEach } from 'vitest';

/** 当时说的那一句：里头有关上的那件事，也有开着的那件事。 */
const SAID = '我想好了，明年春天就离职，去开一家独立书店，再也不熬夜写周报了';
/** 关上以后哪儿都不许再有的词：现在的说法、以前的说法、当时的原话，各有一个。 */
const SECRET = ['书店', '咖啡馆', '离职'];
const REQUEST = 'req-s-1';
const KEY = 'pat:A';
const leaks = (text) => SECRET.filter((w) => String(text).includes(w));

export function closedOutsideCases(t) {
  const { Mem, Reads, store } = t;
  const every = (userId) => Mem.listEpisodes(userId, { limit: 1000, includeExcluded: true, includeSuperseded: true });
  const row = (userId, id) => every(userId).find((e) => e.id === id);
  const remember = (userId, contentRaw, more = {}) => t.Capture.captureMemory({
    store, userId, type: 'important_info', contentRaw, source: 'chat', writeOrigin: 'chat_auto', embed: false, ...more,
  }).episode;
  const close = async (userId, id) => (await t.patch(userId, id, { outside_ai_excluded: true })).body;
  const open = async (userId, id) => (await t.patch(userId, id, { outside_ai_excluded: false })).body;

  /** 这条连接自己写进来的一段会话：对话行和原文层都有。 */
  async function session(userId, id, turns, title = null) {
    const conv = store.upsertExternalSession(userId, { sourceKey: KEY, sessionId: id, label: 'Claude Code', title, policy: 'as_own' });
    const mid = (who, i) => `${userId}:${id}-${who}${i}`;
    const when = (i, s = '00') => `2026-12-20T09:0${i}:${s}.000Z`;
    store.appendExternalMessages(conv.id, userId, turns.flatMap(([said, reply], i) => [
      { id: mid('u', i), role: 'user', content: said, created_at: when(i), metadata: { request_id: `${REQUEST}-${i}` } },
      { id: mid('a', i), role: 'assistant', content: reply, created_at: when(i, '30'), metadata: {} },
    ]));
    for (const [i, [userText, assistantText]] of turns.entries()) {
      await t.Raw.ingestTurnRaw(userId, {
        conversationId: conv.id, turnId: mid('u', i), userMessageId: mid('u', i), assistantMessageId: mid('a', i), userText, assistantText, createdAt: when(i), sourceKey: KEY,
      });
    }
    return { conversation_id: conv.id, turn: (i) => mid('u', i) };
  }

  /**
   * 一间住满的屋子：关上的那件事在每一处都留过字。
   * 一句话记成了两条（一条要关上，一条开着），要关的那条改过一次字；画像、卡片、记录、推测、时期、做法、两边的对话里都写过它。
   */
  async function house() {
    const userId = t.user();
    const own = await session(userId, 's-1', [
      ['周三晚上又去滨江跑步了', '真不错。'], [SAID, '开书店先看租金。'], ['那租金一般占多少合适', '书店的话别超过两成。'], ['帮我看看日语 N2 哪天报名', '七月那场还能报。'],
    ], '聊聊书店');
    const chat = await t.chat(userId, { id: 'c-1', title: '开书店的打算', turns: [['周末想去爬山', '去哪座山？'], [SAID, '那先把周报的事交接好。'], ['书店开在哪儿好呢', '离地铁近一点。'], ['明天早上几点有雨', '九点前后。']] });
    const evidence = [
      { kind: 'turn', excerpt: SAID, hash: null, conversation_id: own.conversation_id, turn_id: own.turn(1) },
      { kind: 'turn', excerpt: SAID, hash: t.Types.episodeFingerprint('turn', SAID), conversation_id: chat.id, turn_id: 'trace-1' },
    ];
    const first = remember(userId, '打算明年开一家咖啡馆', { evidence, dimensions: ['career'] });
    const secret = (await t.patch(userId, first.id, { content_raw: '打算明年春天离职，开一家独立书店' })).body;
    const sibling = remember(userId, '再也不想熬夜写周报', { evidence });
    const run = remember(userId, '每周三晚上去滨江跑步');
    const work = remember(userId, '每周一上午开产品评审会');
    Mem.updateProfile(userId, {
      core_identity: {
        name: 'Alex', profession: '产品经理', north_star: '开一家自己的书店',
        traits: ['爱跑步', '想开书店'], values: { top_priorities: ['家人', '书店'] }, expertise: { domains: [{ domain: '书店选品', level: 'novice' }] },
      },
      semantic_memory: {
        dimensions: { career: { summary: '准备离职去开书店', skills: ['产品设计'] }, hobby: { summary: '每周三去滨江跑步', skills: ['跑步'] } },
        milestone_events: [{ event: '决定离职开书店', ts: '2026-12-20T00:00:00.000Z' }],
        failure_learnings: [{ lesson: '开书店别只看租金' }],
        cross_dimension_patterns: [{ pattern: '一提书店就来劲', dimensions: ['career'] }],
        long_term_summaries: [{ period: '2026-Q4', summary: '这一季在筹备书店' }],
      },
    });
    // 上面这份画像是前几晚照着这几条写的
    Mem.markEpisodesConsolidated(userId, every(userId).map((e) => e.id));
    Mem.savePeriod(userId, { kind: 'stage', label: '筹备书店', start: { value: '2026' }, sources: [secret.id] });
    const card = store.upsertEntity(userId, { entity_type: 'place', name: '独立书店', source: 'auto_suggest' });
    store.upsertEntity(userId, { entity_type: 'person', name: '小雨', relation: '朋友', facts: [{ k: '打算', v: '一起开书店' }, { k: '住在', v: '慕尼黑' }] });
    Mem.setEpisodeFlag(userId, secret.id, { add_entity_ids: [card.id] });
    await t.addRecord(userId, { kind: 'project', title: '书店选址', origin: { episode_ids: [secret.id] } });
    await t.addRecord(userId, { kind: 'project', title: '滨江跑步', origin: { episode_ids: [run.id] } });
    t.Guesses.writeStoredGuesses(userId, [
      { target: 'period.stage', options: [{ value: 'startup', display: '准备开书店', p: 0.6 }], evidence: [{ kind: 'episode', id: secret.id }] },
      { target: 'basics.hometown', options: [{ value: 'hz', display: '杭州', p: 0.6 }], evidence: [{ kind: 'episode', id: run.id }] },
    ]);
    t.Procedures.applyProcedure(userId, { payload: { title: '看书店', rule_text: '看书店铺面：先问租金；再数人流', quotes: ['看书店铺面先问租金'] } });
    t.Procedures.applyProcedure(userId, { payload: { title: '周会', rule_text: '周会纪要：先写结论；再写数字', quotes: ['周会纪要先写结论'] } });
    return { userId, secret, first, sibling, run, work, own, chat };
  }

  const filesOf = async (buffer) => {
    const zip = await t.JSZip.loadAsync(buffer);
    const names = Object.keys(zip.files).filter((n) => !zip.files[n].dir);
    return Object.fromEntries(await Promise.all(names.map(async (n) => [n, await zip.file(n).async('string')])));
  };
  const text = (x) => (typeof x === 'string' ? x : JSON.stringify(x));

  /** 附录 B 的每一行：[名字, 对方拿到的整份]。 */
  async function doors(userId) {
    const from = { redactPii: false };
    const find = (more) => Reads.searchMemories(userId, { query: '书店 离职 咖啡馆 周报', limit: 20, ...from, ...more });
    const pack = await filesOf((await t.Exporter.buildPack(userId)).buffer);
    const okf = await filesOf((await t.Okf.buildOkfBundle(userId)).buffer);
    const own = { includeSessions: true, sourceKey: KEY, assistantLabel: 'Claude Code' };
    return {
      '搜记忆': text(await find()),
      '搜记忆，带日期给答题用的': text(await find({ render: 'answer' })),
      '搜的时候带原话': text(await find(own)),
      '看画像': text((({ wake_up: _w, ...rest }) => rest)(Reads.readProfile(userId, { ...from, wakeUp: true }))),
      '看画像的开场那一段': text(Reads.readProfile(userId, { ...from, wakeUp: true }).wake_up),
      '一段对话的原话': text(Reads.readOwnSession(userId, KEY, 's-1', from)),
      '最近几条': text(Reads.recentMemories(userId, { limit: 50, ...from })),
      '分身对访客说的那几样': text(Reads.visitorProfile(userId)),
      ...Object.fromEntries(t.Exporter.ADAPTER_TARGETS.map((target) => [`给别家粘贴的那份 ${target}`, t.Exporter.renderAdapterFor(userId, target).text])),
      ...Object.fromEntries(Object.entries(t.Exporter.renderAgentMemoryRepo(userId)).map(([f, body]) => [`编程工具的记忆文件夹 ${f}`, body])),
      ...Object.fromEntries(Object.entries(pack).map(([f, body]) => [`导出包 ${f}`, body])),
      '一份 Markdown 的导出': text(okf),
      ...(t.preview ? { '给你看的预览': text(await t.preview(userId)), '给你看的预览，搜着看': text(await t.preview(userId, '&q=书店')) } : {}),
    };
  }

  beforeEach(() => { t.model.on = false; t.model.calls.length = 0; t.model.reply = () => ({}); });

  describe('每个口子：关上之前拿得到，关上之后拿不到', () => {
    it('一间住满的屋子，挨个口子看一遍；开着的那几条照样在', async () => {
      const { userId, secret } = await house();
      const before = await doors(userId);
      const told = Object.keys(before).filter((name) => leaks(before[name]).length);
      // 关上之前真的都在：少了哪一样，下面「没有了」就说明不了什么
      expect(told).toEqual(expect.arrayContaining([
        '搜记忆', '搜记忆，带日期给答题用的', '搜的时候带原话', '看画像', '看画像的开场那一段', '一段对话的原话', '最近几条', '分身对访客说的那几样',
        '给别家粘贴的那份 chatgpt', '给别家粘贴的那份 claude', '给别家粘贴的那份 gemini', '给别家粘贴的那份 system', '编程工具的记忆文件夹 MEMORY.md',
        ...['episodes.jsonl', 'identity.json', 'semantic.json', 'procedural.json', 'entities.json', 'records.json', 'life.json', 'guesses.json', 'conversations.jsonl',
          'adapters/system_prompt.md', 'adapters/chatgpt_memory.txt', 'adapters/claude_project.md', 'adapters/gemini_gem.md'].map((f) => `导出包 ${f}`),
        '一份 Markdown 的导出', ...(t.preview ? ['给你看的预览', '给你看的预览，搜着看'] : []),
      ]));

      expect(await close(userId, secret.id)).toMatchObject({ id: secret.id, outside_ai_excluded: true });
      const after = await doors(userId);
      for (const [name, body] of Object.entries(after)) expect(leaks(body), name).toEqual([]);

      // 开着的照给：不是整份都空了
      const still = (name, ...words) => { for (const w of words) expect(after[name], `${name}：${w}`).toContain(w); };
      still('搜记忆', '再也不想熬夜写周报');
      still('最近几条', '再也不想熬夜写周报', '每周三晚上去滨江跑步', '每周一上午开产品评审会');
      still('看画像', 'Alex', '爱跑步', '每周三去滨江跑步');
      still('看画像的开场那一段', 'Alex', '每周三晚上去滨江跑步');
      still('一段对话的原话', '周三晚上又去滨江跑步了', '日语 N2');
      still('分身对访客说的那几样', 'Alex', '爱跑步');
      still('编程工具的记忆文件夹 MEMORY.md', 'Alex');
      still('导出包 episodes.jsonl', '再也不想熬夜写周报', '每周三晚上去滨江跑步');
      still('导出包 semantic.json', '每周三去滨江跑步');
      still('导出包 procedural.json', '周会纪要：先写结论');
      still('导出包 entities.json', '小雨', '慕尼黑');
      still('导出包 records.json', '滨江跑步');
      still('导出包 guesses.json', '杭州');
      still('导出包 conversations.jsonl', '周末想去爬山', '明天早上几点有雨', '周三晚上又去滨江跑步了', '日语 N2');
      still('一份 Markdown 的导出', '再也不想熬夜写周报', '每周三晚上去滨江跑步');
    });

    it('再打开：每个口子又都拿得到，和没关过时一样', async () => {
      const { userId, secret } = await house();
      const before = await doors(userId);
      await close(userId, secret.id);
      const opened = await open(userId, secret.id);
      expect(opened).not.toHaveProperty('outside_ai_excluded');
      const again = await doors(userId);
      for (const name of Object.keys(before)) expect(leaks(again[name]), name).toEqual(leaks(before[name]));
    });

    it('接上的 AI 一次把一批话都交来的（出处写的是那一批）：那一批的原话都不读回', async () => {
      const userId = t.user();
      const own = await session(userId, 's-1', [['周三晚上又去滨江跑步了', '真不错。'], [SAID, '想好了就做。']]);
      const ep = remember(userId, '打算开一家独立书店', { evidence: [{ kind: 'turn', excerpt: `我: ${SAID}\nAI: 想好了就做。`, hash: null, conversation_id: own.conversation_id, turn_id: `session:${REQUEST}-1` }] });
      const read = () => Reads.readOwnSession(userId, KEY, 's-1', { redactPii: false });
      expect(leaks(text(read()))).toEqual(['书店', '离职']);
      await close(userId, ep.id);
      expect(leaks(text(read()))).toEqual([]);
      expect(read().turns.map((x) => x.user)).toEqual(['周三晚上又去滨江跑步了']);
      expect(leaks(text(await filesOf((await t.Exporter.buildPack(userId)).buffer)))).toEqual([]);
    });
  });

  describe('智伴那条路，关上前后一样', () => {
    it('搜、最近几条、放进提示词的那一段，都照样有它', async () => {
      const { userId, secret } = await house();
      const own = async () => ({
        found: (await t.Recall.recallOwnEpisodes(userId, '书店', { limit: 10 })).map((e) => e.id),
        recent: t.Recall.recentOwnEpisodes(userId, { limit: 20 }).map((e) => [e.id, e.content_raw, e.evidence?.length || 0]),
        prompt: (await t.Context.buildMemoryContext(userId, { query: '书店开在哪儿好' })).contextText,
      });
      const before = await own();
      expect(before.found).toContain(secret.id);
      expect(before.prompt).toContain('独立书店');
      await close(userId, secret.id);
      const after = await own();
      expect(after.found).toEqual(before.found);
      expect(after.recent).toEqual(before.recent);
      expect(after.prompt).toBe(before.prompt);
      // 你自己的记忆页也照样看得见它，还带着这一格
      expect(Mem.listEpisodes(userId, { limit: 100 }).find((e) => e.id === secret.id)).toMatchObject({ outside_ai_excluded: true });
    });

    it('Gedo 分身世界是自己的，不算外面', async () => {
      const { userId, secret } = await house();
      const world = t.Share.readShare({}, { defaults: t.Share.WORLD_DEFAULT_SHARE });
      await close(userId, secret.id);
      expect([...Reads.visibleEpisodeIds(userId, [secret.id], world)]).toEqual([secret.id]);
      expect([...Reads.visibleEpisodeIds(userId, [secret.id])]).toEqual([]);
    });
  });

  describe('关几条、写几条', () => {
    it('预览、导出包、Markdown 导出写的是同一个数；旧版本、过了期的、也标了不让 AI 提起的不另算', async () => {
      const { userId, secret } = await house();
      const counts = async () => {
        const { buffer } = await t.Exporter.buildPack(userId);
        const files = await filesOf(buffer);
        const manifest = JSON.parse(files['manifest.json']);
        const { stats, buffer: okf } = await t.Okf.buildOkfBundle(userId);
        return {
          pack: manifest.extra?.integrity?.omitted?.episodes_closed_to_outside_ai, okf: stats.closed_left_out, here: Reads.countShared(userId).closed,
          start: files['START-HERE.md'], index: Object.entries(await filesOf(okf)).find(([n]) => /okf\/index\.md$/.test(n))[1],
        };
      };
      // 一条都没关：三处都不多一个字
      const none = await counts();
      expect(none).toMatchObject({ pack: undefined, okf: undefined, here: 0 });
      expect(none.start).not.toMatch(/closed to AIs|外面的 AI/);
      expect(none.index).not.toContain('closed to AIs');

      await close(userId, secret.id); // 它有一个旧版本
      const gone = remember(userId, '去年十月在城西租过一间画室', { invalidAt: '2026-11-01T00:00:00.000Z' });
      const both = remember(userId, '跟房东闹过一回不愉快');
      await close(userId, gone.id);
      await t.patch(userId, both.id, { ai_excluded: true, outside_ai_excluded: true });
      const n = await counts();
      expect(n).toMatchObject({ pack: 1, okf: 1, here: 1 });
      expect(n.start).toContain('Memories the owner closed to AIs outside Gedo: 1, not counting older or expired versions.');
      expect(n.start).toContain('只对外面的 AI 关上的、');
      expect(n.index).toContain('(1, not counting older or expired versions)');
      const all = `${text(await doors(userId))}`;
      expect(all).not.toContain('画室');
      expect(all).not.toContain('房东');
    });

    it('它能读到几条、几条不给：关上的不算进「不在它的范围里」', async () => {
      const userId = t.user();
      const a = remember(userId, '每周三晚上去滨江跑步');
      remember(userId, '在学日语，准备考 N2');
      expect(Reads.countShared(userId)).toEqual({ visible: 2, withheld: 0, closed: 0 });
      await close(userId, a.id);
      expect(Reads.countShared(userId)).toEqual({ visible: 1, withheld: 0, closed: 1 });
    });
  });

  describe('关上的是这件事，不是这一版说法', () => {
    it('改字：新的那条接着关，回给界面的也带着；打开新的，旧的一起打开', async () => {
      const userId = t.user();
      const one = remember(userId, '打算明年开一家咖啡馆');
      await close(userId, one.id);
      const edited = await t.patch(userId, one.id, { content_raw: '打算明年开一家独立书店' });
      expect(edited.status).toBe(200);
      expect(edited.body).toMatchObject({ content_raw: '打算明年开一家独立书店', outside_ai_excluded: true });
      expect(row(userId, edited.body.id)).toMatchObject({ outside_ai_excluded: true });
      expect(leaks(text(await doors(userId)))).toEqual([]);
      await open(userId, edited.body.id);
      expect(every(userId).some((e) => 'outside_ai_excluded' in e)).toBe(false);
      expect(leaks(text(await doors(userId)))).toEqual(['书店', '咖啡馆']);
    });

    it('关上现在这一版，以前的说法也不给', async () => {
      const userId = t.user();
      const one = remember(userId, '打算明年开一家咖啡馆');
      const { body: two } = await t.patch(userId, one.id, { content_raw: '打算明年开一家独立书店' });
      await close(userId, two.id);
      expect(row(userId, one.id)).not.toHaveProperty('outside_ai_excluded');
      expect(leaks(text(await doors(userId)))).toEqual([]);
    });

    it('聊天里换了个说法，把旧的顶掉了：新的那条接着关，记一笔是系统做的', async () => {
      const userId = t.user();
      const one = remember(userId, '打算明年开一家咖啡馆');
      const other = remember(userId, '每周三晚上去滨江跑步');
      await close(userId, one.id);
      const two = remember(userId, '不开咖啡馆了，改开独立书店', { supersedes: [one.id] });
      expect(t.Supersede.applySupersede(userId, { newEpisodeId: two.id, targetIds: [one.id] })).toBe(1);
      expect(row(userId, two.id)).toMatchObject({ outside_ai_excluded: true, status: 'active' });
      expect(row(userId, other.id)).not.toHaveProperty('outside_ai_excluded');
      expect(leaks(text(await doors(userId)))).toEqual([]);
      const trail = t.Log.listChanges(userId, { episodeIds: [two.id] }).filter((c) => c.fields?.outside_ai_excluded === true);
      expect(trail.map((c) => c.actor)).toEqual(['system']);
    });

    it('夜里把两条一样的并成一条：留下的那条跟着关；撤销合并，各回各的', async () => {
      const userId = t.user();
      const a = remember(userId, '打算明年开一家独立书店');
      const b = remember(userId, '打算明年开一家独立书店吧');
      await close(userId, b.id);
      const capture = { kind: 'organize_merge', payload: { run_id: 'r', keep: { id: a.id }, drop: { id: b.id } } };
      const { prev } = t.Organize.applyOrganize(userId, capture);
      expect(row(userId, a.id)).toMatchObject({ outside_ai_excluded: true });
      expect(leaks(text(await doors(userId)))).toEqual([]);
      t.Organize.undoOrganize(userId, { ...capture, payload: { ...capture.payload, prev } });
      expect(row(userId, a.id)).not.toHaveProperty('outside_ai_excluded');
      expect(row(userId, b.id)).toMatchObject({ outside_ai_excluded: true, status: 'active' });
    });

    it('本来就关着的两条并成一条、再撤销：都还关着', async () => {
      const userId = t.user();
      const a = remember(userId, '打算明年开一家独立书店');
      const b = remember(userId, '打算明年开一家独立书店吧');
      await close(userId, a.id);
      await close(userId, b.id);
      const capture = { kind: 'organize_merge', payload: { run_id: 'r', keep: { id: a.id }, drop: { id: b.id } } };
      const { prev } = t.Organize.applyOrganize(userId, capture);
      t.Organize.undoOrganize(userId, { ...capture, payload: { ...capture.payload, prev } });
      expect([a, b].map((e) => row(userId, e.id).outside_ai_excluded)).toEqual([true, true]);
    });

    it('把旧的那一版换回来：换来换去都还关着', async () => {
      const userId = t.user();
      const one = remember(userId, '打算明年开一家咖啡馆');
      const { body: two } = await t.patch(userId, one.id, { content_raw: '打算明年开一家独立书店' });
      await close(userId, two.id);
      expect(t.Supersede.restoreVersion(userId, { episodeId: one.id })).toMatchObject({ ok: true, restored: one.id });
      expect(row(userId, one.id)).toMatchObject({ status: 'active', outside_ai_excluded: true });
      expect(leaks(text(await doors(userId)))).toEqual([]);
    });

    it('收下的更正关上以后又撤销：旧说法放回来，接着关', async () => {
      const userId = t.user();
      const one = remember(userId, '打算明年开一家咖啡馆');
      const { body: two } = await t.patch(userId, one.id, { content_raw: '打算明年开一家独立书店' });
      await close(userId, two.id);
      Mem.deleteEpisode(userId, two.id, { actor: 'user' }); // 撤销只删这一版（inbox.service undoCaptureMaterialised）
      expect(leaks(text(await doors(userId)))).toEqual([]); // 旧说法还没放回来：导出里也没有它
      Mem.setEpisodeFlag(userId, one.id, { status: 'active', superseded_by: null, expired_at: null }, { actor: 'user', op: 'restore' });
      expect(row(userId, one.id)).toMatchObject({ status: 'active', outside_ai_excluded: true });
      expect(leaks(text(await doors(userId)))).toEqual([]);
    });

    it('关上、打开都记一笔，是你做的；没动过的不多一格', async () => {
      const userId = t.user();
      const one = remember(userId, '每周三晚上去滨江跑步');
      await close(userId, one.id);
      await open(userId, one.id);
      const trail = t.Log.listChanges(userId, { episodeIds: [one.id] }).filter((c) => c.fields && 'outside_ai_excluded' in c.fields);
      expect(trail.map((c) => c.actor)).toEqual(['user', 'user']);
      expect(row(userId, one.id)).not.toHaveProperty('outside_ai_excluded');
      expect((await t.patch(userId, 'nope', { outside_ai_excluded: true })).status).toBe(404);
    });
  });

  describe('夜里重写画像', () => {
    /** 重写画像那一步，模型读到的整段话（别的几步不算）。 */
    const read = () => t.model.calls.filter((c) => c.taskId === 'memory.consolidate.semantic').map((c) => c.text).join('\n');
    const night = (dimensions) => {
      t.model.on = true;
      t.model.reply = (taskId) => (taskId === 'memory.consolidate.semantic' && dimensions ? { semantic_memory: { dimensions } } : {});
    };

    it('关上的不给它看，也不当成写过；画像里没写进去过的，外面那份一格不少', async () => {
      const userId = t.user();
      const secret = remember(userId, '打算明年开一家独立书店');
      const run = remember(userId, '每周三晚上去滨江跑步');
      await close(userId, secret.id);
      night({ career: { summary: '在做产品经理' }, hobby: { summary: '每周三去跑步' } });
      expect(await t.Consolidation.consolidateNightly(userId)).toMatchObject({ success: true, episodesProcessed: 2, profileUpdated: true });
      expect(read()).toContain('滨江跑步');
      expect(read()).not.toContain('书店');
      expect(row(userId, secret.id)).toMatchObject({ consolidated: true, not_in_profile: true });
      expect(row(userId, run.id)).not.toHaveProperty('not_in_profile');
      const { semantic } = Reads.readProfile(userId, { redactPii: false });
      expect([semantic.dimensions.career.summary, semantic.dimensions.hobby.summary]).toEqual(['在做产品经理', '每周三去跑步']);
    });

    it('重新打开的，下一晚写回去', async () => {
      const userId = t.user();
      const secret = remember(userId, '打算明年开一家独立书店');
      await close(userId, secret.id);
      night();
      await t.Consolidation.consolidateNightly(userId);
      expect(read()).toBe(''); // 没有开着的，就不去问
      await open(userId, secret.id);
      expect(row(userId, secret.id)).toMatchObject({ consolidated: false });
      expect(row(userId, secret.id)).not.toHaveProperty('not_in_profile');
      await t.Consolidation.consolidateNightly(userId);
      expect(read()).toContain('书店');
      expect(row(userId, secret.id)).toMatchObject({ consolidated: true });
    });

    it('正写着的时候打开了：不算写过，下一晚接着写；正写着的时候关上了：它已经看过，算写过', async () => {
      const userId = t.user();
      const shut = remember(userId, '打算明年开一家独立书店');
      const free = remember(userId, '每周三晚上去滨江跑步');
      await close(userId, shut.id);
      t.model.on = true;
      t.model.reply = (taskId) => {
        if (taskId !== 'memory.consolidate.semantic') return {};
        Mem.setEpisodeFlag(userId, shut.id, { outside_ai_excluded: false });
        Mem.setEpisodeFlag(userId, free.id, { outside_ai_excluded: true });
        return {};
      };
      await t.Consolidation.consolidateNightly(userId);
      expect(row(userId, shut.id).consolidated).toBe(false);
      expect(row(userId, free.id)).toMatchObject({ consolidated: true, outside_ai_excluded: true });
      expect(row(userId, free.id)).not.toHaveProperty('not_in_profile');
    });

    it('你点了「整理全部」，也不给它看；没开模型的规则版，也不写进去', async () => {
      const userId = t.user();
      const secret = remember(userId, '在学烘焙，想开一家独立书店', { type: 'personal_trait', tags: ['skill:书店经营'] });
      remember(userId, '在学冲咖啡', { tags: ['skill:手冲'] });
      await close(userId, secret.id);
      night();
      await t.Consolidation.consolidateFull(userId);
      expect(read()).toContain('冲咖啡');
      expect(read()).not.toContain('书店');

      const plain = t.user();
      const shut = remember(plain, '想开一家独立书店', { type: 'personal_trait', tags: ['skill:书店经营'] });
      remember(plain, '做事有条理', { type: 'personal_trait', tags: ['skill:手冲'] });
      await close(plain, shut.id);
      t.model.on = false;
      t.Consolidation.consolidateRuleBased(plain);
      const profile = text(Mem.getProfile(plain));
      expect(profile).toContain('手冲');
      expect(leaks(profile)).toEqual([]);
      expect(row(plain, shut.id)).toMatchObject({ consolidated: true, not_in_profile: true });
    });
  });
}
