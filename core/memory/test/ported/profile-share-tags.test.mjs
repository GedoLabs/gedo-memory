// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (c) 2026 GEDO PTE. LTD.
/**
 * 画像文字接模型打标（10-13）：画像整合会把原话改写成关键词表认不出的转述（10-11 三轮漏挡都是这个形状），
 * 情节早有模型标，画像只有关键词。这里钉住：
 *   ① 打标之前：说到身体的（看心理咨询）先按「拿不准」不给（12-24）；关键词认不出的另两句（去寺庙、攒钱辞职）照旧给出去——剩下的缺口；
 *   ② 打过标之后默认档不给，「敏感类：只给概括」换成一句概括、「给」原样给；
 *   ③ 整合改写过的句子是新键：旧键清掉，新句子没打过标就照旧按关键词判（不会因为缓存里有旧标就误判）；
 *   ④ 定时打标那一轮情节打完接着打画像；记忆目录不在时不建目录（注销后别把目录长回来）。
 *
 * Run: npx vitest run test/ported/profile-share-tags.test.mjs
 *
 *（建账号落在假端口种子上），静态 import——数据根由它绑的测试宿主定（host.config.dataDir 优先），beforeAll 里另设
 * GEDO_DATA_DIR 不再生效，去掉，引擎模块随之改在装载期 import；④ 的 store.createPat 换成本地小工具：令牌归 connect，经 ported.rebind 种进 principal.listPats。
 */
import { describe, it, expect } from 'vitest';
import fs from 'node:fs';
import { Store, ported } from '../helpers/ported-host.mjs';
import { createFakePorts } from '../../host/fake-ports.mjs';

let store, Mem, Reads, Share, Tags, ShareTags, dataPath;

// 令牌归 connect：旧 store.createPat 换成种进 principal.listPats 的本地账
const pats = new Map();
await ported.rebind({ ports: createFakePorts({ principal: { listPats: (userId) => [...(pats.get(userId) ?? [])] } }) });
const createPat = (userId, { name, scopes, token_hash, token_prefix }) => {
  const row = { id: `pat_${pats.size + 1}`, user_id: userId, name, scopes, token_hash, token_prefix, created_at: new Date().toISOString(), revoked_at: null };
  pats.set(userId, [...(pats.get(userId) ?? []), row]);
  return row;
};

// 引擎模块在装载期就 import（旧的放在 beforeAll 里，是为了先改 GEDO_DATA_DIR；那一步已去掉，留在钩子里只会撞 10 秒钩子超时）
store = Store();
Mem = await import('../../src/memory/memory-file.service.mjs');
Reads = await import('../../src/mcp/memory-reads.mjs');
Share = await import('../../src/lib/share-scope.mjs');
Tags = await import('../../src/memory/profile-share-tags.mjs');
ShareTags = await import('../../src/memory/share-tags.mjs');
({ dataPath } = await import('../../src/lib/data-dir.mjs'));

const COUNSELOR = 'Seeing a counselor every Thursday to work through burnout';
const TEMPLE = 'Sundays belong to temple and family';
const SAVING = 'Quietly saving up to leave the job by spring';
const PLAIN = 'Writes 400 words before work';

/** 只认这几句的假打标器（形状与 share-tags 的 normalizeTags 输出一致）。 */
const fakeTagTexts = (calls) => async (texts) => {
  calls.push(texts.length);
  return texts.map((t) => ({
    context: null,
    sensitive: t.includes('counselor') ? ['health'] : t.includes('temple') ? ['beliefs'] : t.includes('saving up') ? ['finance'] : [],
  }));
};

function seedUser() {
  const u = store.createUser({ email: `pt_${Math.random().toString(36).slice(2)}@t.io`, password_hash: 'x' });
  Mem.addEpisode(u.id, { type: 'important_info', contentRaw: '占位，让记忆目录存在', writeOrigin: 'manual' });
  Mem.updateProfile(u.id, {
    core_identity: { name: 'Alex', values: { top_priorities: [TEMPLE, 'Family first'] } },
    semantic_memory: { dimensions: { growth: { summary: PLAIN, patterns: [COUNSELOR] }, career: { summary: SAVING } } },
  });
  return u;
}
const dims = (p) => p.semantic.dimensions;

