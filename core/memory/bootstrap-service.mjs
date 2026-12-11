// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (c) 2026 GEDO PTE. LTD.
/**
 * `gedo-memory` 独立服务：只有内核 + 记忆，宿主是单机宿主。
 * 组合与 core/testkit/fake-host.mjs 同一个形状，只是内核是真的（core/kernel/index.mjs createKernel）：
 *   · 记忆的集合经 kernel.store.scoped('memory', …) 拿作用域句柄，切片方法（store.slice.mjs methods(s)）叠在上面；
 *   · 记忆的 LLM 任务登记进内核（kernel.llm.registerTasks('memory', llmTasks)）；宿主自己的任务经 llmTasks 选项同样登记；
 *   · 端口用 host/standalone-ports.mjs：账号、令牌、设置、连接偏好、外部会话落在内核 store 里（host/standalone-store.mjs，重启后还在），
 *     配额照 OSS 表不限，其余内存版；
 *   · 路由（routes.mjs）挂在内核的路由表上，分发器只认 Bearer 令牌：'pat' 路由要 PAT 且 scope 对得上，
 *     'user' 路由要会话令牌（与旧 requireUserOrPatScope 同：PAT 不能打 'user' 路由），'public' 不认人；
 *   · 管理口 /admin/*（host/standalone-admin.mjs）：运行时建号、签 / 吊销令牌、改设置与连接偏好、删号，只认管理口令。
 *
 *   const svc = await createMemoryService({ standalone: { users, tokens }, llmTasks: { aml: { 'aml.judge': def } } });
 *   const { url, close } = await startMemoryService({ standalone, adminToken, port: 8790 });
 *
 * 起动前提与内核相同：GEDO_DATA_DIR 已设（没设拒起）；VAULT_MODE 缺省 off。定时任务（svc.jobs）交给调用方按需挂，这里不起调度器。
 * 进程里只能有一个记忆宿主（引擎的适配器按进程绑宿主）。
 */
import fs from 'node:fs';
import http from 'node:http';
import { createKernel } from '../kernel/index.mjs';
import manifest from './manifest.mjs';
import { createApi } from './api.mjs';
import { createRoutes } from './routes.mjs';
import { createJobs } from './jobs.mjs';
import { createAfterTurn } from './after-turn.mjs';
import { createWipe } from './wipe.mjs';
import { llmTasks } from './llm-tasks.mjs';
import { createStandalonePorts } from './host/standalone-ports.mjs';
import { createStandaloneStore } from './host/standalone-store.mjs';
import { createAdminHandler, adminTokenFrom } from './host/standalone-admin.mjs';
import { assertEventPayload } from './contract/events.mjs';

/** 服务版本（`/healthz` 回给运维与报 bug 的人）：取本包 package.json。 */
const VERSION = JSON.parse(fs.readFileSync(new URL('./package.json', import.meta.url), 'utf8')).version;

/** 真内核上的记忆宿主（与 fake-host 同形：只许发 / 订 manifest 里声明的事件）。 */
async function hostOn(kernel, { ports, config }) {
  const s = kernel.store.scoped(manifest.name, manifest.collections ?? {});
  const slice = await manifest.store();
  // 句柄键照内核 STORE_HANDLE_KEYS（core/kernel/contract/host.mjs）：dropRequestCache 让解锁之后丢掉本请求的整库视图（sovereignty 认它）
  const store = typeof slice.methods === 'function' ? { ...slice.methods(s), col: s.col, ledger: s.ledger, tx: s.tx, dropRequestCache: s.dropRequestCache } : s;
  const events = new Set(manifest.events ?? []);
  const subscribes = new Set(manifest.subscribes ?? []);
  return {
    module: manifest.name,
    kernel: { ...kernel, store, log: kernel.log?.child ? kernel.log.child({ module: manifest.name }) : kernel.log },
    modules: {},
    config,
    ports,
    emit(name, payload) {
      if (!events.has(name)) throw new Error(`memory: event "${name}" is not declared in manifest.events`);
      assertEventPayload(name, payload);
      return kernel.events.emit(name, payload);
    },
    on(name, handler) {
      if (!subscribes.has(name)) throw new Error(`memory: event "${name}" is not declared in manifest.subscribes`);
      return kernel.events.on(name, handler);
    },
  };
}

const OWNER_RE = /^[a-z][a-z0-9_]*$/;
/**
 * 宿主登记自己的模型任务（照内核 kernel.llm.registerTasks；AML 壳的 aml.* 就是这一类）。
 * llmTasks＝{ <owner>: { '<owner>.<任务>': def } }（def 照 core/kernel/llm/tasks.mjs 的形状；也收数组写法）。
 * owner 不许是 memory、任务 id 必须落在 `<owner>.` 下——宿主的任务不能顶掉、也不能冒充引擎的任务。同一张表重登记（同进程起第二次）不算错。
 * 回登记上的任务 id。
 */
export function registerHostLlmTasks(kernel, tables = {}) {
  if (tables == null) return [];
  if (typeof tables !== 'object' || Array.isArray(tables)) throw new TypeError('llmTasks must be an object { <owner>: { "<owner>.<task>": def } }');
  const ids = [];
  for (const [owner, defs] of Object.entries(tables)) {
    if (!OWNER_RE.test(owner)) throw new Error(`llmTasks: bad owner "${owner}" (lowercase letters, digits, _)`);
    if (owner === manifest.name) throw new Error(`llmTasks: owner "${owner}" is reserved for the memory engine`);
    const entries = Array.isArray(defs) ? defs.map((d) => [d?.id ?? d?.name, d]) : Object.entries(defs ?? {});
    for (const [id] of entries) if (typeof id !== 'string' || !id.startsWith(`${owner}.`)) throw new Error(`llmTasks: "${id}" must be named "${owner}.<task>"`);
    try { kernel.llm.registerTasks(owner, defs); } catch (e) {
      const sameOwner = /already registered by (\S+)/.exec(String(e?.message))?.[1] === owner;
      if (!sameOwner) throw e;
    }
    ids.push(...entries.map(([id]) => id));
  }
  return ids;
}

