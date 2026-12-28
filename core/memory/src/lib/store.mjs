// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (c) 2026 GEDO PTE. LTD.
/** @memory-adapter kernel — 旧树：（内核 store 子模块）Store() 给引擎一个惰性对象，旧的 72 个方法按 scripts/cuts.mjs STORE_METHOD_OWNER 分去四处——切片 32 个转 host.kernel.store（store.slice.mjs 的 methods(s)），端口 33 个转 host.ports.*（参数顺序在这里改），事件 3 个改发 memory.capture_decided / memory.capture_undone，内核 4 个先找 host.kernel 的门面、没有就在引擎进程内记；另有引擎在调、cuts.mjs 漏登记的 7 个（listAllUsers 等）按提议的端口方法接、没有就退化；回合后处理（旧 conversation.service _postProcessTurn）搬进来后多要的 3 个：findActiveTaskByTitle / findDuplicateGoal 转 context 端口、touchEntity 归切片；SESSION_POLICIES 原样；withStoreBatch 经 host.kernel.store.tx 同步跑、抛错再撤回批内新建的候选；flushStore 等内核落库。*/
/*
 * 每个方法第一次被调到时才找宿主（引擎文件在模块顶层写 `const store = Store()`）；门面按 host.kernel 缓存一份。
 *
 * 与旧树不同、调用方看得见的地方（都写在各方法上）：
 *   · createTasks 不再当场建待办：预留一个 id 原样返回（引擎拿 [0].id 记到候选的 task_id 上），等这条 todo 候选
 *     被 updateCapture 定案（confirmed / saved）时发 memory.capture_decided，tasks 订阅后读候选、按这个 id 建。
 *     所以紧跟着的 getTask 读不到它（旧树读得到），引擎里那一段「给外来待办补 origin」因此跳过——来源（capture.gate）
 *     留在候选上，tasks 建待办时自己带上。
 *   · deleteTask 改发 memory.capture_undone（按 task_id 反查是哪几条候选）；updateTask 不发事件（见方法上）。
 *   · deleteEntity 删卡后发 memory.entity_deleted；mergeEntities 并卡后发 memory.entity_merged（记录回链归 records、relationships 同 id 行归 avatar），
 *     旧方法是 async（PG 记录回链要等），这里同样回 Promise。
 *   · 端口没有旧方法那份返回值的（patchSettings / recordOutboundAction / attachAuditRefs 返回 void），按下面各方法的注释补齐或照实返回。
 *   · listAllUsers / listNeedsCatchup / getConversation / listConversations / findDuplicateRecord / createRecord / createEmailCode
 *     不在 STORE_METHOD_OWNER 里（audit 的正则看不见 `?.(` 与 `libStore.`），但引擎在调：按提议的端口方法接，见各方法。
 */
import nodeCrypto from 'node:crypto';
import { kernel, port, hasPort, plugins, emit, isBound, lazyObject } from '../_host/binding.mjs';
import { followMergedPerson, keepDeletedPerson } from './share-scope.mjs';

/** 外部会话的三种处理策略（旧 store.mjs:1425，原样）。 */
export const SESSION_POLICIES = Object.freeze(['off', 'candidates', 'as_own']);

/** 归切片的 45 个（store.slice.mjs methods(s)；touchEntity 随回合后处理、并卡 / 邀请 / PCP 种卡 / 情节连带候选四个随 me 域路由、记录取代候选随搬来的旧测试、导入候选兜底过期随定时任务、记忆条目列表与流程规则三件随上层点名的契约操作加）。 */
const SLICE_METHODS = Object.freeze([
  'listCaptures', 'createCapture', 'updateCapture', 'countCaptures', 'listCapturesOfTurn',
  'findDuplicateCapture', 'getCapture', 'touchCapture', 'deleteCapturesBySource', 'deleteCapturesByConversation',
  'listEntities', 'matchEntityByName', 'setEntityAiSummary', 'upsertEntity', 'upsertEntityFact', 'getEntity', 'deleteEntity',
  'listKeptPeople', 'releaseKeptPerson', 'listCardsAndKept',
  'touchEntity', 'mergeEntities', 'generateInviteToken', 'seedRelationshipsFromPcp', 'markCapturesForEpisode', 'scrubDeletedCaptures', 'supersedeCapturesByRecord', 'expireImportCaptures',
  'listMemoryItems', 'listProceduralRules', 'createProceduralRule', 'updateProceduralRule', 'findPersonByInviteToken',
  'deleteMemoryItem', 'searchMemory', 'updateMemoryItem', 'createMemoryItem',
  'recordECS', 'getECSHistory', 'getImportJob',
  'addSessionBatch', 'updateSessionBatch', 'getSessionBatch', 'listUnfinishedSessionBatches',
  'getSessionBatchById', 'countSessionTurns', 'deleteSessionBatchesByConversation',
  'getTreeSnapshot',
]);

const DAY_MS = 86_400_000;
const nowIso = () => new Date().toISOString();
const randomId = () => nodeCrypto.randomUUID();
/** 端口实现可能是同步也可能回 Promise：两种都接（引擎里会 await 的那几个本来就是 async）。 */
const after = (v, fn) => (v && typeof v.then === 'function' ? v.then(fn) : fn(v));

