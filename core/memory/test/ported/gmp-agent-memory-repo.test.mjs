// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (c) 2026 GEDO PTE. LTD.
/**
 * `.gmp` 里的 Agent Memory Repo 那份：给编程 agent 开场读的窄版。
 *
 * 锁四件事：
 *  ① 格式：MEMORY.md 入口 + Index 用 [[路径]] 指向确实存在的文件；一条一行，行尾 [source: gedo://episode/…; added: …]；
 *  ② 范围：只出工作相关的；敏感类不出；「AI 不可见」的不出——与外部 AI 走 MCP 拿到的是同一道收窄；
 *  ③ 脱敏：个人信息照 MCP 的规矩打码；
 *  ④ 快照提示：文件头写明导出日期，提示只放私有仓库。
 *
 * Run: npx vitest run test/ported/gmp-agent-memory-repo.test.mjs
 *
 *（建账号、删账号落在假端口种子上）。没有不搬的块。
 */
import { describe, it, expect, afterAll } from 'vitest';
import JSZip from 'jszip';
import { Store } from '../helpers/ported-host.mjs';
import { captureMemory } from '../../src/memory/capture.mjs';
import { setEpisodeFlag, wipeUserMemory, updateProfile } from '../../src/memory/memory-file.service.mjs';
import { buildPack, renderAgentMemoryRepo } from '../../src/gmp/exporter.mjs';
import { renderFiles } from '../../src/gmp/adapters/agent_memory_repo.mjs';

const store = Store();
const users = [];
afterAll(async () => { for (const id of users) { await store.wipeUser(id); wipeUserMemory(id); } });

function seed() {
  const u = store.createUser({ email: `gmp-amr-${Math.random().toString(36).slice(2, 10)}@example.com` });
  users.push(u.id);
  const put = (text, dims, type = 'important_info') => captureMemory({
    store, userId: u.id, type, contentRaw: text, source: 'text', writeOrigin: 'manual', dimensions: dims, embed: false,
  }).episode;
  updateProfile(u.id, { core_identity: { name: 'Mina', profession: 'product manager' } });
  const work = put('我在 B 公司负责支付产品', ['career']);
  const decision = put('决定下季度先做商户端的对账', ['career'], 'decision');
  const life = put('周末陪女儿去公园', ['family']);
  const sensitive = put('体检报告显示血压偏高，影响工作状态', ['career']);
  const hidden = put('我在考虑跳槽去 C 公司', ['career']);
  setEpisodeFlag(u.id, hidden.id, { ai_excluded: true });
  const pii = put('客户对接请打我手机 13812345678', ['career']);
  return { userId: u.id, work, decision, life, sensitive, hidden, pii };
}

describe('① 格式', () => {
  it('MEMORY.md 的 Index 指向的文件都在；一条一行带 source / added', () => {
    const s = seed();
    const files = renderAgentMemoryRepo(s.userId);
    expect(Object.keys(files)).toContain('MEMORY.md');
    const links = [...files['MEMORY.md'].matchAll(/\[\[([^\]]+)\]\]/g)].map((m) => m[1]);
    expect(links.length).toBeGreaterThan(0);
    for (const l of links) expect(Object.keys(files)).toContain(`${l}.md`);

    const facts = files['memories/facts.md'];
    const line = facts.split('\n').find((l) => l.includes('支付产品'));
    expect(line).toMatch(new RegExp(`^- 我在 B 公司负责支付产品 \\[source: gedo://episode/${s.work.id}; added: \\d{4}-\\d{2}-\\d{2}\\]$`));
    expect(files['memories/decisions.md']).toContain('商户端的对账');
  });

  it('多行正文压成一行', () => {
    const files = renderFiles({ episodes: [{ id: 'e1', type: 'important_info', content_raw: '第一行\n第二行', created_at: '2026-10-01T00:00:00Z' }] });
    expect(files['memories/facts.md']).toContain('- 第一行 第二行 [source: gedo://episode/e1; added: 2026-10-01]');
  });
});

describe('② 范围：只给工作，敏感类与「AI 不可见」不出', () => {
  it('生活、敏感、AI 不可见的都不在任何文件里', () => {
    const s = seed();
    const all = Object.values(renderAgentMemoryRepo(s.userId)).join('\n');
    expect(all).toContain('支付产品');
    expect(all).not.toContain('公园');
    expect(all).not.toContain('血压');
    expect(all).not.toContain('跳槽');
  });
});

describe('③ 脱敏', () => {
  it('手机号不原样出去', () => {
    const s = seed();
    const all = Object.values(renderAgentMemoryRepo(s.userId)).join('\n');
    expect(all).not.toContain('13812345678');
  });
});

describe('④ 进 .gmp 包，带快照提示', () => {
  it('adapters/agent-memory-repo/ 在包里，MEMORY.md 写明日期与私有仓库', async () => {
    const s = seed();
    const { buffer } = await buildPack(s.userId, { conversations: false });
    const zip = await JSZip.loadAsync(buffer);
    const memoryMd = await zip.file('adapters/agent-memory-repo/MEMORY.md')?.async('string');
    expect(memoryMd).toBeTruthy();
    expect(memoryMd).toMatch(/^# Memory: Mina/);
    expect(memoryMd).toMatch(/Exported from Gedo on \d{4}-\d{2}-\d{2}/);
    expect(memoryMd).toContain('private repo');
    const startHere = await zip.file('START-HERE.md').async('string');
    expect(startHere).toContain('adapters/agent-memory-repo/');
  });
});
