// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (c) 2026 GEDO PTE. LTD.
/**
 * storage 组适配器（migration/adapters.json）：文件垫片、原子写、数据根、取钥、占位判别、上传件明文、会话预热、连接池。
 * 宿主用 createRealTestHost()（假内核 + 假宿主 + 假端口 + 临时数据根）；要换 vault 挂点的用例直接改 host.kernel.vault。
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRealTestHost } from '../helpers/real-host.mjs';
import { bindHost, unbindHost } from '../../src/_host/binding.mjs';
import vaultFs, { writeFileAtomic, writeJsonAtomic } from '../../src/lib/vault-fs.mjs';
import { writeJsonAtomic as plainWriteJsonAtomic } from '../../src/lib/fs-atomic.mjs';
import { dataPath } from '../../src/lib/data-dir.mjs';
import { ensureJobUnlocked, unlockedUsers } from '../../src/lib/vault-jobs.mjs';
import { isVaultLockedError } from '../../src/lib/vault.mjs';
import { isSealedPlaceholder } from '../../src/lib/vault-codec.mjs';
import { readUploadPlain } from '../../src/lib/vault-uploads.mjs';
import { ensureVaultSession } from '../../src/http/vault-session.mjs';
import { getPool } from '../../src/db/connection.mjs';
import { createOffVaultPort } from '../../../kernel/contract/vault-port.mjs';

const ENV_KEYS = ['GEDO_DATA_DIR', 'DATA_DIR'];
let savedEnv;
let t; // createRealTestHost 的返回

beforeEach(async () => {
  savedEnv = Object.fromEntries(ENV_KEYS.map((k) => [k, process.env[k]]));
  for (const k of ENV_KEYS) delete process.env[k];
  t = await createRealTestHost();
  bindHost(t.host);
});

afterEach(() => {
  unbindHost();
  t.cleanup();
  for (const k of ENV_KEYS) { if (savedEnv[k] === undefined) delete process.env[k]; else process.env[k] = savedEnv[k]; }
  vi.restoreAllMocks();
});

const tmpFilesIn = (dir) => fs.readdirSync(dir).filter((n) => n.endsWith('.tmp'));

describe('lib/data-dir.mjs dataPath', () => {
  it('绑了宿主：拼在 host.config.dataDir 下面', () => {
    expect(dataPath('memories', 'u1', 'raw')).toBe(path.join(t.dataDir, 'memories', 'u1', 'raw'));
    expect(dataPath()).toBe(path.resolve(t.dataDir));
  });

  it('每次调用现算：换一个宿主就换一个根', async () => {
    const other = await createRealTestHost();
    try {
      bindHost(other.host);
      expect(dataPath('store.json')).toBe(path.join(other.dataDir, 'store.json'));
    } finally { other.cleanup(); }
  });

  it('没绑宿主：GEDO_DATA_DIR（相对路径按 cwd 解析，与旧树同）', () => {
    unbindHost();
    process.env.GEDO_DATA_DIR = 'some/rel/data';
    expect(dataPath('memories')).toBe(path.join(path.resolve('some/rel/data'), 'memories'));
  });

  it('什么都没有、cwd 也不是旧树包目录：给一个写不进去的根，绝不在 cwd 下另建 data/', () => {
    unbindHost();
    const p = dataPath('memories', 'u1', 'x.json');
    expect(p.startsWith(process.cwd())).toBe(false);
    expect(p).toMatch(/GEDO_DATA_DIR-unset/);
    expect(fs.existsSync(path.dirname(p))).toBe(false);
    expect(() => fs.mkdirSync(path.dirname(p), { recursive: true })).toThrow();
    expect(() => vaultFs.writeFileSync(p, 'x')).toThrow();
  });
});

describe('lib/vault-fs.mjs（没有密封挂点＝node:fs）', () => {
  it('同步读写追加、目录、状态、改名、删除都落在临时数据根里', () => {
    const dir = dataPath('memories', 'u1');
    vaultFs.mkdirSync(dir, { recursive: true });
    const f = path.join(dir, 'episodes.jsonl');
    vaultFs.writeFileSync(f, '{"id":"e1"}\n', 'utf8');
    vaultFs.appendFileSync(f, '{"id":"e2"}\n');
    expect(vaultFs.readFileSync(f, 'utf8')).toBe('{"id":"e1"}\n{"id":"e2"}\n');
    expect(Buffer.isBuffer(vaultFs.readFileSync(f))).toBe(true);
    expect(vaultFs.existsSync(f)).toBe(true);
    expect(vaultFs.statSync(f).size).toBe(24);
    expect(vaultFs.readdirSync(dir)).toEqual(['episodes.jsonl']);
    expect(vaultFs.readdirSync(path.dirname(dir), { withFileTypes: true }).map((d) => d.name)).toEqual(['u1']);

    // vector-file 的尾读：openSync / fstatSync / readSync / closeSync
    const fd = vaultFs.openSync(f, 'r');
    try {
      const st = vaultFs.fstatSync(fd);
      const buf = Buffer.alloc(12);
      vaultFs.readSync(fd, buf, 0, buf.length, st.size - 12);
      expect(buf.toString('utf8')).toBe('{"id":"e2"}\n');
    } finally { vaultFs.closeSync(fd); }

    const g = path.join(dir, 'moved.jsonl');
    vaultFs.renameSync(f, g);
    expect(vaultFs.existsSync(f)).toBe(false);
    vaultFs.unlinkSync(g);
    expect(vaultFs.existsSync(g)).toBe(false);
    vaultFs.rmSync(dir, { recursive: true, force: true });
    expect(fs.existsSync(dir)).toBe(false);
    expect(fs.existsSync(path.join(t.dataDir, 'memories'))).toBe(true);
  });

  it('writeFileAtomic / writeJsonAtomic：整份替换、2 空格缩进、不留临时文件', () => {
    const dir = dataPath('memories', 'u1');
    fs.mkdirSync(dir, { recursive: true });
    const f = path.join(dir, 'profile.json');
    writeJsonAtomic(f, { a: 1 });
    expect(fs.readFileSync(f, 'utf8')).toBe('{\n  "a": 1\n}');
    writeJsonAtomic(f, { b: [1, 2] });
    expect(JSON.parse(fs.readFileSync(f, 'utf8'))).toEqual({ b: [1, 2] });
    writeFileAtomic(path.join(dir, 'raw.bin'), Buffer.from([1, 2, 3]));
    expect([...fs.readFileSync(path.join(dir, 'raw.bin'))]).toEqual([1, 2, 3]);
    expect(tmpFilesIn(dir)).toEqual([]);
  });

  it('目标目录不在：原子写抛，也不留临时文件', () => {
    expect(() => writeJsonAtomic(dataPath('nope', 'x.json'), {})).toThrow();
    expect(fs.existsSync(dataPath('nope'))).toBe(false);
  });

  it('没绑宿主照样能用（node:fs）', () => {
    unbindHost();
    const f = path.join(t.dataDir, 'plain.txt');
    vaultFs.writeFileSync(f, 'hi');
    expect(vaultFs.readFileSync(f, 'utf8')).toBe('hi');
  });

  it('对 node:fs 的 vi.spyOn 对垫片也生效（每次现取，不拷贝）', () => {
    const spy = vi.spyOn(fs, 'rmSync').mockImplementation(() => {});
    vaultFs.rmSync(dataPath('memories'), { recursive: true, force: true });
    expect(spy).toHaveBeenCalledOnce();
  });

  it('内核 off 缺省实现（同步钩子、fileTrackOf 恒 null）：走 node:fs，不碰钩子', async () => {
    const off = await createOffVaultPort();
    const readFile = vi.spyOn(off.seal, 'readFile');
    const writeJson = vi.spyOn(off.seal, 'writeJsonAtomic');
    t.host.kernel.vault = off;
    const f = dataPath('memories-off.txt');
    vaultFs.writeFileSync(f, 'plain');
    writeJsonAtomic(dataPath('j.json'), { x: 1 });
    expect(vaultFs.readFileSync(f, 'utf8')).toBe('plain');
    expect(JSON.parse(fs.readFileSync(dataPath('j.json'), 'utf8'))).toEqual({ x: 1 });
    expect(readFile).not.toHaveBeenCalled();
    expect(writeJson).not.toHaveBeenCalled();
  });

  it('其余 node:fs 成员原样透传（与旧树 Proxy 同）：引擎多用一个 fs 成员也不会是 undefined', async () => {
    expect(vaultFs.promises).toBe(fs.promises);
    expect(vaultFs.constants).toBe(fs.constants);
    expect('copyFileSync' in vaultFs).toBe(true);
    expect('readFileSync' in vaultFs).toBe(true);
    const a = dataPath('a.txt');
    fs.writeFileSync(a, 'abc');
    vaultFs.copyFileSync(a, dataPath('b.txt'));
    expect(fs.readFileSync(dataPath('b.txt'), 'utf8')).toBe('abc');
    expect(await vaultFs.promises.readFile(a, 'utf8')).toBe('abc');
    // 引擎实际用到的 14 个同步成员全在、都是函数
    for (const m of ['existsSync', 'statSync', 'readdirSync', 'mkdirSync', 'readFileSync', 'writeFileSync', 'appendFileSync',
      'unlinkSync', 'renameSync', 'rmSync', 'openSync', 'fstatSync', 'readSync', 'closeSync']) {
      expect(typeof vaultFs[m], m).toBe('function');
    }
  });

  it('改写的三个口可以直接 vi.spyOn(vaultFs, …)，不动 node:fs', () => {
    const spy = vi.spyOn(vaultFs, 'readFileSync').mockReturnValue('stub');
    expect(vaultFs.readFileSync(dataPath('nope'), 'utf8')).toBe('stub');
    expect(spy).toHaveBeenCalledOnce();
    expect(vi.isMockFunction(fs.readFileSync)).toBe(false);
  });
});

describe('lib/vault-fs.mjs（有密封挂点）', () => {
  it('有文件钩子、没有 fileTrackOf：认不出轨就不交（node:fs）', () => {
    const calls = [];
    t.host.kernel.vault = { seal: { readFile: () => { calls.push('readFile'); return 'x'; }, writeFile: () => calls.push('writeFile') } };
    const f = dataPath('u1-plain.txt');
    vaultFs.writeFileSync(f, 'ok');
    expect(vaultFs.readFileSync(f, 'utf8')).toBe('ok');
    expect(calls).toEqual([]);
  });

  it('挂点有 seal.fs（VAULT_HOOKS.sealFs）：12 个口原样交给它，不再看 fileTrackOf / readFile 那组', async () => {
    const off = await createOffVaultPort();
    const names = ['readFileSync', 'writeFileSync', 'appendFileSync', 'existsSync', 'readdirSync', 'mkdirSync', 'unlinkSync', 'renameSync', 'statSync', 'writeFileAtomic', 'writeJsonAtomic'];
    const spies = Object.fromEntries(names.map((n) => [n, vi.spyOn(off.seal.fs, n)]));
    const oldHook = vi.spyOn(off.seal, 'readFile');
    t.host.kernel.vault = off;
    const dir = dataPath('memories', 'u9');
    vaultFs.mkdirSync(dir, { recursive: true });
    const f = path.join(dir, 'episodes.jsonl');
    vaultFs.writeFileSync(f, 'a');
    vaultFs.appendFileSync(f, 'b');
    expect(vaultFs.readFileSync(f, 'utf8')).toBe('ab');
    expect(vaultFs.existsSync(f)).toBe(true);
    expect(vaultFs.statSync(f).size).toBe(2);
    expect(vaultFs.readdirSync(dir)).toEqual(['episodes.jsonl']);
    writeFileAtomic(f, 'c');
    writeJsonAtomic(path.join(dir, 'p.json'), { k: 1 });
    vaultFs.renameSync(f, path.join(dir, 'g.jsonl'));
    vaultFs.unlinkSync(path.join(dir, 'g.jsonl'));
    for (const n of names) expect(spies[n], n).toHaveBeenCalled();
    expect(oldHook).not.toHaveBeenCalled();
  });

  it('seal.fs 给回 Promise：当场抛 vault_port_async', () => {
    t.host.kernel.vault = { seal: { fs: { readFileSync: async () => 'later' } } };
    let err;
    try { vaultFs.readFileSync(dataPath('x.txt'), 'utf8'); } catch (e) { err = e; }
    expect(err?.code).toBe('vault_port_async');
  });

  it('内核 off 缺省实现在登记过的轨上也能直接用（同步、node:fs 同签名；没有 seal.fs 时走 readFile 那组）', async () => {
    const off = await createOffVaultPort();
    delete off.seal.fs;
    off.seal.fileTrackOf = () => ({ unit: 'file' });
    const spies = ['readFile', 'writeFile', 'appendFile', 'writeFileAtomic', 'writeJsonAtomic'].map((n) => vi.spyOn(off.seal, n));
    t.host.kernel.vault = off;
    const f = dataPath('memories', 'u1', 'profile.json');
    fs.mkdirSync(path.dirname(f), { recursive: true });
    vaultFs.writeFileSync(f, 'a');
    vaultFs.appendFileSync(f, 'b');
    expect(vaultFs.readFileSync(f, 'utf8')).toBe('ab');
    writeFileAtomic(f, 'c');
    expect(fs.readFileSync(f, 'utf8')).toBe('c');
    writeJsonAtomic(f, { k: 1 });
    expect(JSON.parse(vaultFs.readFileSync(f, 'utf8'))).toEqual({ k: 1 });
    for (const s of spies) expect(s).toHaveBeenCalled();
  });

  it('seal 的同步钩子（sovereignty 形状）：只有 fileTrackOf 认得的路径交给它，其余 node:fs', () => {
    const tracked = dataPath('memories', 'u1', 'episodes', '2026-11.jsonl');
    const calls = [];
    t.host.kernel.vault = {
      seal: {
        fileTrackOf: (f) => (f === tracked ? { unit: 'line', userId: 'u1' } : null),
        readFile: (f, o) => { calls.push('readFile'); return fs.readFileSync(f, o); },
        writeFile: (f, d, o) => { calls.push('writeFile'); return fs.writeFileSync(f, d, o); },
        appendFile: (f, d, o) => { calls.push('appendFile'); return fs.appendFileSync(f, d, o); },
        writeFileAtomic: (f, d) => { calls.push('writeFileAtomic'); fs.writeFileSync(f, d); },
        writeJsonAtomic: (f, v) => { calls.push('writeJsonAtomic'); fs.writeFileSync(f, JSON.stringify(v)); },
      },
    };
    fs.mkdirSync(path.dirname(tracked), { recursive: true });
    vaultFs.writeFileSync(tracked, 'a\n');
    vaultFs.appendFileSync(tracked, 'b\n');
    expect(vaultFs.readFileSync(tracked, 'utf8')).toBe('a\nb\n');
    writeFileAtomic(tracked, 'c\n');
    writeJsonAtomic(tracked, { z: 1 });
    const untracked = dataPath('memories', 'u1', 'other.json');
    vaultFs.writeFileSync(untracked, '{}');
    writeJsonAtomic(untracked, { y: 2 });
    expect(vaultFs.readFileSync(untracked, 'utf8')).toBe('{\n  "y": 2\n}');
    expect(calls).toEqual(['writeFile', 'appendFile', 'readFile', 'writeFileAtomic', 'writeJsonAtomic']);
  });

  it('挂点给回 Promise：当场抛 vault_port_async，不把 Promise 当内容', () => {
    const tracked = dataPath('memories', 'u1', 'profile.json');
    t.host.kernel.vault = { seal: { fileTrackOf: () => ({ unit: 'file' }), readFile: async () => 'later' } };
    let err;
    try { vaultFs.readFileSync(tracked, 'utf8'); } catch (e) { err = e; }
    expect(err?.code).toBe('vault_port_async');
  });

  it('第 0 轮形状的 vault（seal 是个函数，testkit 现在挂在 vault.legacy 上）：当作没有密封挂点', () => {
    t.host.kernel.vault = { seal: async () => ({ sealed: true }), open: async () => Buffer.alloc(0) };
    expect(typeof t.host.kernel.vault.seal).toBe('function');
    const f = dataPath('fake.txt');
    vaultFs.writeFileSync(f, 'ok');
    expect(vaultFs.readFileSync(f, 'utf8')).toBe('ok');
  });
});

describe('lib/fs-atomic.mjs writeJsonAtomic', () => {
  it('原子写 JSON，不经密封垫片', () => {
    const calls = [];
    t.host.kernel.vault = { seal: { fileTrackOf: () => ({ unit: 'file' }), writeFile: () => calls.push('writeFile'), writeFileAtomic: () => calls.push('writeFileAtomic'), writeJsonAtomic: () => calls.push('writeJsonAtomic') } };
    const dir = dataPath('memories', 'u1', 'raw');
    fs.mkdirSync(dir, { recursive: true });
    const f = path.join(dir, 'hidden.json');
    expect(plainWriteJsonAtomic(f, { ids: ['a'] })).toBeUndefined();
    expect(fs.readFileSync(f, 'utf8')).toBe('{\n  "ids": [\n    "a"\n  ]\n}');
    expect(tmpFilesIn(dir)).toEqual([]);
    expect(calls).toEqual([]);
  });
});

describe('lib/vault-jobs.mjs', () => {
  const users = [{ id: 'u1' }, { id: 'u2' }];

  it('没有 unlock 钩子（假内核）＝ off：谁都放行，原样返回同一个数组', async () => {
    expect(await ensureJobUnlocked('u1', 'dream', { jobId: 'j' })).toEqual({ ok: true, acquired: false });
    expect(await unlockedUsers(users, 'dream', { jobId: 'j' })).toBe(users);
  });

  it('没绑宿主同样是 off', async () => {
    unbindHost();
    expect(await ensureJobUnlocked('u1', 'ingest')).toEqual({ ok: true, acquired: false });
    expect(await unlockedUsers(users, 'dream')).toBe(users);
  });

  it('内核 off 缺省实现：{ ok: true, acquired: false }，名单原样', async () => {
    t.host.kernel.vault = await createOffVaultPort();
    expect(await ensureJobUnlocked('u1', 'session_ingest', { jobId: 'session-ingest' })).toEqual({ ok: true, acquired: false });
    expect(await unlockedUsers(users, 'dream', { jobId: 'x' })).toEqual(users);
  });

  it('挂点回裸布尔 / 认不出的回答：收成旧树形状（认不出按没拿到钥匙）', async () => {
    const answers = { a: true, b: false, c: 'yes', d: null };
    t.host.kernel.vault = { unlock: { ensureJobUnlocked: async (uid) => answers[uid] } };
    expect(await ensureJobUnlocked('a', 'ingest')).toEqual({ ok: true, acquired: false });
    expect(await ensureJobUnlocked('b', 'ingest')).toEqual({ ok: false, acquired: false, code: 'not_unlocked' });
    expect(await ensureJobUnlocked('c', 'ingest')).toEqual({ ok: false, acquired: false, code: 'error' });
    expect(await ensureJobUnlocked('d', 'ingest')).toEqual({ ok: false, acquired: false, code: 'error' });
    // 调用方（inbound-mail / session-ingest）只读 .ok
    expect((await ensureJobUnlocked('a', 'ingest')).ok).toBe(true);
  });

  it('unlockedUsers 钩子回的不是数组：这一轮谁都不读', async () => {
    t.host.kernel.vault = { unlock: { unlockedUsers: async () => true } };
    expect(await unlockedUsers(users, 'dream', { jobId: 'j' })).toEqual([]);
  });

  it('交给 unlock 钩子：参数原样、回答原样；抛了按没拿到钥匙', async () => {
    const seen = [];
    t.host.kernel.vault = {
      unlock: {
        ensureJobUnlocked: async (uid, purpose, opts) => { seen.push([uid, purpose, opts]); if (uid === 'boom') throw Object.assign(new Error('x'), { code: 'breaker_open' }); return { ok: uid === 'u1', acquired: uid === 'u1', ...(uid === 'u1' ? {} : { code: 'not_unlocked' }) }; },
        unlockedUsers: async (list) => list.filter((u) => u.id === 'u1'),
      },
    };
    expect(await ensureJobUnlocked('u1', 'ingest', { jobId: 'inbound-mail' })).toEqual({ ok: true, acquired: true });
    expect(await ensureJobUnlocked('u2', 'ingest')).toEqual({ ok: false, acquired: false, code: 'not_unlocked' });
    expect(await ensureJobUnlocked('boom', 'ingest')).toEqual({ ok: false, acquired: false, code: 'breaker_open' });
    expect(await ensureJobUnlocked('', 'ingest')).toEqual({ ok: true, acquired: false });
    expect(seen[0]).toEqual(['u1', 'ingest', { jobId: 'inbound-mail' }]);
    expect(await unlockedUsers(users, 'dream', { jobId: 'memory-nightly' })).toEqual([{ id: 'u1' }]);
  });

  it('unlockedUsers 钩子抛了：这一轮谁都不读', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    t.host.kernel.vault = { unlock: { unlockedUsers: async () => { throw new Error('unreachable'); } } };
    expect(await unlockedUsers(users, 'dream', { jobId: 'j' })).toEqual([]);
  });
});

describe('lib/vault.mjs isVaultLockedError · lib/vault-codec.mjs isSealedPlaceholder', () => {
  it('纯判别（没绑宿主也行）', () => {
    unbindHost();
    expect(isVaultLockedError({ code: 'vault_locked' })).toBe(true);
    expect(isVaultLockedError(new Error('x'))).toBe(false);
    expect(isVaultLockedError(null)).toBe(false);
    expect(isSealedPlaceholder('⟨sealed⟩')).toBe(true);
    expect(isSealedPlaceholder({ __sealed_leaf: true, keep: 1 })).toBe(true);
    expect(isSealedPlaceholder('hello')).toBe(false);
    expect(isSealedPlaceholder(['⟨sealed⟩'])).toBe(false);
    expect(isSealedPlaceholder(undefined)).toBe(false);
  });

  it('挂点认得的也算（取或）；off 缺省实现恒 false 也不会把旧判别盖掉', async () => {
    t.host.kernel.vault = { unlock: { isVaultLockedError: (e) => e?.name === 'KeyBrokerLocked' }, seal: { isSealedPlaceholder: (v) => v === '[locked]' } };
    expect(isVaultLockedError({ name: 'KeyBrokerLocked' })).toBe(true);
    expect(isSealedPlaceholder('[locked]')).toBe(true);
    t.host.kernel.vault = await createOffVaultPort();
    expect(isVaultLockedError({ code: 'vault_locked' })).toBe(true);
    expect(isSealedPlaceholder('⟨sealed⟩')).toBe(true);
    expect(isSealedPlaceholder('[locked]')).toBe(false);
  });
});

describe('lib/vault-uploads.mjs readUploadPlain', () => {
  const gvu1 = () => Buffer.concat([Buffer.from('GVU1', 'latin1'), Buffer.from([0, 0, 0, 2]), Buffer.from('{}')]);

  it('明文件原样返回（有没有挂点都一样）', () => {
    const f = path.join(t.dataDir, 'chat_abc.png');
    fs.writeFileSync(f, Buffer.from([9, 8, 7]));
    expect([...readUploadPlain(f, 'chat_abc.png')]).toEqual([9, 8, 7]);
    unbindHost();
    expect([...readUploadPlain(f, 'chat_abc.png')]).toEqual([9, 8, 7]);
  });

  it('GVU1 密文：没有 openUpload 钩子 → 抛 vault_locked（不把密文当明文）', () => {
    const f = path.join(t.dataDir, 'chat_sealed.bin');
    fs.writeFileSync(f, gvu1());
    let err;
    try { readUploadPlain(f, 'chat_sealed.bin'); } catch (e) { err = e; }
    expect(isVaultLockedError(err)).toBe(true);
    expect(err.status).toBe(423);
  });

  it('GVU1 密文：交给同步 openUpload 钩子；异步钩子当场抛', () => {
    const f = path.join(t.dataDir, 'chat_sealed.bin');
    fs.writeFileSync(f, gvu1());
    t.host.kernel.vault = { seal: { openUpload: (name, buf) => Buffer.from(`${name}:${buf.length}`) } };
    expect(readUploadPlain(f, 'chat_sealed.bin').toString()).toBe('chat_sealed.bin:10');
    t.host.kernel.vault = { seal: { openUpload: async (_n, b) => b } };
    expect(() => readUploadPlain(f, 'chat_sealed.bin')).toThrow(/Promise/);
  });

  it('GVU1 密文：内核 off 缺省的 openUpload 原样返回 → 按没解开抛 vault_locked（不把密文当明文）', async () => {
    const f = path.join(t.dataDir, 'chat_sealed.bin');
    fs.writeFileSync(f, gvu1());
    t.host.kernel.vault = await createOffVaultPort();
    let err;
    try { readUploadPlain(f, 'chat_sealed.bin'); } catch (e) { err = e; }
    expect(err?.code).toBe('vault_locked');
    expect(err?.status).toBe(423);
    // 明文件在 off 缺省下照常
    const g = path.join(t.dataDir, 'chat_plain.txt');
    fs.writeFileSync(g, 'hello');
    expect(readUploadPlain(g, 'chat_plain.txt').toString()).toBe('hello');
  });

  it('文件不在：抛 ENOENT（与旧树同）', () => {
    expect(() => readUploadPlain(path.join(t.dataDir, 'missing'), 'missing')).toThrow(/ENOENT/);
  });
});

describe('http/vault-session.mjs ensureVaultSession', () => {
  it('没有钩子 / 没绑宿主 / 没有 userId：放行', async () => {
    expect(await ensureVaultSession({}, {}, 'u1', { purpose: 'mcp' })).toBe(true);
    unbindHost();
    expect(await ensureVaultSession({}, {}, 'u1')).toBe(true);
  });

  it('交给 unlock.ensureSession：用途缺省 session，false 原样回（已经回了 503）', async () => {
    const seen = [];
    t.host.kernel.vault = { unlock: { ensureSession: async (req, res, uid, opts) => { seen.push([uid, opts]); return uid !== 'locked'; } } };
    expect(await ensureVaultSession({}, {}, 'u1')).toBe(true);
    expect(await ensureVaultSession({}, {}, 'locked', { purpose: 'mcp_sessions' })).toBe(false);
    expect(await ensureVaultSession({}, {}, '', { purpose: 'mcp' })).toBe(true);
    expect(seen).toEqual([['u1', { purpose: 'session' }], ['locked', { purpose: 'mcp_sessions' }]]);
  });

  it('内核 off 缺省实现：放行', async () => {
    t.host.kernel.vault = await createOffVaultPort();
    expect(await ensureVaultSession({}, {}, 'u1', { purpose: 'mcp' })).toBe(true);
  });
});

describe('http/uploads.mjs UPLOADS_DIR', () => {
  it('与旧树一样是装载时算好的 dataPath(\'uploads\')：宿主先绑就落在它的数据根下', async () => {
    vi.resetModules();
    const B = await import('../../src/_host/binding.mjs');
    B.bindHost(t.host);
    try {
      const { UPLOADS_DIR } = await import('../../src/http/uploads.mjs');
      expect(UPLOADS_DIR).toBe(path.join(t.dataDir, 'uploads'));
    } finally { B.unbindHost(); }
  });

  it('没绑宿主：GEDO_DATA_DIR/uploads', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gedo-memory-env-'));
    const saved = process.env.GEDO_DATA_DIR;
    // 绑着的宿主在进程全局上（11-16 起，重装模块不再等于解绑）：这条要的是「没绑」，显式解开，跑完绑回去
    const B = await import('../../src/_host/binding.mjs');
    const prev = B.isBound() ? B.host() : null;
    B.unbindHost();
    try {
      process.env.GEDO_DATA_DIR = dir;
      vi.resetModules();
      const { UPLOADS_DIR } = await import('../../src/http/uploads.mjs');
      expect(UPLOADS_DIR).toBe(path.join(dir, 'uploads'));
    } finally {
      if (saved === undefined) delete process.env.GEDO_DATA_DIR; else process.env.GEDO_DATA_DIR = saved;
      if (prev) B.bindHost(prev);
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('db/connection.mjs getPool', () => {
  it('没给 pgPool 或没绑宿主：调用时抛 pg_unavailable（旧树从不回 null，PgVectorIndex 也不判空）', () => {
    let err;
    try { getPool(); } catch (e) { err = e; }
    expect(err?.code).toBe('pg_unavailable');
    expect(err?.message).toMatch(/pgPool/);
    unbindHost();
    expect(() => getPool()).toThrow(/no host bound/);
  });

  it('host.config.pgPool：原样交出', async () => {
    const pool = { query: async () => ({ rows: [] }) };
    const withPool = await createRealTestHost({ config: { pgPool: pool } });
    try {
      bindHost(withPool.host);
      expect(getPool()).toBe(pool);
    } finally { withPool.cleanup(); }
  });

  it('host.config.pgPool 是函数：调用时才取（与旧树一样首次用到才建池）', async () => {
    const pool = { query: async () => ({ rows: [{ extversion: '0.8.0' }] }) };
    const factory = vi.fn(() => pool);
    const withPool = await createRealTestHost({ config: { pgPool: factory } });
    try {
      bindHost(withPool.host);
      expect(factory).not.toHaveBeenCalled();
      expect(getPool()).toBe(pool);
      expect(factory).toHaveBeenCalledOnce();
    } finally { withPool.cleanup(); }
  });

  it('引擎的 PgVectorIndex 按旧树方式用它：有池就查，没池的报错点名 pgPool', async () => {
    const { PgVectorIndex } = await import('../../src/memory/store/PgVectorIndex.mjs');
    const idx = new PgVectorIndex({ getPool });
    await expect(idx.ensureReady()).rejects.toMatchObject({ code: 'pg_unavailable' });
    const pool = { query: async () => ({ rows: [{ extversion: '0.8.1' }] }) };
    const withPool = await createRealTestHost({ config: { pgPool: pool } });
    try {
      bindHost(withPool.host);
      expect(await new PgVectorIndex({ getPool }).ensureReady()).toBe('0.8.1');
    } finally { withPool.cleanup(); }
  });
});

describe('装载时不碰宿主（引擎文件在模块顶层就 import 它们）', () => {
  const LAZY = ['lib/vault-fs.mjs', 'lib/fs-atomic.mjs', 'lib/data-dir.mjs', 'lib/vault-jobs.mjs', 'lib/vault.mjs', 'lib/vault-codec.mjs',
    'lib/vault-uploads.mjs', 'http/vault-session.mjs', 'db/connection.mjs'];

  it('绑一个记录访问的宿主再重新装载：九个适配器一个属性都不读；http/uploads 只读 config（UPLOADS_DIR 是装载时算的字符串，与旧树同）', async () => {
    vi.resetModules();
    const B = await import('../../src/_host/binding.mjs');
    const touched = [];
    const spyHost = new Proxy({}, { get(_, k) { touched.push(String(k)); return k === 'config' ? { dataDir: t.dataDir } : undefined; } });
    B.bindHost(spyHost);
    try {
      for (const f of LAZY) await import(`../../src/${f}`);
      expect(touched).toEqual([]);
      const { UPLOADS_DIR } = await import('../../src/http/uploads.mjs');
      expect(new Set(touched)).toEqual(new Set(['config']));
      expect(UPLOADS_DIR).toBe(path.join(t.dataDir, 'uploads'));
    } finally { B.unbindHost(); }
  });
});
