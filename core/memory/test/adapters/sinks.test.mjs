// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (c) 2026 GEDO PTE. LTD.
/**
 * 下沉组适配器（migration/adapters.json 里切法为 sink / sink:kernel / plugin:ingest-hooks 的四个文件）：
 *   src/mcp/memory-mcp-server.mjs              MEMORY_CONTRACT_VERSION · captureCapCheck（两道按人上限，数记忆切片里的候选）
 *   src/lib/persona-policy.mjs                 EPISODE_AUDIENCES
 *   src/services/attachment-content.service.mjs resolveUploadPath（UPLOADS_DIR 由 ../http/uploads.mjs 给，这里 mock 成临时目录）
 *   src/services/conversation.service.mjs      captureToCandidate · _postProcessTurn（→ plugins.ingestHooks[].afterTurn）
 */
import { describe, it, expect, beforeEach, afterEach, afterAll, vi } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { createRealTestHost } from '../helpers/real-host.mjs';
import { createFakePorts } from '../../host/fake-ports.mjs';
import { bindHost, unbindHost, kernel, MemoryPortMissing, MemoryHostUnbound } from '../../src/_host/binding.mjs';
import { MEMORY_CONTRACT_VERSION, captureCapCheck } from '../../src/mcp/memory-mcp-server.mjs';
import { EPISODE_AUDIENCES } from '../../src/lib/persona-policy.mjs';
import { resolveUploadPath } from '../../src/services/attachment-content.service.mjs';
import { UPLOADS_DIR } from '../../src/http/uploads.mjs';
import { captureToCandidate, _postProcessTurn } from '../../src/services/conversation.service.mjs';

// UPLOADS_DIR 归 http/uploads.mjs 的适配器（另一组写）；这里只测 resolveUploadPath 自己的判定，所以把它换成临时目录
vi.mock('../../src/http/uploads.mjs', async () => {
  const fs = await import('node:fs');
  const os = await import('node:os');
  const path = await import('node:path');
  return { UPLOADS_DIR: fs.mkdtempSync(path.join(os.tmpdir(), 'gedo-memory-uploads-')) };
});

const HOUR = 3600 * 1000;
const NOW = Date.parse('2026-11-03T12:00:00Z');

/** 与旧树 store.countCaptures 同义，读的是真宿主上记忆自己的 pendingCaptures 切片（Store() 适配器给引擎的就是这一份）。 */
function sliceStore() {
  const col = () => kernel().store.col('pendingCaptures');
  return {
    countCaptures(userId, { status = null, source = null, sinceMs = null, kind = null, tier = null } = {}) {
      return col().count((x) => x.user_id === userId
        && (!status || x.status === status) && (!source || x.source === source)
        && (!kind || x.kind === kind) && (!tier || x.tier === tier)
        && (sinceMs == null || Date.parse(x.created_at) >= sinceMs));
    },
    seed(userId, n, row) {
      for (let i = 0; i < n; i += 1) col().insert({ user_id: userId, kind: 'memory', status: 'pending', source: 'auto_extract', created_at: new Date(NOW).toISOString(), payload: { content: `c${i}` }, ...row });
    },
  };
}

