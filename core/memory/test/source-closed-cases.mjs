// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (c) 2026 GEDO PTE. LTD.
/**
 * 不发给模型的资料，里面写的字不给模型（12-25）：判法只有 source-store 的 closedToAi 一处，原文层、给外面 AI 的那一份、
 * 知识综述都问它。同一套用例对两棵树各跑一遍。
 * 从对话里一路走到模型（两种接线）。
 *
 * mods：{ SourceStore, Raw, Mem, Reads, mindmapService }；user() 建号回 id；asked 是综述发给模型的请求。
 */
export const CODING = Object.freeze({ type: 'chat_export', platform: 'claude_code' });

/** 这份资料的各种样子 → 关没关，为什么。 */
export const JUDGED = [
  ['没有这份', null, null],
  ['没标过', {}, null],
  ['普通', { privacy_level: 'normal' }, null],
  ['私密', { privacy_level: 'private' }, null],
  ['敏感', { privacy_level: 'sensitive' }, 'sensitive'],
  ['敏感，他放行了', { privacy_level: 'sensitive', ai_processing_allowed: true }, null],
  ['敏感，又明写了不发', { privacy_level: 'sensitive', ai_processing_allowed: false }, 'sensitive'],
  ['普通，他关掉了', { privacy_level: 'normal', ai_processing_allowed: false }, 'off'],
  ['私密，他关掉了', { privacy_level: 'private', ai_processing_allowed: false }, 'off'],
  ['编程会话', { ...CODING, privacy_level: 'normal' }, 'coding'],
  ['编程会话，放行也不看原文', { ...CODING, privacy_level: 'sensitive', ai_processing_allowed: true }, 'coding'],
  ['别的聊天导出', { type: 'chat_export', platform: 'chatgpt', privacy_level: 'private' }, null],
];

