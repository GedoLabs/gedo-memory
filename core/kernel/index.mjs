// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (c) 2026 GEDO PTE. LTD.
/**
 * 真内核的组合入口：把各子模块装成 host.kernel 的形状
 *（core/kernel/contract/host.mjs 的 KERNEL_KEYS），与 core/testkit/fake-kernel.mjs 同形——假宿主与真宿主可互换。
 *
 *   const kernel = await createKernel({ config });
 *   kernel.store.scoped(module, collections)   → 模块作用域的 { col, ledger, tx }
 *   kernel.llm.stream / complete / embed / registerKeyProvider / registerTasks / registerStrictSchema / image
 *   kernel.events.emit / on / off；kernel.jobs.enqueue / registerHandler / init / boss；kernel.http.*；kernel.notify.send；
 *   kernel.comms.email.* / sms.*；kernel.vault（门面的惰性代理）；kernel.identity.*；kernel.platform.*；kernel.log；kernel.db.getPool
 *
 * 起动前提（组合根负责）：GEDO_DATA_DIR 已设（没设拒起）；VAULT_MODE 不是 off 时 sovereignty 已 registerVaultPort（off 时这里装缺省）。
 * 这里不认识任何模块：tierOf / langOf / tzOf 这类要读账号数据的函数由组合根从 account 的契约里接进来（identity.bind）。
 */
import { KERNEL_KEYS } from './contract/host.mjs';
import { vaultPort, useOffVaultPort, assertVaultReady } from './contract/vault-port.mjs';
import * as store from './store/index.mjs';
import * as llm from './llm/index.mjs';
import * as events from './events/index.mjs';
import * as jobs from './jobs/index.mjs';
import * as http from './http/index.mjs';
import * as notifyMod from './notify/index.mjs';
import * as pushMod from './notify/push-delivery.service.mjs';
import * as comms from './comms/index.mjs';
import * as identity from './identity/index.mjs';
import { createEmailCodes } from './identity/email-codes.mjs';
import * as platform from './platform/index.mjs';
import * as db from './db/index.mjs';
import * as Metrics from './platform/metrics.mjs';
import { log as baseLog } from './platform/log.mjs';
import { writeUploadBlob, readUploadBuffer, deleteUploadBlob } from './platform/upload-blobs.mjs';
import { registerNotifyStoreSlice } from './notify/store.slice.mjs';
import { registerRuntimeConfigStoreSlice, bindRuntimeConfigSource } from './platform/runtime-config.mjs';

export const KERNEL_VERSION = 1;

function childLog(fields = {}) {
  const withFields = (f) => (f && typeof f === 'object' ? { ...fields, ...f } : { ...fields, detail: f });
  return {
    debug: (event, f) => baseLog.debug(event, withFields(f)),
    info: (event, f) => baseLog.info(event, withFields(f)),
    warn: (event, f) => baseLog.warn(event, withFields(f)),
    error: (event, f) => baseLog.error(event, withFields(f)),
    child: (more) => childLog({ ...fields, ...more }),
  };
}

/** 门面的惰性代理：组合根什么时候 registerVaultPort 都行，取值时才解引用。 */
function vaultProxy() {
  return new Proxy({}, {
    get(_t, key) { if (key === 'port') return vaultPort; const p = vaultPort(); return p[key]; },
    has(_t, key) { try { return key in vaultPort(); } catch { return false; } },
    ownKeys() { try { return Reflect.ownKeys(vaultPort()); } catch { return []; } },
    getOwnPropertyDescriptor(_t, key) { try { const p = vaultPort(); return key in p ? { value: p[key], enumerable: true, configurable: true } : undefined; } catch { return undefined; } },
  });
}

/**
 * @param {{ config?: object, vaultMode?: string, requireDataDir?: boolean, llmConfig?: object }} opts
 */