describe('memory-mcp-server（sink）', () => {
  let t;
  beforeEach(async () => { t = await createRealTestHost(); bindHost(t.host); });
  afterEach(() => { unbindHost(); t.cleanup(); });

  it('契约版本照抄旧值', () => {
    expect(MEMORY_CONTRACT_VERSION).toBe('1.8');
  });

  it('两道都没到：放行', () => {
    const s = sliceStore();
    s.seed('u1', 499, {});
    s.seed('u1', 99, { source: 'mcp', status: 'accepted' });
    expect(captureCapCheck(s, 'u1', NOW)).toEqual({ ok: true });
  });

  it('待确认满 500（所有来源）：review_queue_full', () => {
    const s = sliceStore();
    s.seed('u1', 500, {});
    const r = captureCapCheck(s, 'u1', NOW);
    expect(r.ok).toBe(false);
    expect(r.notice.split(' — ')[0]).toBe('review_queue_full'); // session-ingest 只取破折号前那一段
    expect(r.notice).toContain('500 memories waiting for review');
  });

  it('24 小时内经 MCP 进来满 100（不论状态）：daily_limit_reached；窗口外的不算', () => {
    const s = sliceStore();
    s.seed('u1', 100, { source: 'mcp', status: 'accepted', created_at: new Date(NOW - 23 * HOUR).toISOString() });
    const r = captureCapCheck(s, 'u1', NOW);
    expect(r).toMatchObject({ ok: false });
    expect(r.notice.split(' — ')[0]).toBe('daily_limit_reached');
    expect(r.notice).toContain('100 memories were proposed through AI connections');
    // 同样 100 条，挪到 25 小时前：放行
    expect(captureCapCheck(s, 'u1', NOW + 2 * HOUR)).toEqual({ ok: true });
  });

  it('两道都满时先报待确认；别人的候选不算', () => {
    const s = sliceStore();
    s.seed('u1', 500, { source: 'mcp' });
    expect(captureCapCheck(s, 'u1', NOW).notice).toMatch(/^review_queue_full — /);
    expect(captureCapCheck(s, 'u2', NOW)).toEqual({ ok: true });
  });

  it('now 缺省是此刻', () => {
    const s = sliceStore();
    s.seed('u1', 100, { source: 'mcp', status: 'accepted', created_at: new Date().toISOString() });
    expect(captureCapCheck(s, 'u1').notice).toMatch(/^daily_limit_reached — /);
  });

  it('问 store 的两句与旧树逐字相同（Store() 适配器的 countCaptures 就按这两个过滤器实现）；待确认满了不再问第二句', () => {
    const calls = [];
    const counts = [0, 0];
    const spy = { countCaptures: (uid, filter) => { calls.push([uid, filter]); return counts[calls.length - 1]; } };
    expect(captureCapCheck(spy, 'u9', NOW)).toEqual({ ok: true });
    expect(calls).toEqual([['u9', { status: 'pending' }], ['u9', { source: 'mcp', sinceMs: NOW - 24 * HOUR }]]);
    calls.length = 0;
    counts[0] = 500;
    expect(captureCapCheck(spy, 'u9', NOW).ok).toBe(false);
    expect(calls).toHaveLength(1);
  });
});

describe('persona-policy（sink）', () => {
  it('EPISODE_AUDIENCES 与旧树同值同序', () => {
    expect(EPISODE_AUDIENCES).toEqual(['inherit', 'everyone', 'acquaintance', 'intimate', 'never']);
    expect(EPISODE_AUDIENCES.includes('never')).toBe(true);
    expect(EPISODE_AUDIENCES.includes('public')).toBe(false);
  });
});

describe('attachment-content resolveUploadPath（sink:kernel）', () => {
  const file = 'chat_user1234_0f8fad5b-d9cb-469f-a165-70867728950e.png';
  const legacy = 'chat_user1234_1727000000000.txt';
  beforeEach(() => {
    fs.writeFileSync(path.join(UPLOADS_DIR, file), 'png');
    fs.writeFileSync(path.join(UPLOADS_DIR, legacy), 'txt');
    fs.writeFileSync(path.join(UPLOADS_DIR, 'avatar_user1234.png'), 'x');
  });
  afterAll(() => fs.rmSync(UPLOADS_DIR, { recursive: true, force: true }));

  it('相对地址、带 origin 与签名参数的绝对地址都解析到 UPLOADS_DIR 里的文件', () => {
    const want = path.join(path.resolve(UPLOADS_DIR), file);
    expect(resolveUploadPath(`/public/v1/uploads/${file}`, { userId: 'user1234-rest-of-id' })).toBe(want);
    expect(resolveUploadPath(`https://gedo.ai/public/v1/uploads/${file}?exp=1&sig=abc`, { userId: 'user1234' })).toBe(want);
    expect(resolveUploadPath(`/public/v1/uploads/${file}`)).toBe(want); // 不给 userId 不核属主
    expect(resolveUploadPath(`/public/v1/uploads/${legacy}`, { userId: 'user1234' })).toBe(path.join(path.resolve(UPLOADS_DIR), legacy)); // 旧毫秒时间戳文件名照样认
  });

  it('属主前缀对不上、不是聊天上传、文件不在、路径不对：一律 null', () => {
    expect(resolveUploadPath(`/public/v1/uploads/${file}`, { userId: 'someoneElse' })).toBeNull();
    expect(resolveUploadPath('/public/v1/uploads/avatar_user1234.png', { userId: 'user1234' })).toBeNull();
    expect(resolveUploadPath('/public/v1/uploads/chat_user1234_missing.png', { userId: 'user1234' })).toBeNull();
    expect(resolveUploadPath(`/uploads/${file}`, { userId: 'user1234' })).toBeNull();
    expect(resolveUploadPath('/public/v1/uploads/../store.json')).toBeNull();
    expect(resolveUploadPath('/public/v1/uploads/..')).toBeNull();
    expect(resolveUploadPath('/public/v1/uploads/a%2F..%2Fx')).toBeNull();
    expect(resolveUploadPath('https://[bad')).toBeNull();
    expect(resolveUploadPath('')).toBeNull();
    expect(resolveUploadPath(undefined)).toBeNull();
  });

  it('真 Node、不 mock：UPLOADS_DIR 走真的 http/uploads.mjs（数据根 GEDO_DATA_DIR 下的 uploads/），与 wipeUserUploads 删的是同一个目录', () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'gedo-memory-sinks-real-'));
    try {
      fs.mkdirSync(path.join(root, 'uploads'));
      fs.writeFileSync(path.join(root, 'uploads', file), 'png');
      const src = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../src');
      const script = `
        const { resolveUploadPath } = await import(${JSON.stringify(pathToFileURL(path.join(src, 'services/attachment-content.service.mjs')).href)});
        const { UPLOADS_DIR } = await import(${JSON.stringify(pathToFileURL(path.join(src, 'http/uploads.mjs')).href)});
        console.log(JSON.stringify({
          dir: UPLOADS_DIR,
          hit: resolveUploadPath('/public/v1/uploads/${file}', { userId: 'user1234' }),
          other: resolveUploadPath('/public/v1/uploads/${file}', { userId: 'otherusr' }),
        }));`;
      const r = spawnSync(process.execPath, ['--input-type=module', '-e', script], {
        env: { ...process.env, GEDO_DATA_DIR: root, DATA_DIR: '' }, encoding: 'utf8', timeout: 20_000,
      });
      expect(r.status, r.stderr).toBe(0);
      const out = JSON.parse(r.stdout.trim().split('\n').pop());
      expect(out.dir).toBe(path.join(root, 'uploads'));
      expect(out.hit).toBe(path.join(root, 'uploads', file));
      expect(out.other).toBeNull();
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });
});

