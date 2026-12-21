// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (c) 2026 GEDO PTE. LTD.
/**
 * 模块拿到的宿主对象 host 的形状。
 *
 * 组合根给每个模块一个 host，模块的每个工厂都只认它、不 import 内核单例：
 *   api.mjs          createApi(host)             → 本模块的契约实现（contract/index.mjs 的 OPERATIONS）
 *   contract/fake.mjs createFake(host)           → 同形状的假实现（内存版，行为最小但正确）
 *   routes.mjs       createRoutes(host)          → [{ method, path, auth, handler(req, res, ctx) }]（与旧 router 同形）
 *   store.slice.mjs  collections / methods(s)    → 见下 STORE_HANDLE
 *   tools.mjs        createTools(host)           → 运行时工具
 *   context.mjs      createContextProvider(host) → provideContext(turn)
 *   after-turn.mjs   createAfterTurn(host)       → (turn, outcome) => Promise<void>
 *   roles.mjs        roles                       → 角色目录（静态）
 *   llm-tasks.mjs    llmTasks                    → LLM 任务定义（静态，重名即炸）
 *   jobs.mjs         createJobs(host)            → [{ name, schedule, run(ctx) }]
 *   wipe.mjs         createWipe(host)            → async (userId) => void：删号前内核逐模块调（撤第三方授权这类按 ownerKey 删行做不到的事）
 *   ports.mjs        createPorts(host)           → { [目标模块]: { [端口名]: 实现 } }：manifest 键 providePorts；给下层模块（引擎）提供它要的端口，
 *                                                  组合根收齐后注入目标模块的 host.ports（目标模块在 manifest.ports 里声明需要哪些名字）
 *
 * manifest.collections[name] = { ownerKey, storage?: 'doc' | 'ledger', partition?: [字段], seal: 'sealed' | 'plain' | 'deferred', tier?, sealed?: [字段路径], why?, keepPlaintext?, plaintext? }：
 *   ownerKey 指出用户 id 字段（wipe 与跨账号出站守卫按它遍历）；seal 是密封声明——sealed 要给 tier 与 sealed 字段路径，
 *   plain / deferred 要给 why；数据主权模块的覆盖闸 checkSealDeclarations(manifests) 逐模块查（组合根在 assertManifestSet 之后调），
 *   迁移器也按 manifest 遍历、不再 import 模块。另有 manifest.fileTracks: [{ pattern, tier }]、uploadPrefixes、purposes 三个数组键。多余的键放行。
 *
 * 测试台（core/testkit）给的是同形状的假 host：假内核 + 按 manifest.deps 装配的假邻居。
 * 这个目录只 import 自己。
 */

/**
 * host 恰好这几个键（冻结）；ports 可选：引擎这类「要上面的模块提供端口」的模块才有，
 * 由组合根从各模块 ports.mjs 的 createPorts(host) 收来（形状 { [目标模块]: { [端口名]: 实现 } }），
 * 目标模块自己的 host/ports.mjs 校验。
 *
 * 内核怎么用的两条线：
 *   · 纯函数（语言 / 时区规整、id 与时间、去重、常量、路径拼接、密文编解码这类无状态的）直接从
 *     `@gedo/kernel/<子模块>`（或相对路径）引入，层序允许（内核在最底层）；
 *   · 有状态的东西（store、llm 路由、队列、事件、通知、邮件短信、钥匙、连接池、日志）一律经 host.kernel.*，
 *     这样测试台才能换成假的、模块才能在假宿主上单独起（§10.2 ③）。
 */
export const HOST_KEYS = Object.freeze(['module', 'kernel', 'modules', 'config', 'emit', 'on']);
export const HOST_OPTIONAL_KEYS = Object.freeze(['ports']);