// ── 批写（旧 store.mjs:1006 withStoreBatch）────────────────────────────────────
// 旧的批写是「一批只落一次盘、抛错整批不落」。这里经内核句柄的 s.tx 跑（core/kernel/store/engine.mjs：tx＝同一套同步批写，
// 一批只落一次、抛错整批不落）；句柄没有 tx、或 tx 把 fn 推迟到以后才跑（不能当同步批写用）时，fn 在这里直接跑，
// 每次写各自提交。两种情况下「抛错不落」都对批内**新建的候选**再兑现一次（引擎唯一的批写调用方 source-pipeline 的
// stageMapMemories 批里只调 createCapture；回合后处理的批里还有 createMemoryItem）：抛错时把它们删回去——内核已经整批丢掉时这一步什么都删不到，无害。
// 批可以嵌套；内层成功的并进外层，外层抛错一并撤。
const batchStack = [];

export function withStoreBatch(fn) {
  const journal = [];
  batchStack.push(journal);
  let result;
  let failure = null;
  const body = () => {
    try {
      result = fn();
      if (result && typeof result.then === 'function') {
        throw new Error('[store] withStoreBatch 的 fn 必须是同步函数（跨 await 持有批写状态会覆盖并发写入）');
      }
    } catch (err) {
      failure = { err };
      throw err;
    }
    return result;
  };
  try {
    runInKernelTx(body);
    if (failure) throw failure.err;
  } catch (err) {
    batchStack.pop();
    rollback(journal);
    throw err;
  }
  batchStack.pop();
  if (batchStack.length) batchStack[batchStack.length - 1].push(...journal);
  return result;
}

/**
 * 在内核句柄的 tx 里同步跑 body。真内核的 tx 是同步的；测试台假内核的 tx 是 async 包装、但 fn 当场同步跑完（错已记在
 * withStoreBatch 的 failure 里，这里只给它的 Promise 挂个空的 catch，免得成了未处理的 rejection）。
 * tx 没当场跑 fn（推迟到以后）＝不能当同步批写用：作废那一次（它以后再调到时什么都不做），在这里直接跑。
 */
function runInKernelTx(body) {
  const st = isBound() ? kernel()?.store : null;
  if (typeof st?.tx !== 'function') { body(); return; }
  let ran = false;
  let abandoned = false;
  const r = st.tx(() => {
    if (abandoned) return undefined;
    ran = true;
    return body();
  });
  if (r && typeof r.then === 'function') r.then(undefined, () => {});
  if (!ran) { abandoned = true; body(); }
}

function rollback(journal) {
  for (const { k, id, col = 'pendingCaptures' } of journal.reverse()) {
    try { k.store.col(col).remove(id); } catch { /* 删不掉就留着：候选用户还能自己驳回，旧记忆条目与旧树「抛错前写下的」同 */ }
  }
}

/**
 * 旧 store-pg.mjs:853：等落库链排空，回 { pending, lastError }。内核句柄有 flush 就等它；没有（json 后端、假内核，
 * 以及今天的真内核——core/kernel/contract/host.mjs 的 STORE_HANDLE 还没有 flush，提议见交付说明）直接回空账，
 * PG 后端下也就少了这一拍背压。没绑宿主也不抛——它只是一个「让出一拍」的点。
 */
/**
 * 在一个 store 缓存上下文里跑 fn（旧 store.mjs withStoreCache）：经内核门面 host.kernel.store.withStoreCache；
 * 没绑宿主、或门面没有它时直接跑 fn（只是少了缓存，语义不变）。夜间对全体账号的循环用它共用一份整库视图。
 */
export function withStoreCache(fn) {
  const facade = isBound() ? kernel()?.store?.withStoreCache : null;
  return typeof facade === 'function' ? facade(fn) : fn();
}

export async function flushStore() {
  const st = isBound() ? kernel()?.store : null;
  if (typeof st?.flush === 'function') return (await st.flush()) ?? { pending: 0, lastError: null };
  return { pending: 0, lastError: null };
}

// ── Store() ───────────────────────────────────────────────────────────────────

const facades = new WeakMap(); // host.kernel → 门面

export function Store() {
  return lazyObject(() => {
    const k = kernel();
    let f = facades.get(k);
    if (!f) { f = buildFacade(k); facades.set(k, f); }
    return f;
  });
}

// 内核门面不在时，内核那 4 个（+ 发码）在引擎进程内记的那几本账的上限与保留期（旧 store.mjs:55–64）。
const WEBHOOK_EVENT_RETENTION_DAYS = 180;
const WEBHOOK_EVENT_HARD_CAP = 200_000;
const SECURITY_EVENT_RETENTION_DAYS = 365;
const SECURITY_EVENT_HARD_CAP = 500_000;

/** 账号安全事件的合法类型（旧 store.mjs:75，原样）。 */
const SECURITY_EVENT_TYPES = new Set([
  'signup', 'login_failed', 'password_changed', 'email_changed', 'data_exported', 'account_deleted',
  'memory_deleted',
  'login', 'login_locked', 'mfa_failed',
  'phone_bound', 'phone_removed',
  'mfa_enabled', 'mfa_disabled', 'recovery_codes_generated', 'recovery_code_used',
  'session_revoked', 'sessions_revoked_others',
  'identity_linked', 'identity_unlinked',
]);