describe('conversation.service captureToCandidate（sink）', () => {
  // 旧树 test/preference-suggest-copy.test.mjs ③ 的两条，原样
  const legacy = {
    id: 'cap_legacy', kind: 'preference_suggest', status: 'pending', created_at: '2026-09-20T00:00:00Z',
    payload: { pref_key: 'pace', pref_value: 'relaxed', quote: '别排太满', content: '偏好：pace = relaxed（他说：「别排太满」）' },
  };

  it('旧候选按读出时的账号语言重拼', () => {
    const en = captureToCandidate(legacy, 'en');
    expect(en).toMatchObject({ kind: 'preference_suggest', pref_key: 'pace', pref_value: 'relaxed', pref_quote: '别排太满' });
    expect(en.content).toBe('Preference · Pace: Relaxed (Original: “别排太满”)');
    expect(captureToCandidate(legacy, 'zh').content).toBe('偏好 · 节奏：宽松（原话：「别排太满」）');
  });

  it('别的 kind 不带 pref_*，content 原样', () => {
    const mem = captureToCandidate({ id: 'm', kind: 'memory', payload: { content: '周五交房租', quote: 'x' } }, 'zh');
    expect(mem.content).toBe('周五交房租');
    expect(mem).toMatchObject({ pref_key: null, pref_value: null, pref_quote: null });
  });

  it('完整形状：槽位标签跟语言、人物卡键、来路、证据；没有 organize 键', () => {
    const cap = {
      id: 'cap_1', kind: 'entity_fact', status: 'pending', importance: 'core', confidence: 0.9, slot_id: 'relationships.important_people',
      source: 'mcp', source_id: 'src_1', created_at: '2026-11-01T00:00:00Z', evidence: [{ kind: 'turn', excerpt: '我妈叫林芳' }],
      payload: { content: '妈妈叫林芳', entity_id: 'ent_1', name: '林芳', entity_type: 'person', k: 'relation', v: 'mother', tags: ['family'], category: 'people', said_at: '2026-10-01', person: { name: '林芳' }, platform: 'chatgpt' },
    };
    const c = captureToCandidate(cap);
    expect(c).toEqual({
      id: 'cap_1', kind: 'entity_fact', status: 'pending', importance: 'core', confidence: 0.9,
      slot_id: 'relationships.important_people', slot_label: 'Key relationships', type: null, content: '妈妈叫林芳', title: null, due_date: null, tags: ['family'],
      entity_id: 'ent_1', entity_name: '林芳', entity_type: 'person', fact_key: 'relation', fact_value: 'mother',
      pref_key: null, pref_value: null, pref_quote: null, source_id: 'src_1', source: 'mcp',
      category: 'people', said_at: '2026-10-01', person_name: '林芳', platform: 'chatgpt',
      evidence: [{ kind: 'turn', excerpt: '我妈叫林芳' }], created_at: '2026-11-01T00:00:00Z',
    });
    expect(captureToCandidate(cap, 'zh').slot_label).toBe('重要关系');
    expect('organize' in c).toBe(false);
  });

  it('整理提议带 organize；run_id 缺省退到 turn_id；没有 payload 也不抛', () => {
    const merge = captureToCandidate({ id: 'o1', kind: 'organize_merge', turn_id: 'run_9', payload: { keep: { id: 'e1' }, drop: { id: 'e2' } } });
    expect(merge.organize).toEqual({ run_id: 'run_9', keep: { id: 'e1' }, drop: { id: 'e2' } });
    const archive = captureToCandidate({ id: 'o2', kind: 'organize_archive', payload: { run_id: 'run_1', episode: { id: 'e3' } } });
    expect(archive.organize).toEqual({ run_id: 'run_1', episode: { id: 'e3' } });
    const bare = captureToCandidate({ id: 'b', kind: 'todo' });
    expect(bare).toMatchObject({ content: '', tags: [], evidence: [], slot_label: null, entity_name: null });
  });
});

