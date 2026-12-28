// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (c) 2026 GEDO PTE. LTD.
/**
 * 隐去的那一截写成话（12-25，1.0 界面第 4 批）：给外面的 AI 的每个读口子，方括号记号一个都不剩；Gedo 世界要的那份照旧是记号。
 * 同一批口子上再守一条：平常的词不当住址遮，真住址照旧遮（怎么认在 src/memory/place-mask.mjs，细的在 ./place-mask.test.mjs）。
 * 两棵树跑同一份：./hidden-words.test.mjs 和。
 *
 * @param {object} t 这棵树的 store、Mem（memory-file.service）、Reads（mcp/memory-reads）、user(settings) → 新账号的编号、todo(userId, title, day)：排在那天的一条待办
 */
import { describe, it, expect } from 'vitest';

const MARKS = /\[(?:ADDRESS|EMAIL|PHONE|ID|PASSPORT|CARD|BANK_ACCOUNT|IP|URL_WITH_SECRET)\]|\[withheld/;
const KEY = 'pat:A';

export function hiddenWordsCases({ store, Mem, Reads, user, todo }) {
  /** 每个口子里都放一句：记忆、画像、目标、今天的待办、这条连接自己写进来的一段对话。 */
  function fill(language, { memories, north_star, career, goal, task, turns }) {
    const userId = user({ language });
    for (const contentRaw of memories) Mem.addEpisode(userId, { type: 'important_info', contentRaw, writeOrigin: 'manual' });
    Mem.updateProfile(userId, { core_identity: { north_star }, semantic_memory: { dimensions: { career: { summary: career } } } });
    store.createGoal(userId, { title: goal, status: 'active', origin: 'user' });
    const today = new Date().toISOString().slice(0, 10);
    todo(userId, task, today);
    const conv = store.upsertExternalSession(userId, { sourceKey: KEY, sessionId: 's-1', label: 'Claude Code', title: null, policy: 'as_own' });
    const at = `${today}T01:00:00.000Z`;
    store.appendExternalMessages(conv.id, userId, turns.map((content, i) => (
      { id: `${userId}:${i}`, role: i ? 'assistant' : 'user', content, created_at: at, metadata: i ? {} : { request_id: 'r-0' } })));
    return userId;
  }
  const house = (language) => fill(language, {
    memories: ['修车师傅的电话 13812345678，周六可以去', '旧保险箱的密码是六个零'],
    north_star: '打 13812345678 把工作室约下来', career: '等 13812345678 回话',
    goal: '约 13812345678 看场地', task: '给 13812345678 回电话', turns: ['记一下 13812345678', '好，13812345678'],
  });
  const readAll = async (userId, { query = '修车师傅的电话', ...opts } = {}) => ({
    search: await Reads.searchMemories(userId, { query, ...opts }),
    recent: Reads.recentMemories(userId, opts),
    profile: Reads.readProfile(userId, { wakeUp: true, ...opts }),
    goals: Reads.listGoalsShared(userId, opts),
    today: Reads.listTodayTasksShared(userId, opts),
    session: Reads.readOwnSession(userId, KEY, 's-1', opts),
  });

  describe('隐去的那一截写成话', () => {
    it.each([
      ['zh', '（号码已隐去）', '（提到密码或密钥，已隐去）'],
      ['en', '(number hidden)', '(hidden: mentions a password or key)'],
      ['ja', '（番号は伏せています）', '（パスワードや鍵に触れているため伏せています）'],
    ])('%s：每个口子都写成话，一个记号都不剩', async (language, number, secret) => {
      const all = await readAll(house(language));
      for (const [door, got] of Object.entries(all)) {
        const text = JSON.stringify(got);
        expect(text, door).toContain(number);
        expect(text, door).not.toMatch(MARKS);
        expect(text, door).not.toContain('13812345678');
      }
      expect(all.profile.wake_up.text).toContain(number);
      expect(JSON.stringify(all.recent)).toContain(secret);
      expect(JSON.stringify(all)).not.toContain('六个零');
    });

    it('这条连接关了脱敏：号码照给，提到密码的照样整条不给', async () => {
      const { recent } = await readAll(house('zh'), { redactPii: false });
      expect(JSON.stringify(recent)).toContain('13812345678');
      expect(JSON.stringify(recent)).toContain('（提到密码或密钥，已隐去）');
      expect(JSON.stringify(recent)).not.toContain('六个零');
    });

    it('Gedo 世界要的那份照旧是记号', async () => {
      const { search, recent, profile, goals } = await readAll(house('zh'), { marks: true });
      for (const got of [search, recent, profile, goals]) {
        expect(JSON.stringify(got)).toContain('[PHONE]');
        expect(JSON.stringify(got)).not.toContain('已隐去');
      }
    });
  });

  describe('平常的词不当住址遮', () => {
    const plain = {
      memories: ['周末去超市买猫粮', '十二月三号在公司办公室开会'],
      north_star: '换个城市开自己的工作室', career: '理一理新项目的思路', goal: '在市区找一间小公寓', task: '路过超市买电池', turns: ['记一下，周末去超市买猫粮', '好，路上提醒你'],
    };
    const home = '搬到杭州西湖区文三路 138 号了';
    const address = { memories: [home], north_star: home, career: home, goal: home, task: home, turns: [home, home] };

    it('每个口子上，平常话一个字不少', async () => {
      const all = await readAll(fill('zh', plain), { query: '超市 猫粮' });
      for (const [door, got] of Object.entries(all)) expect(JSON.stringify(got), door).not.toMatch(/已隐去|\[ADDRESS\]/);
      for (const s of plain.memories) expect(JSON.stringify(all.recent)).toContain(s);
      expect(JSON.stringify(all.search)).toContain('周末去超市买猫粮');
      for (const s of [plain.north_star, plain.career]) expect(JSON.stringify(all.profile)).toContain(s);
      expect(JSON.stringify(all.goals)).toContain(plain.goal);
      expect(JSON.stringify(all.today)).toContain(plain.task);
      for (const s of plain.turns) expect(JSON.stringify(all.session)).toContain(s);
    });

    it('每个口子上，真住址照旧遮，门牌也遮', async () => {
      const all = await readAll(fill('zh', address), { query: '搬到杭州' });
      for (const [door, got] of Object.entries(all)) {
        expect(JSON.stringify(got), door).toContain('（地址已隐去）');
        expect(JSON.stringify(got), door).not.toMatch(/西湖|文三|138 号/);
      }
    });

    it('这条连接关了脱敏：住址照给', async () => {
      const { recent } = await readAll(fill('zh', address), { query: '搬到杭州', redactPii: false });
      expect(JSON.stringify(recent)).toContain(home);
    });

    it('Gedo 世界要的那份照旧走共用规则', async () => {
      const { recent, goals } = await readAll(fill('zh', plain), { query: '超市 猫粮', marks: true });
      for (const got of [recent, goals]) expect(JSON.stringify(got)).toContain('[ADDRESS]');
    });
  });
}