export async function createKernel({ config = {}, vaultMode = process.env.VAULT_MODE || 'off', requireDataDir = true, llmConfig, notifySlice = true } = {}) {
  if (requireDataDir) store.assertDataDirConfigured('createKernel');
  // 门面：没登记时 off 装缺省，其余拒起（宁可起不来，也不能在 enforce 下把明文落盘）
  try { vaultPort(); } catch { if (vaultMode === 'off') await useOffVaultPort(); }
  assertVaultReady(vaultMode);

  // 一个进程一个钟：platform.clock 与数据层句柄的 s.now 是同一个（config.clock 可换，缺省墙钟）
  const clockNow = typeof config.clock?.now === 'function' ? () => Number(config.clock.now()) : () => Date.now();
  store.setStoreClock(clockNow);

  // 内核自己的切片（通知收件箱 / 推送设备 / 投递审计）装进引擎；模块的切片由组合根按 manifest 装
  // notifySlice: false——换装期旧进程里建门面（阶段 B）：通知那几张表还归旧树的 legacy 切片，这里再登记一份就是「两个切片拥有同一个集合」
  if (notifySlice) registerNotifyStoreSlice(store);
  // 运行时配置（运营台开关页，platform/runtime-config.mjs）同法：内核自己的一张表，读源交给引擎。换装期旧进程里这张表归旧树的
  // legacy 切片、读源由旧 server.mjs 交，所以与通知一起跟着 notifySlice 走
  if (notifySlice) {
    registerRuntimeConfigStoreSlice(store);
    bindRuntimeConfigSource(() => store.Store().listRuntimeConfig());
  }

  // 会话守卫：config.jwtSecret（否则 JWT_SECRET）；没配就不装，模块取 identity.requireUser 会是 undefined、路由装配当场报错而不是放行
  const jwtSecret = config.jwtSecret ?? process.env.JWT_SECRET ?? null;
  const guards = jwtSecret ? identity.createAuthGuards({ store: store.Store(), jwtSecret, touchUser: (userId) => kernel.identity.touchUser?.(userId) }) : null;

  // 会话签发与登录收尾（sanitizeUser / issueSession / startSession / sendSocialSession / linkIdentity / security）：全进程只造一份——
  // account 的登录路由与下层模块要的二次验证（requireStepUp）用同一份。第一次用到才建：它读的 Store() 方法由 account 的切片供，
  // 切片是组合根后装的。没配 jwtSecret 就没有（account 的登录路由据此回 503，不放行）。
  // 注册闸（要不要邀请码）：读注册名额统计，同样惰性；会话工具与 account 的注册路由共用这一个
  let _gate = null;
  const inviteRequired = (email) => (_gate ??= identity.createInviteRequired({ store: store.Store() }))(email);
  // 定时任务绑定器（jobs.bind）：惰性。cron 任务走周期调度器——队列是 pg-boss 就上 pg-boss，否则用 node-cron（第一次绑 cron 时才 import）。
  // 进程角色取 config.role（缺省 'all'）；ENABLE_SCHEDULER 读 config.env（没有就 process.env）。
  let binder = null;
  const jobBinder = () => {
    if (binder) return binder;
    const scheduler = jobs.createDefaultScheduler({ env: config.env ?? process.env, log: kernel.log, getBoss: jobs.getBoss, getQueueMode: jobs.getQueueMode });
    binder = jobs.createJobBinder({ scheduler, registerHandler: jobs.registerJobHandler, env: config.env ?? process.env, role: config.role || 'all', log: kernel.log });
    return binder;
  };
  let _session = null;
  const sessionHelpers = () => {
    if (!jwtSecret) return null;
    return (_session ??= identity.createSessionHelpers({
      store: store.Store(), jwtSecret,
      inviteRequired,
      INVITE_CODES: identity.INVITE_CODES,
      // 建号之后的钩子（反馈有礼的注册后补发等）由组合根经 identity.bind 接；它失败不该回滚注册
      onAccountCreated: (user) => { try { kernel.identity.onAccountCreated?.(user); } catch (e) { baseLog.warn('identity.on_account_created_failed', { error: String(e?.message || e) }); } },
    }));
  };

  let _router = null;
  const router = () => (_router ??= llm.getLLMRouter(llmConfig));
  let _image = null;
  // 上传件回发：依赖全在这里递进去（http 子模块不 import platform / vault）；vault 调用时取，没登记的进程在真读到密封件那一刻才抛
  const serveUpload = http.createServeUpload({
    sendJson: http.sendJson, corsHeaders: http.corsHeaders,
    resolveUploadForServe: platform.resolveUploadForServe, readUploadBuffer: platform.readUploadBuffer, getObject: platform.getObject, parseRange: platform.parseRange,
    vault: vaultPort, warn: (event, fields) => baseLog.warn(event, fields),
  });

  const kernel = {
    store: {
      scoped: store.scoped, Store: store.Store, initStore: store.initStore, registerStoreSlice: store.registerStoreSlice, registeredSlices: store.registeredSlices,
      withStoreCache: store.withStoreCache, withStoreBatch: store.withStoreBatch, withRawStore: store.withRawStore, dropRequestStoreCache: store.dropRequestStoreCache, dropRequestCache: store.dropRequestStoreCache,
      wipeUser: (userId) => store.Store().wipeUser(userId), ownerFieldOf: store.ownerFieldOf, registeredCollections: store.registeredCollections,
      backend: store.storeBackendName, flush: store.flushStore, DATA_DIR: store.DATA_DIR, dataPath: store.dataPath,
    },
    llm: {
      /**
       * 一次性任务（旧 router.runTask）：回 { text, json?, usage?, model? }，形状与 fake-kernel 一致。
       * input 三种写法都认（11-03 tasks 车道查出 chat / avatar 传的是 { messages }）：消息数组；{ messages, system? }（system 字符串或 [{ text }] 变成一条 system 消息打头）；
       * 字符串当一条 user 消息。别的对象按 JSON 当正文——那多半是写错了，先 warn 一行。
       */
      async complete(task, input, opts = {}) {
        let messages;
        if (Array.isArray(input)) messages = input;
        else if (input && typeof input === 'object' && Array.isArray(input.messages)) {
          const sys = input.system == null ? null : (typeof input.system === 'string' ? input.system : (Array.isArray(input.system) ? input.system.map((b) => b?.text ?? '').join('\n\n') : String(input.system)));
          messages = sys ? [{ role: 'system', content: sys }, ...input.messages] : input.messages;
        } else if (typeof input === 'string') messages = [{ role: 'user', content: input }];
        else { kernel.log.warn('llm.complete: input is neither messages nor { messages } — sending JSON as text', { task }); messages = [{ role: 'user', content: JSON.stringify(input) }]; }
        // router.runTask 回 { content, json, usage, provenance }；假内核历史上回 { text, json }——两个键都给，调用方读哪个都行
        const r = await router().runTask(task, messages, opts);
        return r && typeof r === 'object' && r.text === undefined && r.content !== undefined ? { ...r, text: r.content } : r;
      },
      stream: llm.stream,
      /** 自己发 HTTP 的调用方（转写 / 合成）用：配了代理回走代理的 fetch，没配 / 本机端点回 null（llm/proxy.mjs） */
      proxyFetchFor: (opts) => llm.proxyFetchFor(opts),
      /** 断供模式（数据主权：只走自托管端点，旧 GEDO_SOVEREIGN_MODE）。avatar 的账号巡检据此不调托管模型 */
      isSovereignMode: () => llm.isSovereignMode(),
      /** 这个部署有没有某个端点（'anthropic' / 'openai' / 'gedo' / 'twin' …）。窄口：模块别去摸路由器内部 */
      hasProvider: (name) => { try { return !!router().getProvider?.(name); } catch { return false; } },
      /** 某个端点的缺省模型名；没有这个端点、或它不报模型 → null */
      defaultModelOf: (name) => { try { return router().getProvider?.(name)?.describe?.()?.model ?? null; } catch { return null; } },
      /** 有没有能用的对话模型（旧 router.isAvailable；ENABLE_LLM=false、没配 key 时 false）。skills 的服务就绪看它 */
      isAvailable: () => { try { return !!router().isAvailable?.(); } catch { return false; } },
      /** 本轮对话真正会执行的那个端点认不认图（旧 router.chatSupportsVision）。chat 兑现附件时按它分路：不认就先经 cheap 转文字 */
      chatSupportsVision: () => { try { return !!router().chatSupportsVision?.(); } catch { return false; } },
      /**
       * 原样 Messages 通道（共办浏览的子回合要发 Anthropic 原生请求体：computer-use 等 beta 块）。只给这一家；没有这个端点回 null。
       * 回 { messagesRaw(body, options), isDirect(), describe() }——不把 provider 对象本身交出去。
       */
      rawMessages: (name = 'anthropic') => {
        try {
          const p = router().getProvider?.(name);
          if (!p || typeof p.messagesRaw !== 'function') return null;
          return { messagesRaw: (body, options) => p.messagesRaw(body, options), isDirect: () => !!p.isDirect?.(), describe: () => p.describe?.() ?? null };
        } catch { return null; }
      },
      async embed(texts) { const list = Array.isArray(texts) ? texts : [texts]; return router().embedBatch(list); },
      registerKeyProvider: llm.registerKeyProvider,
      /**
       * 路由出口的用量账（12-13，llm/ledger.mjs）：registerUsageLedger(sink) 由组合根登记（account 落一行用量）；
       * withUsageAttribution({ userId, feature }, fn) 让 fn 里发出的模型调用记在那个人 / 那一项名下（批任务替人跑、给后台调用起功能名）。
       * 单次调用也可以在 complete / stream 的 opts 上带 attribution；成本行要留在调用方那一行的（导入抽取、世界）带 ledger: 'caller'，路由不交 sink。
       */
      registerUsageLedger: llm.registerUsageLedger,
      withUsageAttribution: llm.withUsageAttribution,
      /** 这一段不用自带的钥匙（llm/router.mjs）：通话给 { connectionOnly: true }，对话里「这一句用 Gedo 的模型」不给 */
      withoutOwnKeys: llm.withoutOwnKeys,
      /** (userId) → 这个人的对话此刻会不会发到第三方接入（connect 据此不给日历工具） */
      connectionInUse: llm.connectionInUse,
      /**
       * 模型以外的出站花费（12-13 第 4 步 ②，llm/ledger.mjs meterUsage）：meter({ kind, provider, model, quantity, unit, costUsd?, estimated?, userId?, feature? })
       * kind ∈ stt / tts / transport / carrier / search / browser / image；交给同一个 sink，account 按价目表折成本、只记成本不记点。归属同上。
       */
      meter: llm.meterUsage,
      /**
       * 嵌入的成本行（12-18，运营台 4c；llm/ledger.mjs meterEmbedding）：meterEmbedding({ provider, model, texts, usage?, local?, userId?, feature? })——
       * 一次请求一行（批量也是一行），没回用量按 estimateTokensFromText 估；只记成本不记点。router.embed / embedBatch 自己记；
       * 不经 router 的嵌入端点（记忆引擎的 embedding-providers）调它。归属同上，功能名缺省 memory.embed。
       */
      meterEmbedding: llm.meterEmbedding,
      registerTasks: llm.registerLlmTasks, listTasks: llm.listTasks,
      registerStrictSchema: llm.registerStrictSchema, strictSchemaFor: llm.strictSchemaFor,
      providers: { AnthropicProvider: llm.AnthropicProvider, ClaudeFastProvider: llm.ClaudeFastProvider, OpenAIEnhancedProvider: llm.OpenAIEnhancedProvider, claudeFastLaneEnabled: llm.claudeFastLaneEnabled, createConnectionProvider: llm.createConnectionProvider, createConnectionFetch: llm.createConnectionFetch, ownKeysBypassed: llm.ownKeysBypassed },
      router,
      /** 图像模型（生成 / 编辑）：第一次用到才建；没配就按旧树「没配图像模型」抛 */
      get image() { return (_image ??= llm.createImageProvider({})); },
      IMAGE_COST_USD: llm.IMAGE_COST_USD,
      /** GET /v1/llm/status（auth public）：组合根挂；路由器在第一次请求时才建 */
      createRoutes: () => llm.createLlmRoutes({ sendJson: http.sendJson, corsHeaders: http.corsHeaders, llmRouter: { getStatus: () => router().getStatus() } }),
    },
    events: {
      emit: events.emit, on: events.on, off: events.off,
      jobChanged: events.jobChanged, activityHappened: events.activityHappened, noticeChanged: events.noticeChanged,
      LIVE_EVENTS: events.LIVE_EVENTS, assertLiveEventPayload: events.assertLiveEventPayload,
    },
    jobs: {
      enqueue: (name, payload = {}, opts = {}) => jobs.enqueueJob({ type: name, user_id: opts.userId ?? payload.user_id ?? null, source_id: opts.sourceId ?? null, priority: opts.priority ?? 0, payload }),
      get: jobs.getJob, defer: jobs.deferJob, getQueuePosition: jobs.getQueuePosition, cancelBySource: jobs.cancelJobsBySource, registerHandler: jobs.registerJobHandler, init: jobs.initJobQueue,
      boss: { getBoss: jobs.getBoss, getQueueMode: jobs.getQueueMode, scheduleRecurring: jobs.scheduleRecurring, work: jobs.work, sendOnce: jobs.sendOnce, stopBoss: jobs.stopBoss },
      recurring: { create: jobs.createRecurringScheduler, enabled: jobs.schedulerEnabled },
      // 绑定器（第 2 轮）：组合根收齐各模块的 jobs 后调 bind(list)；isBound / bound / ready / stopBound 见 ./jobs/binder.mjs。
      // 第一次用到才建：周期调度器要 node-cron（没有 pg-boss 时）与队列，import 期不碰它们
      bind: (list) => jobBinder().bind(list),
      isBound: (name) => (binder ? binder.isBound(name) : false),
      bound: () => (binder ? binder.list() : []),
      ready: () => (binder ? binder.ready() : Promise.resolve()),
      stopBound: () => { binder?.stop(); },
    },
    http: {
      sendJson: http.sendJson, sendText: http.sendText, sendInternalError: http.sendInternalError, sendVaultLocked: http.sendVaultLocked, corsHeaders: http.corsHeaders,
      sendError: (res, status, code, message, headers) => http.sendJson(res, status, { error: code, ...(message ? { message } : {}) }, headers),
      readBody: http.readJsonBody, readJsonBody: http.readJsonBody, readFormOrJsonBody: http.readFormOrJsonBody, readBodyBuffer: http.readBodyBuffer, readBodyToTempFile: http.readBodyToTempFile,
      sse: { begin: http.beginSSE, send: http.sendSSE, active: http.activeSseConns },
      createRouter: http.createRouter, createRouteContext: http.createRouteContext, announceWrite: http.announceWrite,
      /** 出网（写死的第三方 API，如 Cloudflare for SaaS；**不是**用户给的地址——那条走 platform 的防 SSRF 读网）。测试可在假内核上换掉 */
      fetch: (url, init) => globalThis.fetch(url, init),
      clientIp: http.clientIp, clientKind: http.clientKind,
      // 语音路由的限流闸（chat 的 /v1/voice/* 与 tts）：rate-limit 里本来就有，11-03 chat 车道点名挂到门面上
      ttsAllow: http.ttsAllow, voiceTranscribeAllow: http.voiceTranscribeAllow,
      personaRateAllow: http.personaRateAllow,   // 分身公开路由的限流闸（avatar 第 3 批点名：不挂上来多进程会各一张表）
      // account 的登录路由要的三个桶（小组件令牌、手表配对码、手表轮询）
      widgetTokenRateAllow: http.widgetTokenRateAllow, watchCodeRateAllow: http.watchCodeRateAllow, watchPollRateAllow: http.watchPollRateAllow,
      emailCodeRateAllow: http.emailCodeRateAllow, // 验证码发信桶（avatar page 批 / memory 收信：不挂上来多进程各一张表；分身门口另有兜底桶）
      // 上传件（avatar 第 2 批之二点名的口）：公开上传件存 → 回 /public/v1/uploads/<名>
      sniffImageExt: http.sniffImageExt, uploadMimeOf: http.uploadMimeOf, uploadResponseHeaders: http.uploadResponseHeaders, UPLOADS_DIR: http.UPLOADS_DIR, RAW_PAGE_CSP: http.RAW_PAGE_CSP,
      async savePublicUpload(buf, { name, ownerId = null } = {}) {
        if (!name || /[/\\]/.test(name)) throw new Error('savePublicUpload: name must be a single segment');
        await writeUploadBlob(name, buf, { contentType: http.uploadMimeOf(name), ownerId });
        return `/public/v1/uploads/${name}`;
      },
      async readPublicUpload(name, opts) { try { return await readUploadBuffer(name, opts); } catch (e) { if (e?.code === 'ENOENT') return null; throw e; } },
      deletePublicUpload: (name) => deleteUploadBlob(name),
      // 回发一个上传件（11-10 认领：avatar 第 5 批 / chat file-shares 点名）：调用方先把过关（签名 / 分享链接），这里只管头与流。
      // 路由 GET /public/v1/uploads/:file 由 createUploadRoutes() 给，组合根挂；html 直开的壳页归 skills，它装载时 registerPageWrap。
      serveUpload,
      createUploadRoutes: () => http.createUploadRoutes({
        sendJson: http.sendJson, corsHeaders: http.corsHeaders, serveUpload,
        isPrivateUploadName: platform.isPrivateUploadName, verifyUploadSignature: platform.verifyUploadSignature,
      }),
      registerPageWrap: http.registerPageWrap,
    },
    notify: {
      /** 建一条通知（进收件箱、走投递决策）：kind 是旧 category / type 的合体，payload 可带 conversation_id / line（契约见 notification.service） */
      send(userId, kind, payload = {}) {
        const { title, body, category, type, ...rest } = payload || {};
        return notifyMod.notify(userId, { category: category || kind, type: type || kind, title: title || kind, body, ...rest });
      },
      /** 这一类通知此刻推不推得出去（开关、设备、静默时段、每天几条、没人理就降频）：只问，不建通知 */
      pushable: (userId, category, now = new Date()) => pushMod.decidePush(userId, { category, payload: {} }, { now }).action === 'send',
      lastPushedAt: (userId, category) => store.Store().lastPushedAtInCategory?.(userId, category) ?? null,
      markNotificationReadByDedupKey: (userId, dedupKey) => store.Store().markNotificationReadByDedupKey?.(userId, dedupKey) ?? null,
      /** 读一页（整行；filter：all | unread | handled | snoozed）、标已读、记下忽略或稍后：chat 的「等你确认」和简报用（12-24） */
      listNotifications: (userId, opts) => store.Store().listNotifications?.(userId, opts) ?? { items: [], next_cursor: null, unread_count: 0 },
      markNotificationRead: (userId, id) => store.Store().markNotificationRead?.(userId, id) ?? null,
      updateNotificationFeedback: (userId, id, patch) => store.Store().updateNotificationFeedback?.(userId, id, patch) ?? null,
      notify: notifyMod.notify, serializeNotification: notifyMod.serializeNotification, resolveLang: notifyMod.resolveLang,
      /** 工单取证（ops）：某人最近的通知（整行，调用方只取元数据）；旧 store.listNotifications(userId, { limit }).items */
      listFor(userId, { limit = 20 } = {}) { return store.Store().listNotifications?.(userId, { limit })?.items ?? []; },
      /** 工单取证（ops）：某人的全部推送设备（含已停用、不含 credentials）；旧 listAllPushDevices 按人筛 */
      devicesOf(userId) { return store.Store().listPushDevicesOf?.(userId) ?? []; },
      /** 图标上的数由谁给（12-24）：chat 装起来时把「等你确认」的数递进来，只给登记时说了要它的设备用 */
      setBadgeSource: pushMod.setBadgeSource,
      createNotificationsRoutes: notifyMod.createNotificationsRoutes, createPushRoutes: notifyMod.createPushRoutes,
    },
    comms: {
      /** 交易邮件：模板名 = 旧 email.service 的 send* 函数名去掉 send 前缀（EmailCode、PasswordReset、SecurityAlert…），参数原样 */
      email(to, template, ...args) {
        const fn = comms[`send${template}`];
        if (typeof fn !== 'function') throw new Error(`comms.email: unknown template "${template}"`);
        return fn(to, ...args);
      },
      templates: Object.fromEntries(Object.entries(comms).filter(([k, v]) => k.startsWith('send') && typeof v === 'function')),
      // 一键退订的令牌验签（account 的 /v1/email/unsubscribe 用；纯验签，回 userId 或 null）
      verifyUnsubscribeToken: comms.verifyUnsubscribeToken,
      sms: { available: comms.isSmsAvailable, provider: comms.smsProviderName, start: comms.startVerification, check: comms.checkVerification },
    },
    vault: vaultProxy(),
    identity: {
      ...identity,
      // 会话守卫（旧 server.mjs：createAuthGuards({ store, jwtSecret, touchUser })）：有 jwtSecret 才装；公开路由靠 optionalUserId 认出登录的人，
      // 多进程下由这里统一造一份而不是各模块自己造（avatar 第 3 批点名）。touchUser 经 identity.bind 由 account 接进来，之前是空操作。
      ...(guards ? { requireUser: guards.requireUser, requireUserOrPatScope: guards.requireUserOrPatScope, optionalUserId: guards.optionalUserId } : {}),
      touchUser: () => {},
      /** 会话工具（见上）：{ sanitizeUser, normClient, issueSession, startSession, sendSocialSession, sendAuthIdentities, linkIdentity, security } | null */
      get session() { return sessionHelpers(); },
      /** 这个邮箱（或不带邮箱＝一般情况）注册要不要邀请码 */
      inviteRequired,
      // 二次验证（sovereignty 的保险箱看值 / 改值点名）：没配 jwtSecret 时这两个键不存在，调用方按「没验过」处理
      ...(jwtSecret ? {
        requireStepUp: (...args) => sessionHelpers().security.requireStepUp(...args),
        checkStepUp: (...args) => sessionHelpers().security.checkStepUp(...args),
      } : {}),
      /** RouteContext 把鉴权结果挂在 req.user；没有就 null */
      userOf: (req) => req?.user ?? null,
      // 12-04 账号封禁（ACCOUNT_BAN_AND_APPEAL_2026-12 §5）：会话守卫之外自己认令牌的入口（/mcp、OAuth 换令牌、A2A、浏览器代理设备通道）
      // 与对外内容（公开分身、分享链接）按这一口判。读的是守卫读的同一张 users 行；封着回 { until, reason }（until null＝永久），没封 / 没这个人回 null
      banOf: (userId) => {
        if (!userId) return null;
        try { const u = store.Store().getUserById?.(String(userId)); return identity.isBanned(u) ? identity.banPublicView(u) : null; }
        catch { return null; }
      },
      // 邮箱验证码门面（avatar page 批 / memory 收信点名）：落在 store.email_codes，与旧 createEmailCode 同表同算法
      emailCodes: createEmailCodes({ mutate: (fn) => store.Store().mutate(fn) }),
      // 安全事件门面（memory 的导出与收信要记 data_exported 一类事件；11-10 account 切片落地后补）：表归 account 的切片（addSecurityEvent），
      // 切片没装上时这个键不存在——memory 认得出「没有门面」，退回它自己的进程内记录，而不是把事件交给一个会丢的空实现
      get securityEvents() {
        try { const st = store.Store(); return typeof st.addSecurityEvent === 'function' ? { add: (row) => st.addSecurityEvent(row) } : undefined; }
        catch { return undefined; }
      },
      // 删号序列 eraseAccount(userId) → { removed, residue, modules }：缺省**没有这个键**（account 的注销路由据此回 503，一个字不动）；
      // 组合根收齐各模块的 wipe 之后用 identity.bind 接进来
      // 下面三件要读账号数据（档位 / 语言 / 时区）：缺省只给兜底，组合根用 identity.bind 从 account 契约接进来
      tierOf: () => 'free', langOf: () => 'en', tzOf: () => 'UTC',
      bind(impl = {}) { for (const k of ['tierOf', 'langOf', 'tzOf', 'exists', 'users', 'touchUser', 'onAccountCreated', 'eraseAccount']) if (impl[k] !== undefined) kernel.identity[k] = impl[k]; return kernel.identity; },
    },
    platform: {
      ...platform,
      flags: { isEnabled: platform.isEnabled, getAllFlags: platform.getAllFlags },
      metrics: Metrics,
      clock: { now: () => clockNow(), iso: () => new Date(clockNow()).toISOString() },
      rng: Math.random,
      randomId: () => globalThis.crypto.randomUUID(),
      findSensitiveSpans: platform.findSensitiveSpans, isObjectStoreConfigured: platform.isObjectStoreConfigured,
      getCloudHook: platform.getCloudHook, registerCloudHook: platform.registerCloudHook, logSnippet: platform.logSnippet,
    },
    log: childLog({}),
    db: { getPool: db.getPool },
    config,
  };
  for (const k of KERNEL_KEYS) if (!(k in kernel)) throw new Error(`createKernel: missing ${k}`);
  return kernel;
}