describe('conversation.service _postProcessTurn（记忆自己的回合后处理 + plugin:ingest-hooks）', () => {
  let t;
  const user = { id: 'u1', email: 'u1@example.com' };
  const history = [{ role: 'user', content: '前一句', metadata: {} }, { role: 'assistant', content: '前一句的回复', metadata: {} }];
  const opts = {
    now: '2026-11-02T08:00:00.000Z', conversationId: 'conv_1', turnId: 'msg_1', userMessageId: 'msg_1', assistantMessageId: 'msg_2',
    assistantText: '好的', sourceKey: 'pat:abc', adoptAssistant: true,
    captureGate: { source: { type: 'pat', key: 'pat:abc', label: 'Claude Code', session: true }, decision: 'session', reasons: ['session_as_own'] },
  };
  async function withHooks(ingestHooks, settings) {
    const ports = createFakePorts({ plugins: { ingestHooks } });
    if (settings) ports.seed.setSettings('u1', settings);
    t = await createRealTestHost({ ports });
    bindHost(t.host);
  }
  afterEach(() => { unbindHost(); t?.cleanup(); t = null; });

  it('没绑宿主：抛 MemoryHostUnbound（暂停开关问不到不学）；没人登记：只有记忆自己那份（「你好」什么都不出）', async () => {
    await expect(_postProcessTurn(user, '你好', history, opts)).rejects.toBeInstanceOf(MemoryHostUnbound);
    await withHooks(undefined);
    await expect(_postProcessTurn(user, '你好', history, opts)).resolves.toEqual([]);
    await withHooks([{ afterSession: async () => {} }]); // 只登记了别的方法的钩子跳过
    await expect(_postProcessTurn(user, '你好', history, opts)).resolves.toEqual([]);
  });

  it('按登记顺序叫每个 afterTurn，turn 带齐会话写入给的东西；交回的候选拼起来', async () => {
    const seen = [];
    await withHooks([
      { name: 'runtime', afterTurn: async (turn) => { seen.push(['runtime', turn]); return [{ id: 'cap_1' }]; } },
      { name: 'tasks', afterTurn: async (turn) => { seen.push(['tasks', turn]); } },
      { name: 'more', afterTurn: (turn) => { seen.push(['more', turn]); return [{ id: 'cap_2' }, { id: 'cap_3' }]; } },
    ]);
    const out = await _postProcessTurn(user, '我下周去东京', history, opts);
    // 记忆自己抽出的候选在前（旧函数原样），钩子交回的按登记顺序接在后面
    expect(out.slice(-3)).toEqual([{ id: 'cap_1' }, { id: 'cap_2' }, { id: 'cap_3' }]);
    for (const c of out.slice(0, -3)) expect(c).toMatchObject({ id: expect.any(String), kind: expect.any(String), status: expect.any(String) });
    expect(seen.map(([n]) => n)).toEqual(['runtime', 'tasks', 'more']);
    const turn = seen[0][1];
    expect(turn).toEqual({
      userId: 'u1', user, turnId: 'msg_1', conversationId: 'conv_1', sourceKey: 'pat:abc',
      message: { text: '我下周去东京' }, history, opts,
    });
    expect(seen.every(([, x]) => x === turn)).toBe(true);
  });

  it('一个钩子抛错只记日志，后面的照叫', async () => {
    const after = vi.fn(async () => [{ id: 'cap_ok' }]);
    await withHooks([{ name: 'boom', afterTurn: async () => { throw new Error('model down'); } }, { name: 'ok', afterTurn: after }]);
    const out = await _postProcessTurn(user, '你好', history, opts);
    expect(out).toEqual([{ id: 'cap_ok' }]);
    expect(after).toHaveBeenCalledTimes(1);
    const warns = t.kernel._records.log.filter((l) => l.level === 'warn');
    expect(warns).toHaveLength(1);
    expect(warns[0].a.join(' ')).toContain('ingestHooks.afterTurn boom failed');
    expect(warns[0].a.join(' ')).toContain('model down');
  });

  it('账号暂停记忆、无痕对话：一个钩子都不叫，返回 []', async () => {
    const after = vi.fn(async () => [{ id: 'cap_x' }]);
    await withHooks([{ name: 'h', afterTurn: after }], { privacy_settings: { pause_memory: true } });
    await expect(_postProcessTurn(user, '你好', history, opts)).resolves.toEqual([]);
    unbindHost(); t.cleanup();
    await withHooks([{ name: 'h', afterTurn: after }]);
    await expect(_postProcessTurn(user, '你好', history, { ...opts, memoryMode: 'temporary' })).resolves.toEqual([]);
    expect(after).not.toHaveBeenCalled();
    await expect(_postProcessTurn(user, '你好', history, opts)).resolves.toEqual([{ id: 'cap_x' }]);
  });

  it('没给 identity 端口：抛 MemoryPortMissing、钩子不叫（暂停开关问不到不许当「没暂停」）；没钩子时也一样（记忆自己要学）', async () => {
    const after = vi.fn(async () => [{ id: 'cap_x' }]);
    const ports = createFakePorts({ plugins: { ingestHooks: [{ name: 'h', afterTurn: after }] } });
    delete ports.identity;
    t = await createRealTestHost({ ports });
    bindHost(t.host);
    await expect(_postProcessTurn(user, '你好', history, opts)).rejects.toBeInstanceOf(MemoryPortMissing);
    expect(after).not.toHaveBeenCalled();
    const bare = createFakePorts();
    delete bare.identity;
    unbindHost(); t.cleanup();
    t = await createRealTestHost({ ports: bare });
    bindHost(t.host);
    await expect(_postProcessTurn(user, '你好', history, opts)).rejects.toBeInstanceOf(MemoryPortMissing);
  });

  it('暂停开关每轮现问 identity.settings(userId)：中途打开，下一轮就不叫钩子', async () => {
    const after = vi.fn(async () => [{ id: 'cap_y' }]);
    await withHooks([{ name: 'h', afterTurn: after }]);
    await expect(_postProcessTurn(user, '第一轮', history, opts)).resolves.toEqual([{ id: 'cap_y' }]);
    t.ports.identity.patchSettings('u1', { privacy_settings: { pause_memory: true } });
    await expect(_postProcessTurn(user, '第二轮', history, opts)).resolves.toEqual([]);
    expect(after).toHaveBeenCalledTimes(1);
    expect(after.mock.calls[0][0].message.text).toBe('第一轮');
  });

  it('没给 user：与旧函数一样抛 TypeError（不拿 null 用户去叫钩子）', async () => {
    const after = vi.fn();
    await withHooks([{ name: 'h', afterTurn: after }]);
    await expect(_postProcessTurn(null, '你好', history, opts)).rejects.toBeInstanceOf(TypeError);
    expect(after).not.toHaveBeenCalled();
  });

  it('缺省参数：opts 不给、sourceKey 空串时 turn 里是 null', async () => {
    let got = null;
    await withHooks([{ afterTurn: (turn) => { got = turn; } }]);
    await _postProcessTurn(user, '你好', undefined);
    expect(got).toMatchObject({ userId: 'u1', turnId: null, conversationId: null, sourceKey: null, history: [], opts: {} });
    await _postProcessTurn(user, '你好', [], { sourceKey: '' });
    expect(got.sourceKey).toBeNull();
  });
});