/**
 * host.kernel 的键 = 内核子模块（§2.1）。第 0 轮只定形状；第 1 轮内核搬入后由组合根给真实现，测试台给假的。
 *   store    本模块作用域的 store：只有本模块 store.slice.mjs 的 methods，外加 col(name) 只认自己声明的集合
 *   llm      { complete(task, input, opts), stream(task, { system, messages, tools, toolChoice }, { signal }) → AsyncIterable<{ type: 'text' | 'thinking' | 'tool_use' | 'stop', … }>,
 *              embed(texts), registerKeyProvider(fn), proxyFetchFor({ explicitEnvVar, baseURL, label }) → fetch | null,
 *              registerUsageLedger(sink), withUsageAttribution({ userId, feature }, fn),
 *              meter({ kind, provider?, model?, quantity, unit, costUsd?, estimated?, userId?, feature? }) → boolean（模型以外的出站花费：
 *                kind ∈ stt / tts / transport / carrier / search / browser / image，交同一个 sink，只记成本不记点；
 *                kind 'llm' + tokens { input, output, cacheRead? }＝不经 router 的模型调用，交 router 同形的 token 行），
 *              meterEmbedding({ provider, model, texts, usage?, local?, userId?, feature? }) → boolean（不经 router 的嵌入端点一次请求一行，
 *                没回用量按字数估；只记成本不记点；router.embed 自己记） }（路由出口的用量账，llm/ledger.mjs；complete / stream 的 opts 另认
 *              attribution（这一次记在谁、哪一项名下）与 ledger: 'caller'（成本行要留在调用方那一行的少数调用：路由不交 sink）。
 *              同一次调用不记两遍：自己记点的调用方那一行带 account 的 costAtRouter，只留功能名和点数）
 *              —— 任务名须在 llm-tasks.mjs 登记（运行时的 runtime.turn / runtime.turn.voice / runtime.turn.work）；
 *              request 另认 systemText 与 user 消息上的 turnContext（跨回合缓存）；stream 的第三参另认 activity / thinkingBlocks（多发 { type: 'activity' } / { type: 'thinking_block', block }），
 *              强制 toolChoice 被软化时 stop 带 softened: true 与 softenedRequested（core/kernel/llm/stream.mjs 头注释）
 *   events   内核事件总线，但模块只经 host.emit / host.on 用它（这里留着给内核自己的子系统）
 *   jobs     { enqueue(name, payload, opts) } —— 定时任务的定义走 jobs.mjs
 *   http     { sendJson, sendError, readBody, sse } 这类响应与解析工具（RouteContext 的能力面）
 *   notify   { send(userId, kind, payload) }
 *   comms    { email(to, template, data), sms(to, text) }
 *   vault    { seal(userId, buf), open(userId, sealed) }
 *   identity { userOf(req), tierOf(userId), langOf(userId), tzOf(userId), runAsUser(userId, fn), currentUserId() }
 *   platform { flags, metrics, clock, rng }
 *   log      { info, warn, error, child(fields) }
 */
export const KERNEL_KEYS = Object.freeze(['store', 'llm', 'events', 'jobs', 'http', 'notify', 'comms', 'vault', 'identity', 'platform', 'log']);

/**
 * store.slice.mjs 的 methods(s) 拿到的 s：集合句柄工厂。只认本模块 collections 里声明的名字，别的名字即抛
 *（store-cross-slice 守卫的运行期形态）。
 *   s.col(name)    → 文档集合 { all(filter?), get(id), insert(row), update(id, patch), remove(id), count(filter?) }
 *                    filter 两种都收：谓词函数 (row) => boolean，或等值对象 { field: value }；排序由调用方做
 *   s.ledger(name) → 账本集合（collections[name].storage === 'ledger'，append 为主、按分区读、整分区删；
 *                    今天的 conversationMessages 就是 data/conversations/{userId}/{conversationId}.jsonl）
 *                    { append(partition, row), read(partition, { after?, limit? }), rewrite(partition, (rows) => nextRows), dropPartition(partition), listPartitions(ownerId) }
 *                    rewrite：整分区读出交给函数、写回（改一条的 metadata、撤回、编辑重发截断都用它），回写回后的行
 *                    partition 是 collections[name].partition 列出的字段按序组成的数组
 *   s.tx(fn)       → 同一事务里跑 fn(s)（json 后端下是串行化，pg 后端下是事务）
 * 行的形状由各模块自己定；ownerKey 指出哪个字段是用户 id（wipe 与跨账号出站守卫按它遍历）。
 */
// dropRequestCache：丢掉本请求的整库视图（解锁 / 密封状态变了要重读；sovereignty 的 kernel-link 认它，11-03 去处表 gap ①）
export const STORE_HANDLE_KEYS = Object.freeze(['col', 'ledger', 'tx', 'dropRequestCache']);
/**
 * 句柄上的可选键（11-15 内核第 2 轮，avatar 点名）：`now() → 毫秒`，与 host.kernel.platform.clock.now 是同一个钟——切片落行的时刻
 *（created_at / updated_at / published_at …）用它，测试拨假钟时切片跟着走。真引擎与测试台的内存引擎都给；
 * 手搭的测试宿主可以没有，切片一律 `s.now ? s.now() : Date.now()`。
 */
/*
 * 11-16 memory 车道点名再加两件（真引擎与测试台内存引擎同形）：
 *   flush() → Promise<{ pending, lastError }>  等在途落库排空（PG 后端的落库链；json 后端立刻回 { pending: 0, lastError: null }）——
 *                                             批写之后要背压的调用方（记忆的来源流水线）用；
 *   stats() → { writes }                       进程内 store 真落盘的次数（批内的写不算，批收口落一次算一次）：测「一轮只写一次」用。
 */