export function sourceClosedCases({ describe, it, expect }, { SourceStore, Raw, Mem, Reads, mindmapService, user, asked }) {
  const { closedToAi, CLOSED_TO_AI_SAY, closedSourcesOf, createSource, updateSource, deleteSource, saveChunks } = SourceStore;
  const source = (userId, title, fields = {}) => createSource(userId, { type: 'text', title, origin: { channel: 'manual' }, ...fields }, Buffer.from(title));
  const OFF = { ai_processing_allowed: false };

  describe('关没关，一处判', () => {
    it('标了敏感、关掉了「发给模型」、编程会话都算关；他放行的、私密的不算', () => {
      expect(JUDGED.map(([name, meta]) => [name, closedToAi(meta)])).toEqual(JUDGED.map(([name, , want]) => [name, want]));
      for (const [, , why] of JUDGED) if (why) expect(CLOSED_TO_AI_SAY[why]).toMatch(/不发给模型|编程会话/);
      expect(CLOSED_TO_AI_SAY.off).toBe(CLOSED_TO_AI_SAY.sensitive);
    });

    it('没写来源的、来源已经删了的，不算关；一次里每份只看一眼', () => {
      const userId = user('judge');
      const a = source(userId, '甲');
      const closed = closedSourcesOf(userId);
      expect([closed(null), closed(undefined), closed('src_gone'), closed('不是编号'), closed(a.id)]).toEqual([false, false, false, false, false]);
      updateSource(userId, a.id, OFF);
      expect([closed(a.id), closedSourcesOf(userId)(a.id)]).toEqual([false, true]);
      expect(closedSourcesOf(user('other'))(a.id)).toBe(false);   // 别人的编号查不到
      deleteSource(userId, a.id);
      expect(closedSourcesOf(userId)(a.id)).toBe(false);
    });
  });

  describe('导入的聊天：关掉了就不进原文检索，放开就回来', () => {
    it('按句、按一问一答、按窗口都找不到；条目还在；别的聊天不受影响', async () => {
      const userId = user('raw');
      const chat = (title) => source(userId, title, { type: 'chat_export', platform: 'chatgpt' });
      const [a, b] = [chat('老聊天'), chat('另一份')];
      const talk = (word) => [{ messages: [{ role: 'user', text: `${word}下个月搬去杭州`, id: 'm1' }, { role: 'assistant', text: `${word}可以先看西湖区`, id: 'm2' }] }];
      Raw.ingestRawImport(userId, { sourceId: a.id, conversations: talk('甲') });
      Raw.ingestRawImport(userId, { sourceId: b.id, conversations: talk('乙') });
      const from = (list) => [...new Set(list.map((e) => e.source_id))].sort();
      const seen = () => ({
        listed: from(Raw.listRawEntries(userId)),
        words: from(Raw.searchRawByKeyword(userId, '杭州')),
        pairs: Raw.searchRawPairsByKeyword(userId, '杭州').length,
        kept: Raw.listRawEntries(userId, { includeHidden: true }).length,
      });
      const both = [a.id, b.id].sort();
      const open = { listed: both, words: both, pairs: 2, kept: 4 };
      expect(seen()).toEqual(open);
      for (const patch of [OFF, { privacy_level: 'sensitive' }]) {
        updateSource(userId, a.id, { ai_processing_allowed: null, privacy_level: 'private', ...patch });
        expect(seen()).toEqual({ listed: [b.id], words: [b.id], pairs: 1, kept: 4 });
        updateSource(userId, a.id, { ai_processing_allowed: true });
        expect(seen()).toEqual(open);
      }
    });
  });

  describe('给外面 AI 的那一份', () => {
    it('从关着的资料抄来的那段原文不带，他自己说过的那段照带；记忆照给，存着的一个字不动', async () => {
      const userId = user('outside');
      const s = source(userId, '租房合同');
      const quote = (excerpt, more = {}) => ({ kind: 'chunk', excerpt, source_id: s.id, chunk_i: 0, ...more });
      const ep = Mem.addEpisode(userId, {
        type: 'important_info', contentRaw: '房子租到明年六月', sourceId: s.id,
        evidence: [quote('甲方将房屋出租至次年六月'), { kind: 'user_said', excerpt: '合同签到六月' }],
      });
      const quotes = (r) => r.items.filter((it) => it.id === ep.id).flatMap((it) => (it.extra?.evidence || []).map((e) => e.excerpt));
      const given = async () => [quotes(Reads.recentMemories(userId, { redactPii: false })), quotes(await Reads.searchMemories(userId, { query: '房子租到', redactPii: false }))];
      const [all, own] = [['甲方将房屋出租至次年六月', '合同签到六月'], ['合同签到六月']];
      expect(await given()).toEqual([all, all]);
      updateSource(userId, s.id, OFF);
      expect(await given()).toEqual([own, own]);
      expect(Mem.listEpisodes(userId).find((e) => e.id === ep.id).evidence.map((e) => e.excerpt)).toEqual(all);
      updateSource(userId, s.id, { ai_processing_allowed: true });
      expect(await given()).toEqual([all, all]);
    });

    it('一条记忆两处原话，一处出自关着的资料、一处和只对外面关上的那条同一句：两处都不在；放开哪样，回来哪样', async () => {
      const userId = user('outside-both');
      const s = source(userId, '租房合同');
      const [QUOTED, SAID] = ['甲方将房屋出租至次年六月', '房子到期我就搬去海边，先别告诉别人'];
      const said = { kind: 'turn', excerpt: SAID, conversation_id: 'c1', turn_id: 't1' };
      const kept = Mem.addEpisode(userId, { type: 'important_info', contentRaw: '房子租到明年六月', evidence: [{ kind: 'chunk', excerpt: QUOTED, source_id: s.id, chunk_i: 0 }, said] });
      const shut = Mem.addEpisode(userId, { type: 'important_info', contentRaw: '打算搬去海边', evidence: [said] });
      const quotes = (r) => (r.items.find((it) => it.id === kept.id).extra?.evidence || []).map((e) => e.excerpt);
      const given = async () => {
        const [recent, found] = [Reads.recentMemories(userId, { redactPii: false }), await Reads.searchMemories(userId, { query: '房子租到', redactPii: false })];
        expect(quotes(found)).toEqual(quotes(recent));
        return quotes(recent);
      };
      const set = (source, episode) => { updateSource(userId, s.id, { ai_processing_allowed: !source }); Mem.setEpisodeFlag(userId, shut.id, { outside_ai_excluded: episode }); };
      expect(await given()).toEqual([QUOTED, SAID]);
      set(true, true);
      expect(await given()).toEqual([]);
      set(true, false);
      expect(await given()).toEqual([SAID]);
      set(false, true);
      expect(await given()).toEqual([QUOTED]);
    });
  });

  describe('知识综述', () => {
    it('关着的连标题都不进；全关着就不问模型', async () => {
      const userId = user('digest');
      const rows = [source(userId, '开着的那份'), source(userId, '关掉的那份'), source(userId, '编程的那份', CODING)];
      for (const m of rows) { saveChunks(userId, m.id, [{ i: 0, text: `${m.title}里写的字` }]); updateSource(userId, m.id, { status: 'done' }); }
      updateSource(userId, rows[1].id, OFF);
      asked.length = 0;
      expect(await mindmapService.generateSummaryText(userId, { language: 'zh' })).toBeTruthy();
      expect(asked).toHaveLength(1);
      expect(['开着的那份', '关掉的那份', '编程的那份'].filter((t) => asked[0].includes(t))).toEqual(['开着的那份']);
      updateSource(userId, rows[0].id, OFF);
      expect(await mindmapService.generateSummaryText(userId, { language: 'zh' })).toBe(null);
      expect(asked).toHaveLength(1);
    });
  });
}
