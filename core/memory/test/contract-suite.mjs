// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (c) 2026 GEDO PTE. LTD.
/**
 * 契约的行为用例：真引擎与假实现跑同一套，结果必须一致。
 * 今天只有假实现跑得起来（真引擎等第 2、3 段搬入）；真引擎建好后在 test/contract.real.test.mjs 里用同一个函数再跑一遍。
 * 用例只断言旧树代码里写明的语义（每条旁注出处），不断言打分细节。
 * 用例按旧名写（读起来与旧树对得上），经 LEGACY_INDEX 换成契约名去调 api——调的仍是 api['episodes.search'] 这种契约名。
 */
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { LEGACY_INDEX, assertEventPayload } from '../contract/index.mjs';
import { worldReadCases } from './world-reads-cases.mjs';
import { waitingCases } from './waiting-cases.mjs';

const byLegacy = (api) => new Proxy(api, {
  get(t, k) {
    const name = LEGACY_INDEX[k] ?? k;
    if (!(name in t)) throw new Error(`contract suite: ${String(k)} is not a contract operation`);
    return t[name];
  },
});

export function runContractSuite(label, makeEngine) {
  describe(`memory contract · ${label}`, () => {
    let h; let C; let U; let n = 0;
    // 每条用例自己的用户 id：真引擎有按人的进程内缓存（旧树的测试也靠换 id 隔离），共用 u1 会互相看见
    beforeEach(async () => { h = await makeEngine(); C = byLegacy(h.api); n += 1; U = { u1: `${label}-${n}-u1`, u2: `${label}-${n}-u2`, u3: `${label}-${n}-u3` }; });
    afterEach(async () => { await h?.cleanup?.(); });

    it('captureMemory 返回 { item, episode }，写进去的能按词找回、按时间倒序列出（recall.mjs searchOwnEpisodes / recentOwnEpisodes）', () => {
      const a = C.captureMemory({ userId: U.u1, type: 'important_info', contentRaw: '我住在杭州西湖边', writeOrigin: 'test' });
      C.captureMemory({ userId: U.u1, type: 'important_info', contentRaw: '我喜欢游泳', writeOrigin: 'test' });
      expect(a.item).toBeTruthy();
      expect(a.episode?.id).toBeTruthy();
      expect(C.searchOwnEpisodes(U.u1, '杭州').map((e) => e.id)).toContain(a.episode.id);
      const recent = C.recentOwnEpisodes(U.u1, { limit: 5 });
      expect(recent[0].content_raw).toBe('我喜欢游泳');
      expect(recent).toHaveLength(2);
    });

    it('情节类型只认那 8 种：别的类型照样回 item、episode 为 null，strict 时抛（types.mjs EPISODE_TYPES · capture.mjs）', () => {
      const r = C.captureMemory({ userId: U.u1, type: 'note', contentRaw: '随手记', writeOrigin: 'test' });
      expect(r.item).toBeTruthy();
      expect(r.episode).toBeNull();
      expect(() => C.captureMemory({ userId: U.u1, type: 'note', contentRaw: 'x', writeOrigin: 'test', strict: true })).toThrow(/Invalid episode type/);
    });

    it('captureMemory 没有 userId 就抛（capture.mjs 入口闸）', () => {
      expect(() => C.captureMemory({ type: 'important_info', contentRaw: 'x' })).toThrow(/userId/);
    });

    it('别的用户看不见（每个读都按 userId 隔离）', () => {
      C.captureMemory({ userId: U.u1, type: 'important_info', contentRaw: '只属于 u1 的秘密', writeOrigin: 'test' });
      expect(C.searchOwnEpisodes(U.u2, '秘密')).toEqual([]);
      expect(C.recentOwnEpisodes(U.u2)).toEqual([]);
    });

    it('查询为空时 search / recall 退回最近几条（recall.mjs）', async () => {
      C.captureMemory({ userId: U.u1, type: 'important_info', contentRaw: '第一条', writeOrigin: 'test' });
      expect(C.searchOwnEpisodes(U.u1, '   ')).toHaveLength(1);
      expect(await C.recallOwnEpisodes(U.u1, '')).toHaveLength(1);
    });

    it('暂停记忆后三种读都不出东西，外部读回信封 + notice（context-builder isMemoryPaused · memory-reads）', async () => {
      C.captureMemory({ userId: U.u1, type: 'important_info', contentRaw: '暂停前写的', writeOrigin: 'test' });
      h.ports.seed.setSettings(U.u1, { privacy_settings: { pause_memory: true } });
      expect(C.isMemoryPaused(U.u1)).toBe(true);
      expect(C.recentOwnEpisodes(U.u1)).toEqual([]);
      expect(C.searchOwnEpisodes(U.u1, '暂停')).toEqual([]);
      const r = await C.searchMemories(U.u1, { query: '暂停' });
      expect(r).toMatchObject({ count: 0, items: [], notice: 'memory_paused_by_owner' });
      expect(C.recentMemories(U.u1)).toMatchObject({ count: 0, notice: 'memory_paused_by_owner' });
    });

    it('遗忘：applyForget 后对你的 AI 与外部 AI 都不可见，撤销窗口内可撤（forget-request.mjs）', async () => {
      const { episode } = C.captureMemory({ userId: U.u1, type: 'important_info', contentRaw: '我上周去了医院复查', writeOrigin: 'test' });
      const out = C.applyForget({ id: U.u1 }, { episodeIds: [episode.id], requestText: '忘掉医院那件事' });
      expect(out.capture?.kind).toBe('memory_forget');
      expect(out.items.map((i) => i.id)).toEqual([episode.id]);
      await out.settled;
      expect(C.searchOwnEpisodes(U.u1, '医院')).toEqual([]);
      expect((await C.searchMemories(U.u1, { query: '医院' })).items).toEqual([]);
      expect(C.forgetUndoable(out.capture)).toBe(true);
      expect(C.forgetUndoable(out.capture, Date.parse(out.capture.payload.undo_until) + 1)).toBe(false);
      expect(C.forgetUndoable({ ...out.capture, payload: { ...out.capture.payload, finalized: true } })).toBe(false);
    });

    it('遗忘：过了撤销时限，说得出对话里哪几个编号抄着它；「以后别提」的没删，不算（raw-hidden.mjs）', async () => {
      const remember = (contentRaw) => C.captureMemory({ userId: U.u1, type: 'important_info', contentRaw, writeOrigin: 'test' }).episode;
      const [gone, muted] = ['我上周去了医院复查', '别提体重'].map(remember);
      const { capture } = C.applyForget({ id: U.u1 }, { episodeIds: [gone.id] });
      C.applyForget({ id: U.u1 }, { episodeIds: [muted.id], mode: 'suppress' });
      const copies = (at) => [...C.getMemoryStore().forgottenCopies(U.u1, at)];
      expect(copies()).toEqual([]);
      const after = copies(Date.parse(capture.payload.undo_until) + 1);
      expect([after.includes(gone.id), after.includes(muted.id)]).toEqual([true, false]);
      expect(C.getMemoryStore().forgottenCopies(U.u2).size).toBe(0);
    });

    it('applyForget 没有 user 或没有命中时回空结果（forget-request.mjs 的 none）', async () => {
      expect(C.applyForget(null, { episodeIds: ['x'] })).toMatchObject({ capture: null, items: [] });
      expect(C.applyForget({ id: U.u1 }, { episodeIds: ['nope'] })).toMatchObject({ capture: null, items: [] });
    });

    it('resolveForgetTargets：短于 2 个字回 []（forget-request.mjs）', async () => {
      C.captureMemory({ userId: U.u1, type: 'important_info', contentRaw: '猫叫妹妹', writeOrigin: 'test' });
      expect(await C.resolveForgetTargets(U.u1, '猫')).toEqual([]);
      expect((await C.resolveForgetTargets(U.u1, '妹妹')).length).toBeGreaterThan(0);
    });

    it('回复偏好存在 settings 行里，删除只删那一条（reply-preferences.mjs）', () => {
      h.ports.seed.setSettings(U.u1, { reply_preferences: [{ id: 'p1', text: '回答短一点' }, { id: 'p2', text: '别用感叹号' }] });
      expect(C.listReplyPreferences(U.u1).map((p) => p.id)).toEqual(['p1', 'p2']);
      expect(C.replyPreferenceLines(U.u1)).toEqual(['回答短一点', '别用感叹号']);
      expect(C.removeReplyPreference(U.u1, 'p1')).toBe(true);
      expect(C.removeReplyPreference(U.u1, 'p1')).toBe(false);
      expect(C.listReplyPreferences(U.u1).map((p) => p.id)).toEqual(['p2']);
      expect(C.listReplyPreferences(null)).toEqual([]);
    });

    it('语言只认 zh / ja，其余 en（engines/i18n.mjs langOf）', () => {
      h.ports.seed.setSettings(U.u1, { language: 'zh' });
      h.ports.seed.setSettings(U.u2, { language: 'fr' });
      expect(C.langOf(U.u1)).toBe('zh');
      expect(C.langOf(U.u2)).toBe('en');
    });

    it('新用户的状态快照渲染成空串（state-engine renderStateContext 的置信阈值）', () => {
      expect(C.renderStateContext(C.computeState(U.u3))).toBe('');
      expect(C.renderStateContext(null)).toBe('');
    });

    it('嵌入：空文本回 null，非空回数组（embedding.mjs embedText）', async () => {
      expect(await C.embedText('   ')).toBeNull();
      // 真引擎没有可用的嵌入服务时也回 null（不抛）；有就回向量——两种都合契约
      const v = await C.embedText('你好');
      expect(v === null || (Array.isArray(v) && v.length > 0)).toBe(true);
    });

    it('外部读的信封形状（memory-reads.mjs searchMemories / recentMemories / readProfile / countShared）', async () => {
      C.captureMemory({ userId: U.u1, type: 'important_info', contentRaw: '我在学日语', writeOrigin: 'test' });
      const s = await C.searchMemories(U.u1, { query: '日语' });
      expect(s.schema).toBe('gmp/v0.2#episodes');
      expect(s.count).toBe(s.items.length);
      expect(C.recentMemories(U.u1).schema).toBe('gmp/v0.2#episodes');
      expect(C.readProfile(U.u1).schema).toBe('gmp/v0.2#identity+semantic');
      const c = C.countShared(U.u1);
      expect(c.visible + c.withheld).toBeGreaterThanOrEqual(1);
      expect(C.visibleEpisodeIds(U.u1, [])).toBeInstanceOf(Set);
    });

    it('只对外面的 AI 关上一条：外部读和分身的画像那几格都没有它，自己的检索照旧；打开就回来（closed-outside.mjs · reads.visitorProfile）', async () => {
      const { episode } = C.captureMemory({ userId: U.u1, type: 'important_info', contentRaw: '打算离职，开一家独立书店', writeOrigin: 'test' });
      C.captureMemory({ userId: U.u1, type: 'important_info', contentRaw: '每周三晚上去滨江跑步', writeOrigin: 'test' });
      h.api['profile.update'](U.u1, { core_identity: { name: 'Alex', profession: '独立书店店主', traits: ['爱跑步', '想开书店'] } }, { actor: 'user' });
      const mine = () => h.api['profile.get'](U.u1);
      const raw = mine();
      expect(h.api['reads.visitorProfile'](U.u1)).toEqual(raw);
      const flag = (on) => C.getMemoryStore().setEpisodeFlag(U.u1, episode.id, { outside_ai_excluded: on });

      flag(true);
      const p = h.api['reads.visitorProfile'](U.u1);
      expect(p.core_identity).toMatchObject({ name: 'Alex', traits: ['爱跑步'] });
      expect(JSON.stringify(p)).not.toMatch(/书店|离职/);
      const out = await C.searchMemories(U.u1, { query: '书店' });
      expect(JSON.stringify([out.items, C.recentMemories(U.u1).items])).not.toContain('书店');
      expect(C.countShared(U.u1)).toMatchObject({ visible: 1, closed: 1 });
      expect(C.searchOwnEpisodes(U.u1, '书店').map((e) => e.id)).toContain(episode.id);
      expect(mine()).toEqual(raw); // 你自己看的那份不动
      expect(h.api['reads.visitorProfile'](U.u2)).toBeTruthy(); // 别人的画像里也没有你的
      expect(() => h.api['reads.visitorProfile']()).toThrow(/userId/);

      flag(false);
      expect(h.api['reads.visitorProfile'](U.u1)).toEqual(raw);
      expect(C.countShared(U.u1)).toMatchObject({ visible: 2, closed: 0 });
    });

    it('shareForKey 没设过范围时回外部 AI 的缺省范围（share-scope DEFAULT_SHARE）', () => {
      expect(C.shareForKey(U.u1, null)).toMatchObject({ preset: 'all', sensitive: 'none', detail: 'verbatim' });
    });

    it('listGoalsShared 读宿主的目标投影，AI 不可见的不出（memory-reads.mjs）', () => {
      h.ports.seed.addGoal(U.u1, { id: 'g1', title: '跑一次半马', status: 'active', progress: 20 });
      h.ports.seed.addGoal(U.u1, { id: 'g2', title: '不给 AI 看', status: 'active', ai_excluded: true });
      expect(C.listGoalsShared(U.u1).goals.map((g) => g.id)).toEqual(['g1']);
      expect(C.listGoalsShared(U.u1, { status: 'done' })).toMatchObject({ count: 0, goals: [] });
    });

    // 目标的期限字段叫 end_date（tasks 的 store/goals），对外那一格叫 due_date。此前读的是 g.due_date——目标行上没有这个字段，期限恒为空。
    it('listGoalsShared 的 due_date 取目标的 end_date；没设期限的是 null（memory-reads.mjs）', () => {
      h.ports.seed.addGoal(U.u1, { id: 'g1', title: '跑一次半马', status: 'active', end_date: '2027-03-31' });
      h.ports.seed.addGoal(U.u1, { id: 'g2', title: '学会游泳', status: 'active' });
      const byId = Object.fromEntries(C.listGoalsShared(U.u1).goals.map((g) => [g.id, g.due_date]));
      expect(byId).toEqual({ g1: '2027-03-31', g2: null });
    });

    it('来源：建 → 列 → 改 → 删；编程会话按 type + platform 判（source-store.mjs）', () => {
      const meta = C.createSource(U.u1, { type: 'chat_export', platform: 'codex', title: '一段编程会话', origin: { channel: 'manual' } });
      expect(meta.id).toMatch(/^src_/);
      expect(C.isCodingSessionSource(meta)).toBe(true);
      expect(C.isCodingSessionSource({ type: 'file', platform: 'codex' })).toBe(false);
      expect(C.listSources(U.u1).map((s) => s.id)).toEqual([meta.id]);
      expect(C.updateSource(U.u1, meta.id, { status: 'done' })?.status).toBe('done');
      expect(C.updateSource(U.u1, 'nope', { status: 'done' })).toBeNull();
      expect(C.getSource(U.u2, meta.id)).toBeNull();
      expect(C.deleteSource(U.u1, meta.id)).toBe(true);
      expect(C.getSource(U.u1, meta.id)).toBeNull();
    });

    it('来源的原件与正文：存了读得回，没存 / 删了回 null（source-store saveText · readText · readRaw）', () => {
      const withRaw = C.createSource(U.u1, { type: 'file', title: 'a.txt', origin: { channel: 'manual' } }, Buffer.from('原件字节'));
      const noRaw = C.createSource(U.u1, { type: 'text', title: 'b', origin: { channel: 'manual' } });
      expect(Buffer.from(C.readRaw(U.u1, withRaw.id)).toString('utf8')).toBe('原件字节');
      expect(C.readRaw(U.u1, noRaw.id)).toBeNull();
      expect(C.readText(U.u1, withRaw.id)).toBeNull();
      C.saveText(U.u1, withRaw.id, '解析出的正文');
      expect(C.readText(U.u1, withRaw.id)).toBe('解析出的正文');
      expect(C.readText(U.u2, withRaw.id)).toBeNull();
      C.deleteSource(U.u1, withRaw.id);
      expect(C.readText(U.u1, withRaw.id)).toBeNull();
      expect(C.readRaw(U.u1, withRaw.id)).toBeNull();
    });

    it('谁算归集来的、谁算对外发布过（source-store isIngestedSource · isPublishedOrigin）', () => {
      const blog = C.createSource(U.u1, { type: 'url', title: 'blog', platform: 'blog', origin: { channel: 'manual', url: 'https://blog.example.com', final_url: 'https://blog.example.com/feed.xml' } });
      const x = C.createSource(U.u1, { type: 'text', title: 'X', origin: { channel: 'sync', connection_id: 'c1', external: { kind: 'note', id: 'x:4' }, x: { username: 'me', protected: false } } });
      const xUnknown = C.createSource(U.u1, { type: 'text', title: 'X', origin: { channel: 'sync', connection_id: 'c1', external: { kind: 'note', id: 'x:9' }, x: { username: 'me', protected: null } } });
      const upload = C.createSource(U.u1, { type: 'file', title: 'notes.txt', origin: { channel: 'manual' } });
      const m = (s) => C.getSource(U.u1, s.id);
      expect(C.isPublishedOrigin(m(blog))).toBe(true);
      expect(C.isPublishedOrigin(m(x))).toBe(true);
      expect(C.isPublishedOrigin(m(xUnknown))).toBe(false);
      expect(C.isPublishedOrigin(m(upload))).toBe(false);
      expect(C.isPublishedOrigin({ platform: 'blog', origin: { channel: 'forward', final_url: 'https://a.example' } })).toBe(false);
      expect(C.isPublishedOrigin({ origin: { channel: 'sync', x: { protected: true } } })).toBe(false);
      expect(C.isPublishedOrigin(null)).toBe(false);
      expect(C.isIngestedSource(m(x))).toBe(true);
      expect(C.isIngestedSource(m(upload))).toBe(false);
      expect(C.isIngestedSource(null)).toBe(false);
    });

    it('改动记录的订阅：给函数回退订函数，不是函数也回一个能调的（change-log onChangeRecorded）', () => {
      const off = C.onChangeRecorded(() => {});
      expect(typeof off).toBe('function');
      off();
      expect(typeof C.onChangeRecorded(null)).toBe('function');
    });

    it('认不出的来源通道落回 manual，对外分身围栏挡归集来的（source-store normalizeOrigin · persona-fence）', () => {
      const bad = C.createSource(U.u1, { title: 'x', origin: { channel: 'Sync' } });
      expect(bad.origin.channel).toBe('manual');
      const synced = C.createSource(U.u1, { title: 'y', origin: { channel: 'sync' } });
      const out = C.filterPublicMemories(U.u1, [{ id: 'a' }, { id: 'b', source_id: synced.id }, { id: 'c', origin: { channel: 'forward' } }]);
      expect(out.map((x) => x.id)).toEqual(['a']);
    });

    it('getMemoryStore 给的是 MemoryStore 接口：画像读写、情节计数', () => {
      const ms = C.getMemoryStore();
      ms.updateProfile(U.u1, { core_identity: { nickname: '小林' } });
      expect(ms.getProfile(U.u1).core_identity.nickname).toBe('小林');
      C.captureMemory({ userId: U.u1, type: 'important_info', contentRaw: 'a', writeOrigin: 'test' });
      expect(ms.countEpisodes(U.u1)).toBe(1);
    });

    it('inbox.propose 同内容待确认的只建一条，count 按条件数，findPendingTask 找同一件待办（旧 createCapture / countCaptures / intake duplicateOf）', () => {
      const api = h.api;
      const a = api['inbox.propose'](U.u1, { kind: 'task', payload: { title: '买牛奶' }, source: 'mcp' });
      const b = api['inbox.propose'](U.u1, { kind: 'task', payload: { title: '买牛奶' }, source: 'mcp' });
      expect(a.id).toBeTruthy();
      expect(b.id).toBe(a.id);
      api['inbox.propose'](U.u1, { kind: 'memory', payload: { content: '我喜欢游泳' }, source: 'auto_extract' });
      expect(api['inbox.count'](U.u1, { status: 'pending' })).toBe(2);
      expect(api['inbox.count'](U.u1, { status: 'pending', source: 'mcp' })).toBe(1);
      expect(api['inbox.count'](U.u1, { kind: 'task' })).toBe(1);
      expect(api['inbox.count'](U.u2, {})).toBe(0);
      expect(api['inbox.findPendingTask'](U.u1, '买牛奶')).toBe(a.id);
      expect(api['inbox.findPendingTask'](U.u1, '交房租')).toBeNull();
      expect(api['inbox.findPendingTask'](U.u1, '')).toBeNull();
    });

    it('health：给出 memory_store 这一格（字符串），不要参数、不碰用户数据', () => {
      const out = h.api.health();
      expect(Object.keys(out)).toEqual(['memory_store']);
      expect(typeof out.memory_store).toBe('string');
      expect(out.memory_store.length).toBeGreaterThan(0);
    });

    it('entities.mentionedPeople 认名字与别名、含不让 AI 用的卡、两个字以下的名字不算（旧 intake peopleMentioned）', async () => {
      const li = await h.seedEntity(U.u1, { name: '李明', aliases: ['阿明'], ai_excluded: true });
      await h.seedEntity(U.u1, { name: 'X', aliases: [] });
      const ids = h.api['entities.mentionedPeople'](U.u1, '阿明说明天来，X 也来');
      expect(ids).toEqual([li.id]);
      expect(h.api['entities.mentionedPeople'](U.u1, '')).toEqual([]);
      expect(h.api['entities.mentionedPeople'](U.u2, '阿明')).toEqual([]);
    });

    it('候选：create / get / capture.get / list / findDuplicate / touch / withdraw（chat、tasks、connect 点名的口）', () => {
      const api = h.api;
      const c = api['inbox.create'](U.u1, { kind: 'memory', payload: { content: '我在学钢琴' } });
      expect(c).toMatchObject({ id: expect.any(String), status: 'pending', kind: 'memory' });
      expect(api['inbox.get'](U.u1, c.id)?.id).toBe(c.id);
      expect(api['capture.get'](U.u1, c.id)?.id).toBe(c.id);
      expect(api['inbox.get'](U.u2, c.id)).toBeNull();
      expect(api['inbox.list'](U.u1, { status: 'pending' }).map((x) => x.id)).toContain(c.id);
      expect(api['inbox.findDuplicate'](U.u1, { kind: 'memory', payload: { content: '我在学钢琴' } })?.id).toBe(c.id);
      expect(api['inbox.findDuplicate'](U.u1, { kind: 'memory', payload: { content: '我在学小提琴' } })).toBeNull();
      expect(Number(api['inbox.touch'](U.u1, c.id)?.seen_count)).toBe(1);
      expect(api['inbox.withdraw'](U.u1, c.id, { reason: 'withdrawn_by_sender' })).toBe(true);
      expect(api['inbox.get'](U.u1, c.id)).toMatchObject({ status: 'rejected', rejected_reason: 'withdrawn_by_sender' });
      expect(api['inbox.withdraw'](U.u1, 'cap_nope')).toBe(false);
    });

    it('inbox.decide：一条一条答，答过的、别人的说得出是哪一种；waiting.undo 按编号退回原处（目标收尾当场「记进一生」用）', async () => {
      const api = h.api;
      const [a, b] = ['拿到驾照', '学会游泳'].map((content) => api['inbox.create'](U.u1, { kind: 'memory', payload: { content } }).id);
      const say = (id, decision = 'approve') => api['inbox.decide'](U.u1, [{ id, decision }]);
      expect(await say(a)).toMatchObject({ confirmed: [a], rejected: [], failed: [] });
      expect(await say(b, 'reject')).toMatchObject({ confirmed: [], rejected: [b], failed: [] });
      expect((await say(a)).failed).toMatchObject([{ id: a, error: 'already_decided' }]);
      expect((await api['inbox.decide'](U.u2, [{ id: a, decision: 'approve' }])).failed).toMatchObject([{ error: 'not_found' }]);
      // 单条收下的不带批号：不会变成「整批收下的」里没名字的一批
      expect(api['inbox.get'](U.u1, a).decided_batch ?? null).toBeNull();
      expect(await api['waiting.undo'](U.u1, { ids: [a] })).toEqual({ undone: 1, restored: 1, failed: 0 });
      expect(api['inbox.get'](U.u1, a).status).toBe('pending');
    });

    it('人物卡：upsert / matchByName / upsertFact / touch', async () => {
      const api = h.api;
      const e = api['entities.upsert'](U.u1, { entity_type: 'person', name: '王芳', aliases: ['芳芳'] });
      expect(e).toMatchObject({ id: expect.any(String), name: '王芳' });
      expect(api['entities.matchByName'](U.u1, '芳芳', { type: 'person' })?.id).toBe(e.id);
      expect(api['entities.matchByName'](U.u2, '王芳')).toBeNull();
      const f = api['entities.upsertFact'](U.u1, e.id, { k: 'city', v: '成都' });
      expect(f.prev).toBeNull();
      expect(f.entity.facts).toEqual(expect.arrayContaining([{ k: 'city', v: '成都' }]));
      expect(api['entities.touch'](U.u1, e.id)?.interaction_count).toBe(1);
      const renamed = api['entities.upsert'](U.u1, { id: e.id, relation: '同事' });
      expect(renamed.id).toBe(e.id);
    });

    it('同一天：episodes.sameDay 按发生的那天对，没写哪天的按记下那天；只说到月的没有同一天；旧版本不出、编号留着', () => {
      const api = h.api;
      const on = (contentRaw, value, precision = 'day') => h.seedEpisode(U.u1, { contentRaw, eventTime: { value, precision } });
      const run = on('一口气跑完 10 公里', '2026-11-21');
      const dinner = on('和江屿吃了晚饭', '2026-11-21');
      const other = on('去了无锡', '2026-11-22');
      const month = on('那个月在搬家', '2026-11', 'month');
      const today = h.seedEpisode(U.u1, { contentRaw: '没写哪天' });
      const look = (id, u = U.u1) => api['episodes.sameDay'](u, id);
      expect(look(run.id)).toMatchObject({ day: '2026-11-21', versions: [run.id], record_id: null });
      expect(look(run.id).episode.content_raw).toBe('一口气跑完 10 公里');
      expect(look(run.id).others.map((o) => o.episode.id)).toEqual([dinner.id]);
      expect(look(other.id).others).toEqual([]);
      expect(look(month.id)).toMatchObject({ day: null, others: [] });
      expect(look(today.id).day).toMatch(/^\d{4}-\d{2}-\d{2}$/);
      // 改过正文的：旧的那版不当「同一天的别的」，编号跟在后面
      const v2 = on('一口气跑完 10 公里，没停', '2026-11-21');
      h.seedSuperseded(U.u1, run.id, v2.id);
      expect(look(v2.id)).toMatchObject({ versions: [v2.id, run.id] });
      expect(look(v2.id).others.map((o) => o.episode.id)).toEqual([dinner.id]);
      expect(look('nope')).toBeNull();
      expect(look(run.id, U.u2)).toBeNull();
    });

    it('用户指着的一份资料、一条笔记、一条记忆：pointed.read；没有的、别人的、不让提起的、忘掉的都是 null', async () => {
      const read = (type, id, opts, u = U.u1) => h.api['pointed.read'](u, { type, id }, opts);
      const make = (text, fields = {}) => {
        const s = h.api['sources.create'](U.u1, { type: 'file', title: '租房合同', ...fields });
        h.saveSourceText(U.u1, s.id, text);
        h.api['sources.update'](U.u1, s.id, { status: 'done', ...(fields.privacy_level ? { privacy_level: fields.privacy_level } : {}) });
        return s.id;
      };
      const short = make('房租每月 4,000 元');
      expect(await read('source', short, { q: '房租' })).toEqual({ type: 'source', id: short, title: '租房合同', kind: 'file', collection_id: null, no_text: null, chars: 12, pages: null, whole: true, parts: [{ where: null, text: '房租每月 4,000 元' }] });
      const long = await read('source', make(['开头'.repeat(600), '押金四千，退租后七日内退', ...Array.from({ length: 40 }, () => '其他约定。'.repeat(60))].join('\n\n')), { q: '押金怎么退' });
      expect(long).toMatchObject({ whole: false, no_text: null });
      expect(long.parts[0].where).toBe('start');
      expect(long.parts.some((p) => p.text.includes('押金四千'))).toBe(true);
      expect(long.parts.reduce((n, p) => n + p.text.length, 0)).toBeLessThanOrEqual(6000);
      expect(await read('source', make('账号四千', { privacy_level: 'sensitive' }))).toMatchObject({ no_text: 'sensitive', parts: [] });

      const note = h.seedNote(U.u1, { title: '复利', body: '本金连着利息一起滚', valid_until: '2020-01-01' });
      expect(await read('note', note.id)).toMatchObject({ type: 'note', title: '复利', written_by: 'user', text: '本金连着利息一起滚', expired: true });

      const old = h.seedEpisode(U.u1, { contentRaw: '住在杭州', eventTime: { value: '2026-03', precision: 'month' }, dimensions: ['family'] });
      const ep = h.seedEpisode(U.u1, { contentRaw: '搬到上海', eventTime: { value: '2026-12-21', precision: 'day' }, dimensions: ['family'] });
      h.seedSuperseded(U.u1, old.id, ep.id);
      expect(await read('memory', old.id)).toEqual({ type: 'memory', id: ep.id, date: '2026-12-21', said: null, noted: false, today: expect.stringMatching(/^\d{4}-\d{2}-\d{2}$/), text: '搬到上海', chars: 4, dimensions: ['family'], expired: false });
      const hidden = h.seedEpisode(U.u1, { contentRaw: '别提', aiExcluded: true });
      const sim = h.seedEpisode(U.u1, { contentRaw: '那条路', tags: ['parallel_life'] });
      for (const [type, id, u] of [['source', short, U.u2], ['source', 'src_nope'], ['note', note.id, U.u2], ['note', 'nope'], ['memory', ep.id, U.u2], ['memory', hidden.id], ['memory', sim.id], ['memory', 'nope'], ['goal', 'g1']]) {
        expect(await read(type, id, {}, u), `${type} ${id}`).toBeNull();
      }
    });

    it('情节、画像、工作记忆、测评：episodes.count / list、profile.get / update、reads.working、assessment.*', () => {
      const api = h.api;
      api['capture.write']({ userId: U.u1, type: 'important_info', contentRaw: '我每周三打羽毛球', writeOrigin: 'test' });
      expect(api['episodes.count'](U.u1)).toBe(1);
      expect(api['episodes.list'](U.u1, { limit: 5 }).map((e) => e.content_raw)).toEqual(['我每周三打羽毛球']);
      api['profile.update'](U.u1, { core_identity: { name: '小林' } }, { actor: 'user' });
      expect(api['profile.get'](U.u1)?.core_identity?.name).toBe('小林');
      expect(typeof api['reads.working'](U.u1)).toBe('object');
      expect(api['identity.latest'](U.u2)).toBeNull();
      expect(api['assessment.latest'](U.u1)).toBeNull();
      api['assessment.saveDraft'](U.u1, { step: 2 });
      expect(api['assessment.draft'](U.u1)).toEqual({ step: 2 });
      api['assessment.appendVersion'](U.u1, { v: 1 });
      api['assessment.appendVersion'](U.u1, { v: 2 });
      expect(api['assessment.latest'](U.u1)).toEqual({ v: 2 });
      expect(api['assessment.versions'](U.u1, { limit: 5 })).toEqual([{ v: 2 }, { v: 1 }]);
      api['assessment.clearDraft'](U.u1);
      expect(api['assessment.draft'](U.u1)).toBeNull();
      expect(Array.isArray(api['items.list'](U.u2))).toBe(true);
      expect(Array.isArray(api['ecs.history'](U.u2, { days: 7 }))).toBe(true);
      expect(Array.isArray(api['dimensions.history'](U.u2, { limit: 5 }))).toBe(true);
    });

    it('熟人关系（avatar 第 4 批）：list / seedFromPcp / generateInviteToken / delete（发 memory.entity_deleted，卡不在也发）', async () => {
      const api = h.api;
      expect(api['entities.seedFromPcp'](U.u1, [{ name: '周婷', role: '同学' }, { name: '周婷' }, { name: ' ' }])).toBe(1);
      api['entities.upsert'](U.u1, { entity_type: 'pet', name: '小黑' });
      const people = api['entities.list'](U.u1, { type: 'person' });
      expect(people.map((e) => e.name)).toEqual(['周婷']);
      expect(api['entities.list'](U.u1).length).toBe(2);
      expect(api['entities.seedFromPcp'](U.u1, [{ name: '周婷' }])).toBe(0);
      const card = api['entities.generateInviteToken'](U.u1, people[0].id);
      expect(typeof card?.invite_token).toBe('string');
      expect(api['entities.generateInviteToken'](U.u1, people[0].id).invite_token).not.toBe(card.invite_token); // 每次换新
      expect(api['entities.byInviteToken'](card.invite_token)).toBeNull(); // 旧令牌换掉了
      const pet = api['entities.list'](U.u1, { type: 'pet' })[0];
      expect(api['entities.generateInviteToken'](U.u1, pet.id)).toBeNull();
      const before = h.events.length;
      expect(api['entities.delete'](U.u1, people[0].id)).toBe(true);
      expect(api['entities.delete'](U.u1, 'ent_gone')).toBe(false);
      const deleted = h.events.slice(before).filter((e) => e.name === 'memory.entity_deleted').map((e) => e.payload.entity_id);
      expect(deleted).toEqual([people[0].id, 'ent_gone']);
      expect(api['entities.list'](U.u1, { type: 'person' })).toEqual([]);
    });

    it('接待面认人（avatar 第 3 批）：personCard / byInviteToken / matchPersonByName / appendFact', async () => {
      const api = h.api;
      const p = api['entities.upsert'](U.u1, { entity_type: 'person', name: '赵磊', aliases: ['磊哥'] });
      const pet = api['entities.upsert'](U.u1, { entity_type: 'pet', name: '豆豆' });
      expect(api['entities.personCard'](U.u1, p.id)?.name).toBe('赵磊');
      expect(api['entities.personCard'](U.u1, pet.id)).toBeNull();
      expect(api['entities.personCard'](U.u2, p.id)).toBeNull();
      expect(api['entities.matchPersonByName'](U.u1, '磊哥')).toEqual({ id: p.id });
      expect(api['entities.matchPersonByName'](U.u1, '豆豆')).toBeNull();
      expect(api['entities.appendFact'](U.u1, p.id, { k: '11-03', v: '喜欢爬山' })).toEqual({ id: p.id });
      api['entities.appendFact'](U.u1, p.id, { k: '11-03', v: '在深圳上班' });
      expect(api['entities.personCard'](U.u1, p.id).facts.filter((f) => f.k === '11-03').map((f) => f.v)).toEqual(['喜欢爬山', '在深圳上班']); // 追加，不按键替换
      expect(api['entities.appendFact'](U.u1, pet.id, { k: 'x', v: 'y' })).toBeNull();
      expect(api['entities.appendFact'](U.u2, p.id, { k: 'x', v: 'y' })).toBeNull();
      expect(api['entities.byInviteToken']('no-such-token')).toBeNull();
      expect(api['entities.byInviteToken']('')).toBeNull();
      const token = await h.inviteTokenFor(U.u1, p.id);
      expect(typeof token).toBe('string');
      expect(api['entities.byInviteToken'](token)?.id).toBe(p.id);
    });

    it('收下以后撤：没动过的收回来，你改过的留着，已经不在的说不在；别人的动不了', async () => {
      const api = h.api;
      const write = (over = {}) => api['capture.write']({
        userId: U.u1, type: 'important_info', contentRaw: '王阿姨会做红烧肉', tags: ['from:p1', 'source:visitor'], itemSource: 'passive_event', source: 'chat', writeOrigin: 'visitor_approve', ...over,
      });
      const has = (id) => api['episodes.list'](U.u1, { limit: 1000, includeExcluded: true }).some((e) => e.id === id);
      const a = write();
      expect(api['capture.takeBack'](U.u2, a.item.id)).toBe('gone');
      expect(has(a.episode.id)).toBe(true);
      expect(api['capture.takeBack'](U.u1, a.item.id)).toBe('restored');
      expect([has(a.episode.id), api['capture.takeBack'](U.u1, a.item.id), api['capture.takeBack'](U.u1, 'nope')]).toEqual([false, 'gone', 'gone']);
      for (const patch of [{ type: 'milestone' }, { outside_ai_excluded: true }]) {
        const b = write({ contentRaw: `王阿姨在学做饭 ${Object.keys(patch)[0]}` });
        api['store.instance']().setEpisodeFlag(U.u1, b.episode.id, patch, { actor: 'user' });
        expect([api['capture.takeBack'](U.u1, b.item.id), has(b.episode.id)]).toEqual(['changed', true]);
      }
    });

    it('卡上刚加的那一句：拿得掉；字改过的留着；一样的有两条只拿一条', async () => {
      const api = h.api;
      const p = api['entities.upsert'](U.u1, { entity_type: 'person', name: '赵磊' });
      const said = { k: 'TA 说（2026-12-25）', v: '下个月搬去上海' };
      const facts = () => api['entities.personCard'](U.u1, p.id).facts.map((f) => f.v);
      api['entities.appendFact'](U.u1, p.id, { k: '生日', v: '3 月 5 日' });
      api['entities.appendFact'](U.u1, p.id, said);
      api['entities.appendFact'](U.u1, p.id, said);
      expect(api['entities.takeBackFact'](U.u2, p.id, said)).toBe('gone');
      expect([api['entities.takeBackFact'](U.u1, p.id, said), facts()]).toEqual(['restored', ['3 月 5 日', '下个月搬去上海']]);
      expect(api['entities.takeBackFact'](U.u1, p.id, { ...said, v: '下个月搬去杭州' })).toBe('changed');
      expect(api['entities.takeBackFact'](U.u1, p.id, said)).toBe('restored');
      expect([api['entities.takeBackFact'](U.u1, p.id, said), facts()]).toEqual(['gone', ['3 月 5 日']]);
    });

    it('第一个参数是 store 的三个：契约写法与照旧传 null 的写法同一个结果（tasks 复盘抽取传 null）', async () => {
      const api = h.api;
      await h.seedEntity(U.u1, { name: '陈晨', aliases: [] });
      const a = api['entities.detectMentions'](U.u1, '昨天和陈晨吃饭');
      const b = api['entities.detectMentions'](null, U.u1, '昨天和陈晨吃饭');
      expect(a.map((e) => e.name)).toEqual(['陈晨']);
      expect(b.map((e) => e.id)).toEqual(a.map((e) => e.id));
      expect(api['entities.getFillGaps'](null, U.u1)).toEqual(api['entities.getFillGaps'](U.u1));
      expect(api['tier.coldBudgetFor'](null, U.u1, { perDay: 5 })).toEqual(api['tier.coldBudgetFor'](U.u1, { perDay: 5 }));
      expect(api['tier.coldBudgetFor'](U.u1, { perDay: 5 })).toEqual({ perDay: 5, used: 0 });
    });

    it('关怀被拒三次停推（procedures.recordCareDismiss）；sources.purge 没这个来源回 false；sessions.listExternal 是数组', () => {
      const api = h.api;
      expect(api['procedures.recordCareDismiss'](U.u1, 'emotion')).toMatchObject({ rule_type: 'suppress_care', evidence_count: 1, active: true });
      api['procedures.recordCareDismiss'](U.u1, 'emotion');
      expect(api['procedures.recordCareDismiss'](U.u1, 'emotion')).toMatchObject({ evidence_count: 3, active: false });
      expect(api['procedures.recordCareDismiss'](U.u1, 'silence')).toMatchObject({ evidence_count: 1 });
      expect(api['sources.purge'](U.u1, 'src_nope')).toBe(false);
      expect(Array.isArray(api['sessions.listExternal'](U.u1, { sourceKey: 'pat:x' }))).toBe(true);
    });

    it('inbox.supersedeByRecord：reject 拒掉同轮说同一件事的待确认碎片、link 只回填 record_id；别的轮、别的人不动', () => {
      const api = h.api;
      api['inbox.propose'](U.u1, { kind: 'memory', payload: { content: '午饭吃了拉面' }, turn_id: 't1' });
      api['inbox.propose'](U.u1, { kind: 'memory', payload: { content: '晚饭吃了拉面' }, turn_id: 't2' });
      expect(api['inbox.supersedeByRecord'](U.u1, { turnId: 't1', recordTitle: '午饭吃了拉面', recordId: 'rec_1' })).toBe(1);
      expect(api['inbox.supersedeByRecord'](U.u1, { turnId: 't1', recordTitle: '午饭吃了拉面', recordId: 'rec_1' })).toBe(0); // 已经拒了
      expect(api['inbox.supersedeByRecord'](U.u1, { turnId: 't2', recordTitle: '晚饭吃了拉面', recordId: 'rec_2', mode: 'link' })).toBe(1);
      expect(api['inbox.supersedeByRecord'](U.u2, { turnId: 't2', recordTitle: '晚饭吃了拉面' })).toBe(0);
      expect(api['inbox.supersedeByRecord'](U.u1, { turnId: '', recordTitle: '午饭' })).toBe(0);
      expect(api['inbox.count'](U.u1, { status: 'pending' })).toBe(1); // link 不改状态
    });

    it('entities.get 只交 id / 名字 / 类型；别人的卡、没有的卡、空 ref 都是 null', async () => {
      const li = await h.seedEntity(U.u1, { name: '李明', aliases: ['阿明'], ai_excluded: true });
      expect(h.api['entities.get'](U.u1, li.id)).toEqual({ id: li.id, name: '李明', entity_type: 'person' });
      expect(h.api['entities.get'](U.u2, li.id)).toBeNull();
      expect(h.api['entities.get'](U.u1, 'ent_nope')).toBeNull();
      expect(h.api['entities.get'](U.u1, '')).toBeNull();
    });

    it('事件载荷只带 id，不带正文', () => {
      const big = 'x'.repeat(500);
      expect(() => assertEventPayload('memory.episode_written', { user_id: U.u1, episode_id: big })).toThrow(/ids only/);
      expect(() => assertEventPayload('memory.episode_written', { user_id: U.u1, content: 'hi' })).toThrow(/not declared/);
    });

    it('写入发出 memory.episode_written，遗忘发出 memory.forgotten（载荷只带 id）', () => {
      const { episode } = C.captureMemory({ userId: U.u1, type: 'important_info', contentRaw: '事件用例', writeOrigin: 'test' });
      C.applyForget({ id: U.u1 }, { episodeIds: [episode.id] });
      const names = h.events.map((e) => e.name);
      expect(names).toContain('memory.episode_written');
      expect(names).toContain('memory.forgotten');
      for (const e of h.events) expect(JSON.stringify(e.payload)).not.toContain('事件用例');
    });

    it('asks.next：空界面跟开关走；没答过的先问价值高的（出生年），答了换下一题；旧问卷的称呼变成「认一下」（src/memory/ask-bank.mjs）', () => {
      const api = h.api;
      const prev = process.env.MEMORY_ASK_V2;
      try {
        delete process.env.MEMORY_ASK_V2;
        expect(api['asks.next'](U.u1, { where: 'empty' })).toBeNull();
        const first = api['asks.next'](U.u1, { where: 'card', lang: 'zh' });
        expect(first).toMatchObject({ id: 'Q-B-02', form: 'open', text: '你是哪一年出生的？', target: 'basics.birth', world: 'birth_year' });
        process.env.MEMORY_ASK_V2 = 'on';
        expect(api['asks.next'](U.u1, { where: 'empty', lang: 'en' })).toMatchObject({ id: 'Q-B-02', text: 'What year were you born?' });
        expect(api['asks.next'](U.u1, { where: 'empty', exclude: ['Q-B-02'] })?.id).toBe('Q-B-03');
        api['profile.update'](U.u1, { core_identity: { name: 'Alex', location: 'Singapore', basics: { birth: '1990', hometown: 'Penang', family: [{ name: 'Mei' }] } } });
        const next = api['asks.next'](U.u1, { where: 'card', lang: 'zh' });
        // 还没答的只剩称呼和现在的阶段：称呼有旧的名字可认（价值 2 × 好答 2）> 阶段开放式（3 × 0.7）
        expect(next).toMatchObject({ id: 'Q-B-01', form: 'confirm', text: '我以后叫你「Alex」，可以吗？', prefill: { value: 'Alex', from: 'profile.name' } });
      } finally {
        if (prev === undefined) delete process.env.MEMORY_ASK_V2; else process.env.MEMORY_ASK_V2 = prev;
      }
    });

    it('asks.quietReason：最后那句话听着心情不好、或者在纠正智伴；平常的话和空的回 null（智伴先开口用）', () => {
      const why = h.api['asks.quietReason'];
      for (const [text, reason] of [['我今天好难过', 'low_mood'], ['你记错了，不是这样', 'correction'], ['明天几点开会', null], ['', null], [undefined, null]]) expect([text, why(text)]).toEqual([text, reason]);
    });

    it('asks.openGuessCount：只给数；开关不是 on 回 0，没有推测回 0，不让推测 / 暂停记忆回 0（简报每周那一张，§5.4 E）', () => {
      const api = h.api;
      const prev = process.env.MEMORY_ASK_V2;
      try {
        delete process.env.MEMORY_ASK_V2;
        expect(api['asks.openGuessCount'](U.u1)).toBe(0);
        process.env.MEMORY_ASK_V2 = 'on';
        expect(api['asks.openGuessCount'](U.u1)).toBe(0);
        h.ports.seed.setSettings(U.u1, { privacy_settings: { allow_guess: false } });
        expect(api['asks.openGuessCount'](U.u1)).toBe(0);
        h.ports.seed.setSettings(U.u1, { privacy_settings: { pause_memory: true } });
        expect(api['asks.openGuessCount'](U.u1)).toBe(0);
        expect(() => api['asks.openGuessCount']()).toThrow(/userId/);
      } finally {
        if (prev === undefined) delete process.env.MEMORY_ASK_V2; else process.env.MEMORY_ASK_V2 = prev;
      }
    });

    it('events.proposeCorrection：更正一条情节的年份 / 地点进待确认（回执 pending、kind 对）；同一条同样的改法回那一条；没 id、不是自己的、年份不对、什么都没给抛 invalid（世界开发方案 §4.5）', () => {
      const api = h.api;
      const { episode } = api['capture.write']({ userId: U.u1, type: 'important_info', contentRaw: '那年搬了一次家', writeOrigin: 'test' });
      const r = api['events.proposeCorrection'](U.u1, { id: episode.id, event_time: { value: '2014', precision: 'year' }, ref: 'w:1' });
      expect(r).toMatchObject({ status: 'pending' });
      expect(typeof r.receipt_id).toBe('string');
      expect(api['inbox.receipt'](U.u1, r.receipt_id)).toMatchObject({ kind: 'event_correction_suggest', status: 'pending', ref: 'w:1' });
      expect(api['events.proposeCorrection'](U.u1, { id: episode.id, event_time: { value: '2014', precision: 'year' } }).receipt_id).toBe(r.receipt_id);
      for (const bad of [{ event_time: { value: '2014', precision: 'year' } }, { id: 'ep_nope', event_time: { value: '2014', precision: 'year' } },
        { id: episode.id, event_time: { value: '14', precision: 'year' } }, { id: episode.id }]) {
        expect(() => api['events.proposeCorrection'](U.u1, bad), JSON.stringify(bad)).toThrow(expect.objectContaining({ code: 'invalid' }));
      }
      expect(() => api['events.proposeCorrection'](U.u2, { id: episode.id, event_time: { value: '2014', precision: 'year' } })).toThrow(expect.objectContaining({ code: 'invalid' }));
    });

    it('inbox.propose 的待办候选（kind task，世界今天的家提议的）：回执查得到，kind task、pending、带 ref；别人的回执查不到', () => {
      const api = h.api;
      const { id } = api['inbox.propose'](U.u1, { kind: 'task', status: 'pending', payload: { title: '今晚 23:00 前睡', due_date: '2026-12-02', ref: 'home:bed' }, source: 'world', source_trust: 'external', confidence: 0.5 });
      expect(typeof id).toBe('string');
      expect(api['inbox.receipt'](U.u1, id)).toMatchObject({ receipt_id: id, kind: 'task', status: 'pending', ref: 'home:bed', result: {} });
      expect(api['inbox.receipt'](U.u2, id)).toBe(null);
    });

    // 给 Gedo 世界的五个只读口（G1–G5）与出口扫描：用例在 ./world-reads-cases.mjs
    worldReadCases(() => ({ h, api: h.api, U }));
    // 「等你确认」里记忆这一块：用例在 ./waiting-cases.mjs
    waitingCases(() => ({ h, api: h.api, U }));
  });
}