/** 旧 store.mjs:132：按时间就地裁剪（created_at / received_at 读不出的行留着），再按硬上限截尾。 */
function pruneByAge(rows, retentionDays, hardCap) {
  const cutoff = Date.now() - retentionDays * DAY_MS;
  let write = 0;
  for (let read = 0; read < rows.length; read++) {
    const ts = Date.parse(rows[read]?.created_at ?? rows[read]?.received_at ?? '');
    if (Number.isFinite(ts) && ts < cutoff) continue;
    rows[write++] = rows[read];
  }
  rows.length = write;
  if (rows.length > hardCap) rows.splice(0, rows.length - hardCap);
}

const hashToken = (token) => nodeCrypto.createHash('sha256').update(String(token || ''), 'utf8').digest('hex');
function randomNumericCode(digits = 6) {
  const n = Math.max(4, Math.min(10, Number(digits) || 6));
  return String(nodeCrypto.randomInt(0, 10 ** n)).padStart(n, '0');
}

function buildFacade(k) {
  const st = k.store;
  const slice = (name, args) => {
    const fn = st?.[name];
    if (typeof fn !== 'function') {
      throw new Error(`@gedo/memory: host.kernel.store.${name} is missing — the composition root must mount store.slice.mjs methods(s) on memory's store handle`);
    }
    return fn.apply(st, args);
  };
  const warn = (msg) => { try { k.log?.warn?.(msg); } catch { /* 日志也失败就算了 */ } };
  /** 发事件；宿主拒了（没登记、订阅方抛）只记 warn——这些都是已经落了库之后的通知，不能把写入本身判失败。 */
  const emitSafe = (name, payload) => {
    try { emit(name, payload); return true; } catch (e) { warn(`[store] event ${name} not sent: ${e?.message || e}`); return false; }
  };

  const f = {};
  for (const name of SLICE_METHODS) f[name] = (...args) => slice(name, args);

  // ═══ 切片方法里要多做一步的 ═══

  /** 批写里新建的候选记进批的账，批抛错时删回去（见 withStoreBatch）。是不是新建的，按切片自己的判重先问一句。 */
  f.createCapture = (userId, opts = {}) => {
    const journal = batchStack.length ? batchStack[batchStack.length - 1] : null;
    const o = opts ?? {};
    const dup = journal
      ? slice('findDuplicateCapture', [userId, { kind: o.kind === undefined ? 'memory' : o.kind, payload: o.payload === undefined ? {} : o.payload }])
      : null;
    const row = slice('createCapture', [userId, opts]);
    if (journal && !dup && row?.id) journal.push({ k, id: row.id });
    return row;
  };

  /** 批写里新建的旧记忆条目（回合后直落那一路，memoryItems）同样记账：批抛错整批不落，这一轮的条目与候选一起删回去。 */
  f.createMemoryItem = (userId, data) => {
    const journal = batchStack.length ? batchStack[batchStack.length - 1] : null;
    const row = slice('createMemoryItem', [userId, data]);
    if (journal && row?.id) journal.push({ k, id: row.id, col: 'memoryItems' });
    return row;
  };

  // createTasks 预留的待办 id → 谁、谁建的（'user' ＝你点了收下，'system' ＝导入自动收下）。
  const reserved = new Map();
  const RESERVED_MAX = 1000;

  /**
   * 写候选（切片）之后：如果这一笔把一条 todo 候选定了案（confirmed / saved），而它的 task_id 是 createTasks 刚预留的，
   * 就发 memory.capture_decided——tasks 订阅它，按候选（payload 的标题、到期日，gate 的来源）建那条待办，id 用预留的这个。
   */
  f.updateCapture = (userId, id, patch = {}) => {
    const row = slice('updateCapture', [userId, id, patch]);
    const taskId = patch && typeof patch === 'object' ? patch.task_id : null;
    const r = taskId ? reserved.get(taskId) : null;
    if (row && r && r.userId === userId && row.kind === 'task' && (row.status === 'confirmed' || row.status === 'saved')) {
      reserved.delete(taskId);
      emitSafe('memory.capture_decided', {
        user_id: userId, capture_id: row.id, kind: 'task', decision: row.status, episode_ids: [], auto: r.created_via === 'system',
      });
    }
    return row;
  };

  /** 「不给这些人」的名单各在各家的表里（插件点 peopleLists）：把 change 交给每一家过一遍。 */
  const rewritePeopleLists = (userId, change) => { for (const p of plugins('peopleLists')) p.rewrite(userId, change); };

  /**
   * 卡删了以后：旧方法同一次写里还删了 relationships 的同 id 旧行与挂在这张卡上的熟人边（connections，owner_id = 主人、
   * card_id = 卡），两张都是 avatar 的表 → 发 memory.entity_deleted { user_id, entity_id }，avatar 订阅后自己删。
   * 旧方法不管卡在不在都删那两张表，所以这里也是有 id 就发。
   * 「不给这些人」的名单同一批写里跟着改：名字留下，卡没了照样不给。
   */
  f.deleteEntity = (userId, id) => {
    const removed = withStoreBatch(() => {
      const card = slice('getEntity', [userId, id]);
      if (card) rewritePeopleLists(userId, (row, field) => keepDeletedPerson(row, card, field));
      return slice('deleteEntity', [userId, id]);
    });
    if (id) emitSafe('memory.entity_deleted', { user_id: userId, entity_id: id });
    return removed;
  };

  /**
   * 旧 store.mjs:8823（async）：切片并完卡，发 memory.entity_merged 让 records 改记录的 links.entity_id、avatar 删 relationships 的同 id 行。
   * 「不给这些人」的名单同一批写里跟到并进去的那张上。
   */
  f.mergeEntities = async (userId, sourceId, targetId) => {
    const merged = withStoreBatch(() => {
      const [source, target] = [sourceId, targetId].map((id) => structuredClone(slice('getEntity', [userId, id])));
      const card = slice('mergeEntities', [userId, sourceId, targetId]);
      if (card) rewritePeopleLists(userId, (row, field) => followMergedPerson(row, { source, target, merged: card }, field));
      return card;
    });
    if (merged) emitSafe('memory.entity_merged', { user_id: userId, source_id: sourceId, target_id: targetId });
    return merged;
  };

  /**
   * 认知树兜底快照：记忆这一半在切片里算，目标与待办经 context 端口取来交给它。它是 tree/snapshot 路由出错时的兜底
   *（domains/tree/routes.mjs 的 catch 里同步调、直接展开），所以端口不在、抛错、回的不是数组（含 Promise）一律当没有，绝不抛。
   */
  f.getTreeSnapshot = (userId) => {
    const ctx = hasPort('context') ? port('context') : null;
    const read = (what, fn) => {
      if (!ctx) return [];
      try {
        const v = fn();
        if (v && typeof v.then === 'function') { v.then(undefined, () => {}); warn(`[store] context.${what} answered asynchronously; tree snapshot uses []`); return []; }
        return Array.isArray(v) ? v : [];
      } catch (e) { warn(`[store] context.${what} failed for tree snapshot: ${e?.message || e}`); return []; }
    };
    const goals = read('goals', () => ctx.goals(userId, {}));
    const tasks = read('tasks', () => ctx.tasks(userId, { limit: Infinity }));
    return slice('getTreeSnapshot', [userId, { goals, tasks }]);
  };

  // ═══ 账号（identity / users / quota）═══

  f.getSettings = (userId) => port('identity').settings(userId);
  f.getSettingsRow = (userId) => port('identity').settingsRow(userId);
  /** 旧的返回写后的那一行：端口的 patchSettings 回 void，写完再读一次 settingsRow。行的身份四键照旧不认。 */
  f.updateSettings = (userId, data) => {
    const { id: _id, user_id: _userId, created_at: _createdAt, updated_at: _updatedAt, ...patch } = data || {};
    const identity = port('identity');
    return after(identity.patchSettings(userId, patch), () => identity.settingsRow(userId));
  };
  f.getUserById = (userId) => port('identity').user(userId);
  f.setNeedsCatchup = (userIds, value = true) => port('users').setNeedsCatchup(userIds, value);
  f.listUsageEvents = (userId, opts = {}) => port('quota').usageEvents(userId, opts);

  // ═══ 同步连接（syncConnections）═══

  f.listSyncConnections = (userId, opts = {}) => port('syncConnections').list(userId, opts);
  f.getSyncConnection = (userId, id) => port('syncConnections').get(userId, id);
  f.createSyncConnection = (userId, fields = {}) => port('syncConnections').create(userId, fields);
  f.updateSyncConnection = (userId, id, patch = {}) => port('syncConnections').update(userId, id, patch);
  /**
   * 收件地址的本地段 → 那条连接（跨用户）。旧的返回整行，引擎接着读 row.id / row.user_id / row.inbound；
   * 端口的 findInboundAddress 回 { user_id, connection_id }，这里再经 get 取整行（端口直接给了整行就原样用）。
   */
  f.findSyncConnectionByInboundLocal = (local) => {
    const key = String(local || '').trim().toLowerCase();
    if (!key) return null;
    const sc = port('syncConnections');
    return after(sc.findInboundAddress(key), (hit) => {
      if (!hit) return null;
      if (hit.id) return hit;
      return hit.user_id && hit.connection_id ? sc.get(hit.user_id, hit.connection_id) : null;
    });
  };

  // ═══ 主体与连接（principal）═══

  f.getConnectionShare = (userId, sourceKey) => port('principal').share(userId, sourceKey);
  f.listPats = (userId) => port('principal').listPats(userId);
  f.touchPat = (id) => port('principal').touchPat(id);
  /** 旧 (userId, fields) → 端口 audit(entry)：user_id 并进 entry。回审计行 id。 */
  f.addPatAudit = (userId, entry) => port('principal').audit({ ...(entry || {}), user_id: userId });
  /**
   * 旧 (userId, auditId, refs) → 端口 attachAuditRefs(auditId, refs)。前置判断与截断照旧（最多 20 个、每个 64 字）；
   * userId 作第三个参数带过去（端口按它核对这一行是不是这个人的——提议见交付说明）。端口回 void 就算成功（旧的找不到行回 false）。
   */
  f.attachPatAuditRefs = (userId, auditId, refs = []) => {
    if (!auditId || !Array.isArray(refs) || !refs.length) return false;
    const r = port('principal').attachAuditRefs(auditId, refs.slice(0, 20).map((x) => String(x).slice(0, 64)), userId);
    return after(r, (v) => v !== false);
  };
  f.listOAuthConnections = (userId) => port('principal').listOAuthConnections(userId);

  // ═══ 任务、目标、记录、打卡（context，只读投影）═══

  f.listGoals = (userId) => port('context').goals(userId, {});
  f.listAllTasks = (userId, opts = {}) => port('context').tasks(userId, opts);
  f.listTodayTasks = (userId) => port('context').todayTasks(userId, {});
  f.getTask = (userId, taskId) => port('context').task(userId, taskId);
  f.findActiveTaskByTitle = (userId, title, opts = {}) => port('context').findActiveTask(userId, title, opts);
  f.findDuplicateGoal = (userId, title) => port('context').findDuplicateGoal(userId, title);
  f.listCheckIns = (userId, opts = {}) => port('context').checkIns(userId, opts);
  f.getRecord = (userId, id) => port('context').record(userId, id);
  f.listRecords = (userId, opts = {}) => port('context').records(userId, opts);
  /**
   * 旧的收 { includeArchived = true }、回按 created_at 升序的数组；端口今天只收 userId——opts 照样带过去，
   * includeArchived:false 时这里再筛一遍（!archived），顺序这里再排一遍（lookup-index 取前几个，顺序会变成看到哪几个）。
   */
  f.listRecordTypes = (userId, opts = {}) => {
    const includeArchived = opts?.includeArchived !== false;
    return after(port('context').recordTypes(userId, opts), (rows) => (Array.isArray(rows) ? rows : [])
      .filter((t) => includeArchived || !t?.archived)
      .sort((a, b) => String(a?.created_at || '').localeCompare(String(b?.created_at || ''))));
  };
  /** 出站账本记一行。旧的回那一行；端口回 void——引擎唯一的调用方（收信）不读返回值。参数原样交给 tasks（摘要 summarizeArgs 归账本主人做）。 */
  f.recordOutboundAction = (userId, entry = {}) => port('context').recordOutboundAction(userId, entry);

  // ═══ 外部会话（conversations）═══

  // 会话 id → 主人：旧 getConversationMessages(conversationId) 不带人，端口的 messages 要。凡是经这里查到 / 建出的外部会话都记一笔，
  // 引擎读消息之前总是先经 getExternalSession / listExternalSessions / upsertExternalSession 拿到会话（见各调用方）。
  const owners = new Map();
  const OWNERS_MAX = 5000;
  const remember = (rows) => {
    for (const c of rows || []) {
      if (!c?.id || !c.user_id) continue;
      owners.delete(c.id);
      owners.set(c.id, c.user_id);
      if (owners.size > OWNERS_MAX) owners.delete(owners.keys().next().value);
    }
    return rows;
  };

  /**
   * 旧 (userId, conversationId)；端口的 get 收 (userId, sourceKey, sessionId)，按内部 id 查不了——经 list(userId) 找这个 id。
   * 只回这个人的外部会话（端口的 list 只给外部会话）。
   */
  f.getExternalSession = (userId, conversationId) => {
    if (!conversationId) return null;
    return after(port('conversations').list(userId, {}), (rows) => {
      const c = (rows || []).find((x) => x?.id === conversationId && (!x.user_id || x.user_id === userId)) || null;
      if (c) remember([{ ...c, user_id: c.user_id || userId }]);
      return c ? { ...c } : null; // 旧的回拷贝
    });
  };
  /**
   * 旧 (userId, { sourceKey = null })：只回这个人的、按连接筛、最近有事的在前，行是拷贝。端口收了 opts，但这里照旧再筛、再排一遍——
   * 调用方（mcp/memory-reads、session-ingest）接着按对方的会话号 find，连接筛漏了就会读到**另一条连接**的同号会话。
   * 行上没有 source_key 的（端口没给这个字段）只能信端口。
   */
  f.listExternalSessions = (userId, opts = {}) => {
    const sourceKey = opts?.sourceKey ?? null;
    return after(port('conversations').list(userId, opts ?? {}), (rows) => {
      const mine = (Array.isArray(rows) ? rows : [])
        .filter((c) => c && (!c.user_id || c.user_id === userId) && (!sourceKey || c.source_key === undefined || c.source_key === sourceKey))
        .sort((a, b) => String(b.last_event_at || b.updated_at || '').localeCompare(String(a.last_event_at || a.updated_at || '')));
      remember(mine.map((c) => ({ ...c, user_id: c.user_id || userId })));
      return mine.map((c) => ({ ...c })); // 旧的回拷贝
    });
  };
  /** 旧的缺省值与必填校验照旧；回会话行（旧的带 _created，端口给什么回什么）。 */
  f.upsertExternalSession = (userId, { sourceKey, sessionId, label = null, host = null, title = null, policy = 'candidates' } = {}) => {
    if (!userId || !sourceKey || !sessionId) throw new Error('upsertExternalSession: userId, sourceKey and sessionId are required');
    return after(port('conversations').upsert(userId, { sourceKey, sessionId, label, host, title, policy }), (conv) => {
      if (conv) remember([{ ...conv, user_id: conv.user_id || userId }]);
      return conv;
    });
  };
  /**
   * 旧 (conversationId, userId, rows) → { added, deduped }：消息级幂等（已有的 id、没 id 的都算 deduped），
   * 行形状照旧（role 只认 user / assistant、metadata.external = true、缺 created_at 补现在）。端口的 append 回 { appended }，
   * 给不出引擎要的 added 行，所以判重与整形在这里做：先经 messages 读已有 id，只把新的交给 append。
   * 会话不是这个人的外部会话 → 抛（旧树同）。会话行的 last_event_at / updated_at 由端口的 append 维护。
   */
  f.appendExternalMessages = (conversationId, userId, rows = []) => {
    const conv = port('conversations');
    const session = f.getExternalSession(userId, conversationId);
    if (!session || typeof session.then === 'function') {
      if (!session) throw new Error('appendExternalMessages: unknown external session');
      throw new Error('appendExternalMessages: conversations port must answer synchronously');
    }
    const have = new Set((conv.messages(userId, conversationId, {}) || []).map((m) => m?.id));
    const added = [];
    let deduped = 0;
    for (const r of rows) {
      if (!r?.id || have.has(r.id)) { deduped += 1; continue; }
      have.add(r.id);
      added.push({
        id: r.id, conversation_id: conversationId, user_id: userId,
        role: r.role === 'user' ? 'user' : 'assistant',
        content: String(r.content ?? ''),
        metadata: { ...(r.metadata || {}), external: true },
        created_at: r.created_at || nowIso(),
      });
    }
    if (added.length) conv.append(userId, conversationId, added.map((m) => ({ ...m })));
    return { added: added.map((m) => ({ ...m })), deduped };
  };
  /** 旧 (conversationId)，不带人：主人从上面记的那张表里找；找不到给 null（端口按会话 id 自己认——提议见交付说明）。 */
  f.getConversationMessages = (conversationId) => port('conversations').messages(owners.get(conversationId) ?? null, conversationId, {});
  /** 旧 (conversationId, userId) → 端口 remove(userId, conversationId)：连同复盘游标一起删。 */
  f.deleteConversation = (conversationId, userId) => port('conversations').remove(userId, conversationId);
  /**
   * 复盘游标归 tasks（reviewCursors），端口没有单删游标的方法：conversations.remove 删会话时连游标一起删。
   * 引擎唯一的调用方（session-ingest deleteSession）紧接着就调 deleteConversation，所以这里什么都不做，回 0（旧的回删掉几行）。
   */
  f.deleteReviewCursor = (_userId, _conversationId) => 0;

  // ═══ 候选落地成待办 / 撤销（事件）═══

  /**
   * 旧的当场建待办（同标题的活跃待办直接复用）并回行数组。待办归 tasks，记忆不再写：这里只预留 id、回同形状的行，
   * 待这条 todo 候选被定案时由 updateCapture 发 memory.capture_decided（见上）。去重（复用同名活跃待办）由 tasks 收事件时做。
   */
  f.createTasks = (userId, tasks) => {
    const out = [];
    for (const t of tasks) {
      const row = {
        id: randomId(),
        user_id: userId,
        title: t.title,
        description: t.description || '',
        status: 'todo',
        priority: t.priority || t.energy_level || 'medium',
        energy_level: t.energy_level || 'medium',
        estimated_duration: t.estimated_duration || 30,
        due_date: t.due_date || t.deadline || null,
        scheduled_date: t.scheduled_date || null,
        scheduled_time: t.scheduled_time || null,
        goal_id: t.goal_id || null,
        ...(t.metadata && typeof t.metadata === 'object' ? { metadata: t.metadata } : {}),
        created_via: t.created_via === 'user' ? 'user' : 'system',
        created_at: nowIso(),
        updated_at: nowIso(),
      };
      reserved.set(row.id, { userId, created_via: row.created_via });
      if (reserved.size > RESERVED_MAX) reserved.delete(reserved.keys().next().value);
      out.push(row);
    }
    return out;
  };

  /**
   * cuts.mjs 把它记在 memory.capture_undone 名下，但引擎唯一的调用是收下外来待办之后给它补 metadata.origin / gate——
   * 那不是撤销，发 capture_undone 会把待办删掉。改为不发事件、回 null（旧的找不到待办也回 null）：
   * 那时待办还没建（createTasks 只预留），来源本来就在候选的 gate 上，tasks 收 capture_decided 时自己带上。
   */
  f.updateTask = (_userId, _taskId, _patch) => null;

  /**
   * 撤销收下的 todo：按 task_id 反查是哪几条候选（记忆自己的 pendingCaptures），发 memory.capture_undone，tasks 订阅后删待办。
   * 回「删没删」：有候选指着它就算删了（旧的回待办是否真删掉）。只预留、从没定案的 id 没有待办可删，回 false。
   */
  f.deleteTask = (userId, id) => {
    if (!id) return false;
    reserved.delete(id);
    const captureIds = (st.col('pendingCaptures').all((c) => c.user_id === userId && c.task_id === id) || []).map((c) => c.id);
    if (!captureIds.length) return false;
    emitSafe('memory.capture_undone', { user_id: userId, capture_ids: captureIds, kind: 'task' });
    return true;
  };

  // ═══ 旧 Store() 上有、引擎在调、cuts.mjs 没登记的 ═══
  // audit.mjs 只认 `store.X(`，看不见 `store.X?.(` 与 `libStore.X(`，所以这几个漏在 STORE_METHOD_OWNER 外面。
  // 缺了它们，调用方的 `?.()` 静默得到空（夜间巩固 / 整理 / 卡面总结 / 分享标签一个人都不跑），导出与导入在 try 里跳过。
  // 这里按提议的端口方法接上（交付说明 portChanges）；端口还没有那个方法时退化成「这项能力不在」——与方法不存在时调用方看到的一样，
  // 这几个调用点大多不在 try 里，所以一律不抛（导出 / 导入那三个本来就在 try 里，抛一句点名的错比 "is not a function" 好认）。
  /** 端口方法要同步答（调用方同步用返回值）；回了 Promise 就当没答，记 warn。 */
  const syncRows = (v, what) => {
    if (v && typeof v.then === 'function') { v.then(undefined, () => {}); warn(`[store] ${what} answered asynchronously; treated as empty`); return []; }
    return Array.isArray(v) ? v : [];
  };
  const portFn = (name, method) => {
    if (!hasPort(name)) return null;
    const p = port(name);
    return typeof p[method] === 'function' ? p[method].bind(p) : null;
  };

  /** 旧 store.mjs:7692：全体用户行（夜间任务遍历、卡面总结与分享标签的全量补跑）。提议 users.listAll() → 用户行 { id, … }[]。 */
  f.listAllUsers = () => {
    const fn = portFn('users', 'listAll');
    return fn ? syncRows(fn(), 'users.listAll').filter((u) => u && u.id).map((u) => ({ ...u })) : [];
  };
  /** 旧 store.mjs:7774：被标了 needs_catchup 的用户行（回归补跑）。提议 users.listNeedsCatchup() → 用户行[]。 */
  f.listNeedsCatchup = () => {
    const fn = portFn('users', 'listNeedsCatchup');
    return fn ? syncRows(fn(), 'users.listNeedsCatchup').filter((u) => u && u.id).map((u) => ({ ...u })) : [];
  };
  /**
   * 旧 store.mjs:3170 (conversationId, userId)：任何一段对话（不只外部会话）；userId 给了就只认他的。
   * 提议 conversations.byId(userId, conversationId) → 会话行 | null。端口没有就回 null（procedures 的原话核对因此记 verified:false，与今天同）。
   */
  f.getConversation = (conversationId, userId) => {
    const fn = conversationId ? portFn('conversations', 'byId') : null;
    if (!fn) return null;
    const row = fn(userId ?? null, conversationId);
    if (row && typeof row.then === 'function') { row.then(undefined, () => {}); warn('[store] conversations.byId answered asynchronously; treated as missing'); return null; }
    if (!row || (userId && row.user_id && row.user_id !== userId)) return null;
    remember([{ ...row, user_id: row.user_id || userId }]);
    return { ...row };
  };
  /**
   * 旧 store.mjs:3102 (userId, { archived = false, kind = null, includeExternal = false })：这个人的对话列表（导出用 archived:'all' + includeExternal）。
   * 提议 conversations.listAll(userId, opts) → 会话行[]（旧的形状与筛法）。端口没有就抛（导出在 try 里，记一条 warning 跳过会话那一份）。
   */
  f.listConversations = (userId, opts = {}) => {
    const fn = portFn('conversations', 'listAll');
    if (!fn) throw new Error('@gedo/memory: host.ports.conversations.listAll is not provided — conversation history is unavailable');
    const rows = fn(userId, opts ?? {});
    if (rows && typeof rows.then === 'function') { rows.then(undefined, () => {}); throw new Error('@gedo/memory: host.ports.conversations.listAll must answer synchronously'); }
    const mine = (Array.isArray(rows) ? rows : []).filter((c) => c && (!c.user_id || c.user_id === userId));
    remember(mine.map((c) => ({ ...c, user_id: c.user_id || userId })));
    return mine.map((c) => ({ ...c }));
  };
  /**
   * 旧 store.mjs:6108 / 4983（async）：记忆包导入时按 kind + 标题判重、建记录。记录归 records：
   * 提议 records 插件 service(userId) 加 findDuplicate(kind, title) → record | null 与 create(input) → record。没登记就抛（导入在 try 里逐条记 warning）。
   */
  const recordsService = (userId) => {
    const r = plugins('records');
    return typeof r?.service === 'function' ? r.service(userId) : null;
  };
  f.findDuplicateRecord = async (userId, kind, title) => {
    const svc = recordsService(userId);
    if (typeof svc?.findDuplicate !== 'function') throw new Error('@gedo/memory: records plugin service(userId).findDuplicate is not registered — records cannot be imported');
    return (await svc.findDuplicate(kind, title)) ?? null;
  };
  f.createRecord = async (userId, data) => {
    const svc = recordsService(userId);
    if (typeof svc?.create !== 'function') throw new Error('@gedo/memory: records plugin service(userId).create is not registered — records cannot be imported');
    return svc.create(data);
  };

  // ═══ 内核机制（验证码、webhook 收单、安全事件）═══
  // 先找内核门面（提议：host.kernel.identity.emailCodes { issue, consume }、host.kernel.http.webhookEvents { record, markProcessed }、
  // host.kernel.identity.securityEvents { add }）；没有就在这里记，**只在本进程内**（重启即清）——旧表在 store.json 里，
  // 记忆没有资格把账号 / 计费的表写进自己的文件轨（manifest.fileTracks 里没有它们，封存闸也不认）。
  // 用到它们的只有收信（加发件人验证码、收信回调去重）与记忆导出两条（data_exported 安全事件）。
  const local = { emailCodes: [], webhookEvents: [], securityEvents: [] };
  const codeFacade = () => {
    const c = k.identity?.emailCodes;
    return c && typeof c.issue === 'function' ? c : null;
  };

  /**
   * 发码（旧 store.mjs:4395 createEmailCode；不在 72 个里，但 lib/email-code.mjs 的 issueEmailCode 在内核门面不在时回落到
   * store.createEmailCode——发码与 consumeEmailCode 必须落在同一本账上，所以两头一起在这里）。
   */
  f.createEmailCode = (args) => {
    const facade = codeFacade();
    if (facade) return facade.issue(args);
    const { purpose, email, user_id = null, ttlMs = 10 * 60 * 1000, cooldownMs = 60 * 1000, digits = 6 } = args;
    const addr = String(email || '').trim().toLowerCase();
    const now = Date.now();
    const last = local.emailCodes
      .filter((c) => c.purpose === purpose && c.email === addr)
      .sort((a, b) => new Date(b.created_at) - new Date(a.created_at))[0];
    if (last && cooldownMs > 0) {
      const elapsed = now - new Date(last.created_at).getTime();
      if (elapsed < cooldownMs) return { error: 'cooldown', retry_after: Math.ceil((cooldownMs - elapsed) / 1000) };
    }
    local.emailCodes = local.emailCodes.filter((c) =>
      !(c.purpose === purpose && c.email === addr && !c.consumed_at)
      && new Date(c.expires_at).getTime() > now - 24 * 3600 * 1000);
    const code = randomNumericCode(digits);
    const row = {
      id: randomId(), purpose, email: addr, user_id: user_id || null,
      code_hash: hashToken(code), expires_at: new Date(now + ttlMs).toISOString(),
      attempts: 0, consumed_at: null, created_at: nowIso(),
    };
    local.emailCodes.push(row);
    return { code, row: { ...row } };
  };

  /** 旧 store.mjs:4440：校验并消费（一次性）。错误码 missing_code / invalid_code / expired_code / too_many_attempts。 */
  f.consumeEmailCode = (args) => {
    const facade = codeFacade();
    if (facade) {
      if (typeof facade.consume !== 'function') throw new Error('@gedo/memory: host.kernel.identity.emailCodes.consume is missing (codes were issued by the kernel)');
      return facade.consume(args);
    }
    const { purpose, email, code, maxAttempts = 5 } = args;
    const input = String(code || '').trim();
    if (!input) return { error: 'missing_code' };
    const addr = String(email || '').trim().toLowerCase();
    const row = local.emailCodes.find((c) => c.purpose === purpose && c.email === addr && !c.consumed_at);
    if (!row) return { error: 'invalid_code' };
    if (new Date(row.expires_at).getTime() < Date.now()) return { error: 'expired_code' };
    if ((row.attempts || 0) >= maxAttempts) return { error: 'too_many_attempts' };
    if (row.code_hash !== hashToken(input)) {
      row.attempts = (row.attempts || 0) + 1;
      return { error: row.attempts >= maxAttempts ? 'too_many_attempts' : 'invalid_code' };
    }
    row.consumed_at = nowIso();
    return { ...row };
  };

  /** 旧 store.mjs:10546：回 { row, duplicate }；同 provider + event_id 收过就是 duplicate。 */
  f.recordWebhookEvent = (args) => {
    const facade = k.http?.webhookEvents;
    if (typeof facade?.record === 'function') return facade.record(args);
    const { provider, event_id, type, signature_ok = true, customer_ref = null } = args;
    if (event_id) {
      const dup = local.webhookEvents.find((e) => e.provider === provider && e.event_id === event_id);
      if (dup) return { row: { ...dup }, duplicate: true };
    }
    const row = {
      id: randomId(), provider, event_id: event_id || null, type: type || null,
      received_at: nowIso(), signature_ok: Boolean(signature_ok), customer_ref: customer_ref || null,
      processed: false, result: null, error: null,
    };
    local.webhookEvents.push(row);
    pruneByAge(local.webhookEvents, WEBHOOK_EVENT_RETENTION_DAYS, WEBHOOK_EVENT_HARD_CAP);
    return { row: { ...row }, duplicate: false };
  };

  /** 旧 store.mjs:10570 */
  f.markWebhookEventProcessed = (id, opts = {}) => {
    const facade = k.http?.webhookEvents;
    if (typeof facade?.markProcessed === 'function') return facade.markProcessed(id, opts);
    const { result = null, error = null } = opts || {};
    const row = local.webhookEvents.find((e) => e.id === id);
    if (!row) return null;
    row.processed = true;
    row.result = result;
    row.error = error;
    return { ...row };
  };

  /**
   * 旧 store.mjs:10591：只记事件不记内容；未知类型不抛、出声、回 null。本地记的同时打一行 info 日志（只有类型与 user_id），
   * 进程重启后「导出过自己的数据」这件事至少在日志里查得到。
   */
  f.addSecurityEvent = (args) => {
    const facade = k.identity?.securityEvents;
    if (typeof facade?.add === 'function') return facade.add(args);
    const { user_id = null, email = null, type, ip = null, user_agent = null, detail = null } = args;
    if (!SECURITY_EVENT_TYPES.has(type)) {
      warn(`[security-events] 未知事件类型 ${type}，已丢弃（合法值：${[...SECURITY_EVENT_TYPES].join('/')}）`);
      return null;
    }
    const row = {
      id: randomId(), user_id,
      email_hash: email ? hashToken(String(email).trim().toLowerCase()) : null,
      type, ip: ip || null,
      user_agent: user_agent ? String(user_agent).slice(0, 200) : null,
      detail: detail ?? null,
      created_at: nowIso(),
    };
    local.securityEvents.push(row);
    pruneByAge(local.securityEvents, SECURITY_EVENT_RETENTION_DAYS, SECURITY_EVENT_HARD_CAP);
    try { k.log?.info?.('[security-event]', { type, user_id }); } catch { /* 日志失败不影响 */ }
    return { ...row };
  };

  return f;
}
