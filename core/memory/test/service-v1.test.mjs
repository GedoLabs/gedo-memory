// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (c) 2026 GEDO PTE. LTD.
/**
 * `gedo-memory` v1 验收：经 HTTP 建号 → 写记忆 → 召回 → 导出 .gmp → 重启 → 数据还在。
 *
 * 子进程版每次都跑：`node scripts/serve.mjs` 起在一个临时数据根上，跑完前半段链条后 SIGTERM，同一个数据根再起一次，跑后半段。
 * 容器版要 Docker：`GEDO_MEMORY_DOCKER_E2E=1 npx vitest run test/service-v1.test.mjs`（或 `npm run test:docker`）——
 * 用 docker-compose.yml 构建并起容器，重启用 `docker compose restart`（数据在命名卷里），链条与子进程版是同一份（helpers/service-chain.mjs）。
 */
import { describe, it, expect, afterAll } from 'vitest';
import { spawn, execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { randomBytes } from 'node:crypto';
import { client, chainBeforeRestart, chainAfterRestart } from './helpers/service-chain.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const PKG = path.resolve(HERE, '..');
const ADMIN = `adm_${randomBytes(18).toString('hex')}`;

/** 子进程的环境：不带任何模型钥匙、嵌入指到连不上的地址——验的是零配置也起得来、什么都不往外连。 */
function childEnv(dataDir) {
  const env = { ...process.env };
  for (const k of Object.keys(env)) if (/_API_KEY$|^GEDO_LLM_|^CHEAP_|^LLM_PROVIDER$|^DATABASE_URL$|^STORE_BACKEND$|^MEMORY_STORE$/.test(k)) delete env[k];
  return {
    ...env, GEDO_DATA_DIR: dataDir, GEDO_MEMORY_ADMIN_TOKEN: ADMIN, VAULT_MODE: 'off',
    EMBEDDING_PROVIDER: 'ollama', OLLAMA_BASE_URL: 'http://127.0.0.1:9', EMBEDDING_BASE_URL: '',
  };
}

function startChild(dataDir) {
  return new Promise((resolve, reject) => {
    const proc = spawn(process.execPath, ['scripts/serve.mjs', '--port', '0', '--host', '127.0.0.1', '--jobs'], { cwd: PKG, env: childEnv(dataDir), stdio: ['ignore', 'pipe', 'pipe'] });
    let out = '';
    const timer = setTimeout(() => { proc.kill('SIGKILL'); reject(new Error(`serve.mjs did not start in 60s:\n${out}`)); }, 60_000);
    const onData = (chunk) => {
      out += chunk;
      const m = /listening on (http:\/\/[^\s（]+)/.exec(out);
      if (m) { clearTimeout(timer); resolve({ proc, url: m[1], output: () => out }); }
    };
    proc.stdout.on('data', onData);
    proc.stderr.on('data', (c) => { out += c; });
    proc.on('exit', (code) => { clearTimeout(timer); reject(new Error(`serve.mjs exited early (${code}):\n${out}`)); });
  });
}

/** SIGTERM，等它自己收尾退出；5 秒不退再 SIGKILL。 */
function stopChild(child) {
  if (!child?.proc || child.proc.exitCode !== null) return Promise.resolve(child?.proc?.exitCode ?? null);
  return new Promise((resolve) => {
    const t = setTimeout(() => child.proc.kill('SIGKILL'), 5000);
    child.proc.removeAllListeners('exit');
    child.proc.once('exit', (code, signal) => { clearTimeout(t); resolve(code ?? signal); });
    child.proc.kill('SIGTERM');
  });
}

describe('gedo-memory v1：子进程起、重启后数据还在', () => {
  const dataDir = mkdtempSync(path.join(tmpdir(), 'gedo-memory-v1-'));
  let child = null;
  afterAll(async () => { await stopChild(child); rmSync(dataDir, { recursive: true, force: true }); });

  it('建号 → 写记忆 → 召回 → 导出 .gmp → 重启 → 全在 → 删号', async () => {
    child = await startChild(dataDir);
    const state = await chainBeforeRestart(client(child.url, ADMIN));
    expect(await stopChild(child)).toBe(0);   // SIGTERM 收尾后正常退出

    child = await startChild(dataDir);
    expect(child.output()).toContain('1 个账号');
    await chainAfterRestart(client(child.url, ADMIN), state);
  }, 180_000);

  it('管理口令没配：管理口关着（403 admin_disabled），记忆路由照常；--tasks 登记宿主的模型任务', async () => {
    await stopChild(child);
    const dir = mkdtempSync(path.join(tmpdir(), 'gedo-memory-v1-noadmin-'));
    try {
      const env = childEnv(dir); delete env.GEDO_MEMORY_ADMIN_TOKEN;
      child = await new Promise((resolve, reject) => {
        const proc = spawn(process.execPath, ['scripts/serve.mjs', '--port', '0', '--tasks', 'test/helpers/host-tasks.fixture.mjs'], { cwd: PKG, env, stdio: ['ignore', 'pipe', 'pipe'] });
        let out = '';
        // 起动那两行（listening、host llm tasks）都到了再往下走
        proc.stdout.on('data', (c) => { out += c; const m = /listening on (http:\/\/[^\s（]+)/.exec(out); if (m && /host llm tasks/.test(out)) resolve({ proc, url: m[1], output: () => out }); });
        proc.stderr.on('data', (c) => { out += c; });
        proc.on('exit', (code) => reject(new Error(`exited ${code}: ${out}`)));
      });
      expect(child.output()).toContain('管理口关');
      expect(child.output()).toContain('host llm tasks: demo.summarize');
      const { call } = client(child.url, null);
      expect((await call('GET', '/healthz')).json).toMatchObject({ ok: true, admin: false });
      expect((await call('GET', '/admin/users', { token: 'anything-anything-anything' }))).toMatchObject({ status: 403, json: { error: 'admin_disabled' } });
      expect((await call('GET', '/v1/me/episodes')).status).toBe(401);
    } finally {
      await stopChild(child); child = null;
      rmSync(dir, { recursive: true, force: true });
    }
  }, 120_000);
});

// ── 容器版：同一条链，打在 docker compose 起的容器上 ─────────────────────────────
const DOCKER = process.env.GEDO_MEMORY_DOCKER_E2E === '1';
describe.runIf(DOCKER)('gedo-memory v1：容器起、docker compose restart 后数据还在', () => {
  const project = `gedo-memory-e2e-${process.pid}`;
  const port = String(18000 + (process.pid % 1000));
  const run = (...a) => execFileSync('docker', ['compose', '-f', path.join(PKG, 'docker-compose.yml'), '-p', project, ...a], {
    cwd: PKG, env: { ...process.env, GEDO_MEMORY_ADMIN_TOKEN: ADMIN, GEDO_MEMORY_HOST_PORT: port }, stdio: ['ignore', 'pipe', 'pipe'], timeout: 900_000,
  }).toString();
  // 失败时只报 compose 的 stderr 尾巴与容器日志（execFileSync 的原始错误把整段输出按字节数组打出来，没法读）
  const compose = (...a) => {
    try { return run(...a); } catch (e) {
      let logs = '';
      try { logs = run('logs', '--no-color', '--tail', '60'); } catch { /* 容器都没起来 */ }
      throw new Error(`docker compose ${a.join(' ')} failed:\n${String(e.stderr || e.message).slice(-2000)}\n--- logs ---\n${logs}`);
    }
  };
  const base = `http://127.0.0.1:${port}`;
  const waitHealthy = async () => {
    const until = Date.now() + 120_000;
    for (;;) {
      try { const r = await fetch(`${base}/healthz`); if (r.ok) return; } catch { /* 还没起来 */ }
      if (Date.now() > until) throw new Error(`container not healthy:\n${compose('logs', '--no-color', '--tail', '80')}`);
      await new Promise((r) => setTimeout(r, 1000));
    }
  };
  afterAll(() => { try { compose('down', '-v', '--remove-orphans'); } catch { /* 已经没了 */ } });

  it('建号 → 写记忆 → 召回 → 导出 .gmp → 重启容器 → 全在 → 删号', async () => {
    compose('up', '-d', '--build', '--wait');
    await waitHealthy();
    const state = await chainBeforeRestart(client(base, ADMIN));
    compose('restart', 'gedo-memory');
    await waitHealthy();
    await chainAfterRestart(client(base, ADMIN), state);
  }, 1_200_000);
});