export const STORE_HANDLE_OPTIONAL_KEYS = Object.freeze(['now', 'flush', 'stats']);
export const COLLECTION_HANDLE_KEYS = Object.freeze(['all', 'get', 'insert', 'update', 'remove', 'count']);
export const LEDGER_HANDLE_KEYS = Object.freeze(['append', 'read', 'rewrite', 'dropPartition', 'listPartitions']);
export const COLLECTION_STORAGES = Object.freeze(['doc', 'ledger']);

/** 路由项（与旧 http/router.mjs 同形；ctx = { u, params, user }，auth:'public' 时 user=null）。 */
export const ROUTE_KEYS = Object.freeze(['method', 'path', 'auth', 'handler']);
export const ROUTE_METHODS = Object.freeze(['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'HEAD', 'OPTIONS']);
export const ROUTE_AUTHS = Object.freeze(['user', 'public', 'pat', 'internal', 'call', 'call-agent', 'talk', 'talk-inbound']);

/**
 * 定时任务项 { name, schedule, run, timezone? }。schedule 四种形状（绑定器 ../jobs/binder.mjs 按它绑）：
 *   cron 表达式字符串（timezone 可选）· { everyMs } 固定间隔 · { queue: true } 队列触发（enqueue 同名任务时调 run(job)）·
 *   { atBoot: true, delayMs?, role? } 进程起来跑一次
 */
export const JOB_KEYS = Object.freeze(['name', 'schedule', 'run']);
export const JOB_SCHEDULE_SHAPES = Object.freeze(['cron', 'interval', 'queue', 'boot']);
/** schedule 是哪一种形状；认不出回 null。 */
export function jobScheduleKind(schedule) {
  if (typeof schedule === 'string') return schedule.trim() ? 'cron' : null;
  if (!schedule || typeof schedule !== 'object') return null;
  if (schedule.queue === true) return 'queue';
  if (schedule.atBoot === true) return 'boot';
  if (Number.isFinite(Number(schedule.everyMs)) && Number(schedule.everyMs) > 0) return 'interval';
  return null;
}

export function assertRoutes(list, where = 'routes') {
  if (!Array.isArray(list)) throw new Error(`${where}: must be an array`);
  const seen = new Set();
  for (const r of list) {
    for (const k of ROUTE_KEYS) if (!(k in r)) throw new Error(`${where}: route missing "${k}" (${JSON.stringify(r.path)})`);
    if (!ROUTE_METHODS.includes(r.method)) throw new Error(`${where}: bad method ${r.method} ${r.path}`);
    if (!ROUTE_AUTHS.includes(r.auth)) throw new Error(`${where}: bad auth "${r.auth}" on ${r.method} ${r.path}`);
    if (typeof r.path !== 'string' || !r.path.startsWith('/')) throw new Error(`${where}: bad path ${r.path}`);
    if (typeof r.handler !== 'function') throw new Error(`${where}: handler must be a function (${r.method} ${r.path})`);
    const key = `${r.method} ${r.path}`;
    if (seen.has(key)) throw new Error(`${where}: duplicate route ${key}`);
    seen.add(key);
  }
  return list;
}

export function assertJobs(list, where = 'jobs') {
  if (!Array.isArray(list)) throw new Error(`${where}: must be an array`);
  const seen = new Set();
  for (const j of list) {
    for (const k of JOB_KEYS) if (!(k in j)) throw new Error(`${where}: job missing "${k}"`);
    if (typeof j.run !== 'function') throw new Error(`${where}: job ${j.name}.run must be a function`);
    if (!jobScheduleKind(j.schedule)) throw new Error(`${where}: job ${j.name} has an unknown schedule shape ${JSON.stringify(j.schedule)}`);
    if (seen.has(j.name)) throw new Error(`${where}: duplicate job ${j.name}`);
    seen.add(j.name);
  }
  return list;
}

/** 校验一份 host 的形状（组合根与测试台都过这一关）。 */
export function assertHost(host) {
  if (!host || typeof host !== 'object') throw new Error('host: not an object');
  for (const k of HOST_KEYS) if (!(k in host)) throw new Error(`host: missing "${k}"`);
  if (typeof host.module !== 'string') throw new Error('host.module must be the module name');
  for (const k of KERNEL_KEYS) if (!(k in host.kernel)) throw new Error(`host.kernel: missing "${k}"`);
  if (typeof host.emit !== 'function' || typeof host.on !== 'function') throw new Error('host.emit / host.on must be functions');
  if (!host.modules || typeof host.modules !== 'object') throw new Error('host.modules must be an object (declared deps only)');
  return host;
}