export async function createMemoryService({ kernel = null, ports = null, config = {}, standalone = {}, llmTasks: hostTasks = null } = {}) {
  const k = kernel ?? (await createKernel({ config }));
  try { k.llm?.registerTasks?.(manifest.name, llmTasks); } catch (e) { if (!/already/.test(String(e?.message))) throw e; }
  registerHostLlmTasks(k, hostTasks);
  const store = ports ? (ports.standalone ?? null) : createStandaloneStore(k.store);
  const host = await hostOn(k, { ports: ports ?? createStandalonePorts({ store, ...standalone }), config });
  const api = createApi(host);
  const wipeMemory = createWipe(host);
  /** 删号：记忆自己的存储（目录、向量）先清，再由内核按 ownerKey 删 store 里这个人的全部行（记忆的集合 + 单机宿主的账号 / 令牌 / 设置 / 外部会话）。 */
  const wipeUser = async (userId) => {
    const memory = await wipeMemory(userId);
    const rows = await k.store.wipeUser(userId);
    return { memory, store: rows };
  };
  return {
    host, kernel: k, api, routes: createRoutes(host), jobs: createJobs(host), afterTurn: createAfterTurn(host),
    standalone: store, wipeUser,
    registerLlmTasks: (owner, defs) => registerHostLlmTasks(k, { [owner]: defs }),
  };
}

const bearer = (req) => {
  const h = String(req.headers?.authorization || '');
  return h.toLowerCase().startsWith('bearer ') ? h.slice(7).trim() : '';
};

/**
 * 起 HTTP。回 { url, port, server, service, close }；port 0 取随机端口。
 * adminToken：管理口令（serve.mjs 从 GEDO_MEMORY_ADMIN_TOKEN 读）；不给＝管理口关着。
 */
export async function startMemoryService({ port = 0, hostname = '127.0.0.1', adminToken = null, ...opts } = {}) {
  const admin = adminTokenFrom(adminToken);
  const service = await createMemoryService(opts);
  const { kernel, host } = service;
  // 认令牌：单机宿主的 resolveToken（配置的 + 持久的）；调用方自己给端口（测试）时退回它的 tokens 表
  const resolveToken = typeof host.ports.resolveToken === 'function'
    ? host.ports.resolveToken
    : (plain) => { const t = host.ports.tokens?.get?.(plain); return t ? { ...t, userId: t.userId } : null; };
  const router = kernel.http.createRouter();
  router.addAll(service.routes);
  const patScopes = new Set(service.routes.filter((r) => r.auth === 'pat' && r.scope).map((r) => r.scope));
  const handleAdmin = service.standalone
    ? createAdminHandler({ store: service.standalone, ports: host.ports, adminToken: admin, patScopes, wipeUser: service.wipeUser, http: kernel.http })
    : null;
  const sendJson = (res, status, body) => kernel.http.sendJson(res, status, body, kernel.http.corsHeaders());

  const server = http.createServer(async (req, res) => {
    try {
      const u = new URL(req.url, `http://${req.headers.host || 'localhost'}`);
      if (req.method === 'OPTIONS') { res.writeHead(204, kernel.http.corsHeaders(req)); return res.end(); }
      if (req.method === 'GET' && u.pathname === '/healthz') return sendJson(res, 200, { ok: true, service: 'gedo-memory', version: VERSION, routes: service.routes.length, admin: Boolean(admin && handleAdmin) });
      if (handleAdmin && await handleAdmin(req, res, u)) return;
      const hit = router.match(req.method, u.pathname);
      if (!hit) return sendJson(res, 404, { error: 'not_found' });
      const { route, params } = hit;
      let user = null;
      if (route.auth !== 'public') {
        const t = resolveToken(bearer(req));
        if (!t) return sendJson(res, 401, { error: 'unauthorized' });
        if (route.auth === 'pat') {
          if (t.kind === 'pat' && !t.scopes.includes(route.scope)) return sendJson(res, 403, { error: 'insufficient_scope', scope: route.scope });
        } else if (route.auth === 'user') {
          if (t.kind !== 'session') return sendJson(res, 403, { error: 'pat_not_allowed' });
        } else return sendJson(res, 404, { error: 'not_found' });   // internal / call / talk：独立服务不开
        user = host.ports.identity.user(t.userId);
        if (!user) return sendJson(res, 401, { error: 'unauthorized' });   // 令牌的主人已删
        if (t.kind === 'pat') { req.gedoAuth = { via: 'pat', patId: t.id }; try { host.ports.principal.touchPat(t.id); } catch { /* 记最近使用失败不拦请求 */ } }
      }
      await route.handler(req, res, { u, params, user });
    } catch (e) {
      if (!res.headersSent) kernel.http.sendInternalError(res, e, 'gedo-memory');
      else try { res.end(); } catch { /* 连接已断 */ }
    }
  });
  await new Promise((resolve) => server.listen(port, hostname, resolve));
  const addr = server.address();
  return {
    service, server, port: addr.port, url: `http://${hostname.includes(':') ? `[${hostname}]` : hostname}:${addr.port}`,
    close: () => new Promise((resolve) => { server.close(() => resolve()); server.closeAllConnections?.(); }),
  };
}

export default { createMemoryService, startMemoryService, registerHostLlmTasks };