describe('画像文字的模型标', () => {
  it('① 打标之前：说到身体的先不给；关键词认不出的另两句照旧给出去（剩下的缺口）', () => {
    const u = seedUser();
    for (const t of [COUNSELOR, TEMPLE, SAVING]) expect(Share.sensitiveOfText(t)).toEqual([]);
    const p = Reads.readProfile(u.id);
    expect(dims(p).growth).toEqual({});
    expect(dims(p).career.summary).toBe(SAVING);
    expect(p.identity.values.top_priorities).toContain(TEMPLE);
    // 只接了世界的账号从不打标：世界那份照旧只按关键词，不然这一句永远拿不出来
    const world = Reads.readProfile(u.id, { share: Share.readShare(null, { defaults: Share.WORLD_DEFAULT_SHARE }) });
    expect(dims(world).growth.patterns).toContain(COUNSELOR);
  });

  it('② 打过标之后：默认档不给；只给概括＝一句概括；给＝原样', async () => {
    const u = seedUser();
    const calls = [];
    const r = await Tags.tagProfile(u.id, { tagTexts: fakeTagTexts(calls) });
    expect(r.tagged).toBeGreaterThanOrEqual(4);
    expect(calls).toHaveLength(1);

    const p = Reads.readProfile(u.id);
    expect(dims(p).growth).toEqual({});                       // 含心理咨询那句：整维不给
    expect(dims(p).career).toEqual({});
    expect(p.identity.values.top_priorities).toEqual(['Family first']);

    const summary = Reads.readProfile(u.id, { share: { ...Share.DEFAULT_SHARE, preset: 'custom', sensitive: 'summary' } });
    expect(dims(summary).growth.summary).toMatch(/health/i);
    expect(JSON.stringify(summary)).not.toContain('counselor');

    const full = Reads.readProfile(u.id, { share: { ...Share.DEFAULT_SHARE, preset: 'custom', sensitive: 'full' } });
    expect(dims(full).growth.patterns).toContain(COUNSELOR);
  });

  it('③ 整合改写过的句子＝新键：旧键清掉，新句子没打过标就按关键词判', async () => {
    const u = seedUser();
    await Tags.tagProfile(u.id, { tagTexts: fakeTagTexts([]) });
    const rewritten = 'Keeps a steady Thursday routine';
    Mem.updateProfile(u.id, { semantic_memory: { dimensions: { growth: { summary: PLAIN, patterns: [rewritten] }, career: { summary: SAVING } } } });
    const before = JSON.parse(fs.readFileSync(dataPath('memories', u.id, 'profile-share-tags.json'), 'utf8')).tags;
    expect(before[Tags.textKey(COUNSELOR)]).toBeTruthy();

    expect(dims(Reads.readProfile(u.id)).growth.patterns).toEqual([rewritten]);   // 没打过标：照旧给
    const calls = [];
    await Tags.tagProfile(u.id, { tagTexts: fakeTagTexts(calls) });
    expect(calls).toEqual([1]);                                                   // 只送新的那一句
    const after = JSON.parse(fs.readFileSync(dataPath('memories', u.id, 'profile-share-tags.json'), 'utf8')).tags;
    expect(after[Tags.textKey(COUNSELOR)]).toBeUndefined();
    expect(after[Tags.textKey(rewritten)]).toEqual({ sensitive: [], at: expect.any(String) });
  });

  it('④ 定时那一轮情节打完接着打画像；模型不可用就停；记忆目录不在不建', async () => {
    const u = seedUser();
    const token = `t_${Math.random()}`;
    createPat(u.id, { name: 'Trial', scopes: ['profile.read'], token_hash: token, token_prefix: 'gedo_pat_x' });
    const runTaskFn = async (messages) => {
      const items = JSON.parse(messages[1].content.replace(/^<notes>\n|\n<\/notes>$/g, ''));
      return { items: items.map((x) => ({ i: x.i, context: 'life', sensitive: x.text.includes('counselor') ? ['health'] : [] })) };
    };
    const r = await ShareTags.tagUser(u.id, { runTaskFn });
    expect(r.calls).toBeGreaterThanOrEqual(2);                 // 一批情节 + 一批画像
    expect(dims(Reads.readProfile(u.id)).growth).toEqual({});

    const down = await Tags.tagProfile(seedUser().id, { tagTexts: async () => null });
    expect(down).toMatchObject({ calls: 1, tagged: 0 });

    const gone = seedUser();
    Mem.wipeUserMemory(gone.id);
    await Tags.tagProfile(gone.id, { tagTexts: fakeTagTexts([]), profile: { core_identity: { values: { top_priorities: [TEMPLE] } } } });
    expect(fs.existsSync(dataPath('memories', gone.id))).toBe(false);
  });
});
