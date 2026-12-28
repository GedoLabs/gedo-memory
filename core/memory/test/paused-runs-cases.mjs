// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (c) 2026 GEDO PTE. LTD.
/**
 * 暂停了记忆的人，自己到点跑的那几趟不把他的记忆交给模型，恢复以后下一趟照常；每个人的那一段记在他名下，注销时等得到、叫得停
 *
 * 两棵树跑同一份：./paused-runs.test.mjs（新的引擎、新门面）和 （旧的）。
 *
 * @param {object} t 这棵树的那一套：store、Mem（memory-file.service）、Jobs（scheduled-jobs）、Summary（entity-summary.service）、
 *   ShareTags、Reasons（reason-sweep）、Annotate（annotation-backfill）、Rollups、GuessStore、Inbox（inbox.service），
 *   user() → 新账号的编号，connectAi(userId) 接上一个外部 AI，
 *   returning(userId) 记上「隔了很久回来」，isReturning(userId) → 记着没有，
 *   model＝{ calls: [{ taskId, text }], during(call) }：桩。during 在它答话之前叫，用来在半路上做点什么
 */
import { describe, it, expect, beforeEach, vi } from 'vitest';

export function pausedRunsCases(t) {
  const { Mem, Jobs, model, store } = t;
  const pause = (id, on = true, more = {}) => store.updateSettings(id, { privacy_settings: { pause_memory: on, ...more } });

  let n = 0;
  /** 一个人：这几天记下四条、一张有内容的卡、一句工作那面的小结。哪一处都带着只有他才有的那个词。 */
  function person({ paused = false } = {}) {
    const id = t.user(); n += 1;
    const word = `灯塔${n}号`;
    for (const s of ['周一开了会', '周二交了二稿', '周三和小敏吃饭', '周四跑了五公里']) {
      Mem.addEpisode(id, { type: 'important_info', contentRaw: `${word}：${s}`, dimensions: ['career'], writeOrigin: 'manual' });
    }
    store.upsertEntity(id, { name: `小敏${n}`, entity_type: 'person', relation: '同事', facts: [{ k: 'note', v: `${word}的搭档` }] });
    Mem.updateProfile(id, { semantic_memory: { dimensions: { career: { summary: `${word}快收尾了` } } } }, { actor: 'user' });
    if (paused) pause(id);
    return { id, word };
  }
  /** 哪几次把他的记忆交给了模型。 */
  const seen = (p) => [...new Set(model.calls.filter((c) => c.text.includes(p.word)).map((c) => c.taskId))].sort();

  /** 照着 turns.track 记一笔：谁的、叫不叫得停。leaving 里的人正在注销：一登记就叫停。 */
  function registry({ leaving = [] } = {}) {
    const rows = [];
    return {
      track: (userId, work, abort = null) => { rows.push({ userId, abort }); if (leaving.includes(userId)) abort?.abort(); return work; },
      of: (p) => rows.filter((r) => r.userId === p.id),
    };
  }

  beforeEach(() => { model.calls.length = 0; model.during = () => {}; });

  const NIGHTLY = ['entity.summary', 'memory.consolidate.semantic'];
  const WEEKLY = ['identity', 'memory.consolidate.semantic', 'memory.dimensions.assess'];

  describe('每晚、每周、每季', () => {
    it('每晚：整理、图鉴卡面的小结都跳过他，别人照跑；恢复以后的下一晚，那几条照样读到', async () => {
      const open = person(); const off = person({ paused: true });
      await Jobs.runNightlyForAll();
      expect(seen(open)).toEqual(expect.arrayContaining(NIGHTLY));
      expect(seen(off)).toEqual([]);
      expect(Mem.getUnconsolidatedEpisodes(off.id, { limit: 10 })).toHaveLength(4);

      pause(off.id, false); model.calls.length = 0;
      await Jobs.runNightlyForAll();
      expect(seen(off)).toEqual(expect.arrayContaining(NIGHTLY));
      expect(Mem.getUnconsolidatedEpisodes(off.id, { limit: 10 })).toHaveLength(0);
    });

    it('每周：整理、画像那段话、八维都跳过他；恢复以后的下一周照常', async () => {
      const open = person(); const off = person({ paused: true });
      await Jobs.runWeeklyForAll();
      expect(seen(open)).toEqual(expect.arrayContaining(WEEKLY));
      expect(seen(off)).toEqual([]);
      pause(off.id, false); model.calls.length = 0;
      await Jobs.runWeeklyForAll();
      expect(seen(off)).toEqual(expect.arrayContaining(WEEKLY));
    });

    it('每季：小结跳过他', async () => {
      const open = person(); const off = person({ paused: true });
      await Jobs.runQuarterlyForAll();
      expect(seen(open)).toEqual(['memory.consolidate.quarterly']);
      expect(seen(off)).toEqual([]);
    });

    it('隔了很久回来的补跑：停着的不跑、标记留着；恢复以后的下一晚补上，标记才清', async () => {
      const open = person(); const off = person({ paused: true });
      for (const p of [open, off]) t.returning(p.id);
      await Jobs.runNightlyForAll();
      expect([t.isReturning(open.id), t.isReturning(off.id)]).toEqual([false, true]);
      expect(seen(off)).toEqual([]);

      pause(off.id, false); model.calls.length = 0;
      await Jobs.runNightlyForAll();
      expect(t.isReturning(off.id)).toBe(false);
      expect(seen(off)).toEqual(expect.arrayContaining(['identity', 'memory.dimensions.assess']));
    });

    it('每周那一趟跑到一半他才暂停：手上这一步办完就停；补跑的标记也留着', async () => {
      const p = person(); t.returning(p.id);
      model.during = (c) => { if (c.text.includes(p.word) && c.taskId === 'memory.dimensions.assess') pause(p.id); };
      await Jobs.runNightlyForAll();
      const after = model.calls.map((c) => c.taskId).lastIndexOf('memory.dimensions.assess');
      expect(after).toBeGreaterThan(0);
      expect(model.calls.slice(after + 1).filter((c) => c.text.includes(p.word))).toEqual([]);
      expect(t.isReturning(p.id)).toBe(true);
    });

    it('关了「让 Gedo 推测」又暂停着：存下的推测照删，不叫模型', async () => {
      const p = person({ paused: true });
      t.GuessStore.writeStoredGuesses(p.id, [{ target: 'basics.birth', options: [{ value: '1990', display: '1990', p: 0.6 }], evidence: [{ kind: 'episode', id: 'e1' }] }]);
      expect(t.GuessStore.readStoredGuesses(p.id)).toHaveLength(1);
      pause(p.id, true, { allow_guess: false });
      await Jobs.runNightlyForAll();
      expect(t.GuessStore.readStoredGuesses(p.id)).toHaveLength(0);
      expect(seen(p)).toEqual([]);
    });
  });

  describe('图鉴卡面的小结', () => {
    it('进程起来那趟、改了卡以后那次都跳过他；他自己点「重新生成」的照办；恢复以后补上', async () => {
      const off = person({ paused: true });
      const card = store.listEntities(off.id)[0];
      await t.Summary.sweepAll();
      t.Summary.markDirty(off.id, card.id);
      await t.Summary.flushDirty();
      expect(seen(off)).toEqual([]);
      await t.Summary.generateFor(off.id, card.id, { force: true });
      expect(seen(off)).toEqual(['entity.summary']);

      const other = person({ paused: true });
      pause(other.id, false); model.calls.length = 0;
      await t.Summary.sweepAll();
      expect(seen(other)).toEqual(['entity.summary']);
    });
  });

  describe('一刻钟一趟的、按名单补的', () => {
    /** 三趟各跑一次，都给这两个人开着。 */
    const sweeps = {
      'memory.share.tag': (ids, more) => t.ShareTags.runTagSweep({ userIds: ids, ...more }),
      'memory.reasons.judge': (ids, more) => t.Reasons.runReasonSweep({ userIds: ids, isOpen: () => true, env: { MEMORY_REASONS: 'on' }, ...more }),
      'memory.annotate.backfill': (ids, more) => t.Annotate.runAnnotationBackfill({ userIds: ids, env: { MEMORY_ANNOTATE_BACKFILL: 'on' }, ...more }),
    };
    for (const [task, run] of Object.entries(sweeps)) {
      it(`${task}：跳过他，别人照跑；恢复以后的下一趟轮到他`, async () => {
        const open = person(); const off = person({ paused: true });
        for (const p of [open, off]) t.connectAi(p.id);
        const r = await run([off.id, open.id]);
        expect([seen(off), seen(open)]).toEqual([[], [task]]);
        expect(r.users).toBe(1);
        pause(off.id, false); model.calls.length = 0;
        await run([off.id]);
        expect(seen(off)).toEqual([task]);
      });
    }
  });

  describe('点了收下以后，自己马上补的那一趟', () => {
    /** 收下三条。有 category 的是从别家 AI 搬来的，会补一趟整理；没有的是资料里读出来的，只猜该建哪些卡。 */
    const take = (p, category) => t.Inbox.processCaptureDecisions({ id: p.id }, ['爱喝手冲', '每周游两次泳', '在学吉他'].map((s) => ({
      decision: 'approve',
      id: store.createCapture(p.id, { source: 'import', source_id: `src_${p.id}`, payload: { type: 'important_info', category, content: `${p.word}：${s}` } }).id,
    })));
    for (const [what, category, task] of [['搬过来的', 'identity', 'memory.consolidate.semantic'], ['资料里读出来的', undefined, 'memory.entities.suggest']]) {
      it(`${what}：停着的不补，刚收下就暂停的也不补，别人照补；恢复以后的下一晚照常`, async () => {
        process.env.ENTITY_SUGGEST_DEBOUNCE_MS = '0';
        const off = person({ paused: true }); const then = person(); const open = person();
        expect((await take(off, category)).confirmed).toHaveLength(3);
        await take(then, category); pause(then.id);
        await take(open, category);
        await vi.waitFor(() => expect(seen(open)).toContain(task), { timeout: 5_000 });
        await new Promise((r) => { setTimeout(r, 30); });
        expect([seen(off), seen(then)]).toEqual([[], []]);

        pause(off.id, false); model.calls.length = 0;
        await Jobs.runNightlyForAll();
        expect(model.calls.filter((c) => c.taskId === 'memory.consolidate.semantic' && c.text.includes(`${off.word}：在学吉他`))).toHaveLength(1);
        expect(seen(off)).toContain('memory.entities.suggest');
      });

      it(`${what}：正补着，记在他名下，注销时等它收完尾`, async () => {
        process.env.ENTITY_SUGGEST_DEBOUNCE_MS = '0';
        const p = person(); const works = []; const settled = [];
        t.Inbox.setWorkTracker((userId, work) => { if (userId === p.id) works.push(work.then(() => settled.push(true))); return work; });
        const waiting = [];
        model.during = (c) => (c.text.includes(p.word) ? new Promise((done) => { waiting.push(done); }) : undefined);
        const runs = category ? 2 : 1;     // 搬过来的两趟都补：整理，和猜该建哪些卡
        await take(p, category);
        await vi.waitFor(() => expect(waiting).toHaveLength(runs), { timeout: 5_000 });
        expect([works.length, settled.length]).toEqual([runs, 0]);
        model.during = () => {};
        for (const done of waiting) done();
        await Promise.all(works);
        expect(settled).toHaveLength(runs);
        t.Inbox.setWorkTracker((_userId, work) => work);
      });
    }
  });

  describe('拒绝过把数据交给 AI 的', () => {
    // 别的几趟在选人那一步就滤掉了；这两趟的名单是自己来的
    it('打标签、隔了很久回来的补跑也跳过他，别人照跑；改了主意以后下一趟轮到他', async () => {
      const open = person(); const off = person();
      const answer = (status) => store.updateSettings(off.id, { ai_consent: { status } });
      const both = async () => { await t.ShareTags.runTagSweep({ userIds: [off.id, open.id] }); await Jobs.runNightlyForAll(); };
      answer('declined');
      for (const p of [open, off]) { t.connectAi(p.id); t.returning(p.id); }
      await both();
      const theirs = ['identity', 'memory.dimensions.assess', 'memory.share.tag'];
      expect(seen(off)).toEqual([]);
      expect(seen(open)).toEqual(expect.arrayContaining(theirs));
      expect([t.isReturning(open.id), t.isReturning(off.id)]).toEqual([false, true]);

      answer('granted'); model.calls.length = 0;
      await both();
      expect(seen(off)).toEqual(expect.arrayContaining(theirs));
      expect(t.isReturning(off.id)).toBe(false);
    });
  });

  describe('注销时等得到、叫得停', () => {
    it('每一趟都把每个人的那一段记在他名下；停着的人没有活，不用记（只有推测那一段，删的事照办）', async () => {
      const open = person(); const off = person({ paused: true });
      for (const p of [open, off]) { t.connectAi(p.id); t.returning(p.id); }
      const switched = async (env, run) => {
        Object.assign(process.env, env);
        try { return await run(); } finally { for (const k of Object.keys(env)) delete process.env[k]; }
      };
      const runs = {
        nightly: (track) => Jobs.runNightlyForAll({ track }),
        nightlyAll: (track) => switched({ MEMORY_ANNOTATE_BACKFILL: 'on', MEMORY_ROLLUP: 'on' }, () => Jobs.runNightlyForAll({ track })),
        weekly: (track) => Jobs.runWeeklyForAll({ track }),
        quarterly: (track) => Jobs.runQuarterlyForAll({ track }),
        boot: (track) => t.Summary.sweepAll({ track }),
        share: (track) => t.ShareTags.runTagSweep({ userIds: [open.id, off.id], track }),
        reasons: (track) => t.Reasons.runReasonSweep({ userIds: [open.id, off.id], isOpen: () => true, env: { MEMORY_REASONS: 'on' }, track }),
        annotate: (track) => t.Annotate.runAnnotationBackfill({ userIds: [open.id, off.id], env: { MEMORY_ANNOTATE_BACKFILL: 'on' }, track }),
        rollups: (track) => t.Rollups.runRollups({ userIds: [open.id, off.id], env: { MEMORY_ROLLUP: 'on' }, track }),
      };
      const got = {};
      for (const [name, run] of Object.entries(runs)) {
        const reg = registry();
        await run(reg.track);
        got[name] = [open, off].map((p) => reg.of(p).map((r) => (r.abort ? 'stoppable' : 'plain')).join(' '));
      }
      expect(got).toEqual({
        // 会话复盘、整理、卡面小结、推测、回来补的每周
        nightly: ['stoppable stoppable stoppable plain stoppable', 'plain'],
        nightlyAll: ['plain plain stoppable stoppable stoppable plain', 'plain plain'],     // 前面多了补标注、概述
        weekly: ['stoppable', ''],
        quarterly: ['stoppable', ''],
        boot: ['stoppable', 'stoppable'],
        share: ['plain', ''],
        reasons: ['plain', ''],
        annotate: ['plain', ''],
        rollups: ['plain', 'plain'],
      });
    });

    it('正在注销的：一样都不起，补跑的标记也不清', async () => {
      const gone = person(); t.returning(gone.id);
      const { track } = registry({ leaving: [gone.id] });
      await Jobs.runNightlyForAll({ track });
      await Jobs.runWeeklyForAll({ track });
      await Jobs.runQuarterlyForAll({ track });
      expect(seen(gone)).toEqual([]);
      expect(t.isReturning(gone.id)).toBe(true);
      expect(Mem.getUnconsolidatedEpisodes(gone.id, { limit: 10 })).toHaveLength(4);
    });

    it('办到一半才注销：每周那一趟、卡面小结都是办完手上这一步就停', async () => {
      const p = person();
      const stops = [];
      const track = (userId, work, abort = null) => { if (userId === p.id && abort) stops.push(abort); return work; };
      model.during = (c) => { if (c.text.includes(p.word)) for (const s of stops) s.abort(); };
      await Jobs.runWeeklyForAll({ track });
      expect(seen(p)).toContain('memory.consolidate.semantic');
      expect(seen(p).filter((task) => ['identity', 'memory.dimensions.assess'].includes(task))).toEqual([]);

      stops.length = 0; model.calls.length = 0;
      store.upsertEntity(p.id, { name: `老陈${n}`, entity_type: 'person', relation: '客户', facts: [{ k: 'note', v: `${p.word}的甲方` }] });
      await t.Summary.sweepAll({ track });
      expect(model.calls.filter((c) => c.text.includes(p.word))).toHaveLength(1);
    });
  });
}
