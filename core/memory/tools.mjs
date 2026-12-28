// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (c) 2026 GEDO PTE. LTD.
/**
 * 记忆登记进运行时工具表的 9 个对话工具（contract/index.mjs REGISTRATIONS 'runtime.tools'；manifest 的 tools 装载器 → createTools(host)）。
 * 描述与参数表逐字在 ./tools/specs.mjs，执行体逐字在 ./tools/execute.mjs；这里只管「这一轮给不给模型看」和四个登记字段。
 *
 * 为什么是 provider 而不是 9 个静态工具：旧 getAvailableTools 按这一轮的情形摘掉记忆工具，静态登记表达不了——
 *   ① 调用方：通话只借 search_memory 与 capture_memory（旧 call/tools.mjs BORROWED，talk 线同一张表）；
 *      另外 7 个在文字回合与后台工作单里有（工作单走的是同一张 getAvailableTools 表，unattended / background 不摘记忆工具），通话里没有。
 *      scope 只能写一个值，「chat + work、不要 call」写不出来；
 *   ② 无痕对话：旧 MEMORY_TOOLS（1172–1175）里的 8 个整组不进工具表（show_snapshot 不在那张表里，照旧留着）；
 *   ③ FEATURE_ARCHIVE_TOOL（按人）：personal_archive_search 与 get_source_excerpt 随它进退（旧 1122–1124）。
 * 运行时每轮以 provider.list({ ...ctx, scope }) 取表，ctx 里有 userId 与 hints——
 * 无痕看 hints.memory.memoryMode（chat 编排器预取时放进去的；运行时的 ctx 不带 turn.mode，见交付说明），缺省 standard。
 * 列出来的工具：通话也有的两个标 scope 'all'，其余标本轮的 scope（已经按 ①筛过）；运行时照常再按 scope 核一遍。
 * 旧树 unattended 回合不摘这 9 个；写类在无人值守时怎么办由登记的裁决者定（classify 'write'），不在这里。
 */
import { bindHost } from './src/_host/binding.mjs';
import { TOOL_NAMES, TOOL_SPECS } from './tools/specs.mjs';
import { EXECUTORS } from './tools/execute.mjs';

export { TOOL_NAMES, TOOL_SPECS };

const ALL = Object.freeze(['chat', 'call', 'work']);
const CHAT_WORK = Object.freeze(['chat', 'work']);

/**
 * 每个工具的四个登记字段，出处都是旧树的表：
 *   scopes    在哪些调用方露出（见文件头 ①）
 *   classify  读 / 写：写记忆、往待确认里放候选的都算 write
 *   parallel  旧 PARALLEL_SAFE_TOOLS（1286–1291）：search_memory · personal_archive_search · get_source_excerpt
 *   untrusted 旧 UNTRUSTED_RESULT_TOOLS（1259–1276）：personal_archive_search · get_source_excerpt（用户上传的原文是站外内容）
 *   temporary 无痕对话里也给（旧 MEMORY_TOOLS 之外的只有 show_snapshot）
 *   archive   随 FEATURE_ARCHIVE_TOOL 进退
 *   scrubArgs 入参先擦证件号 / 卡号 / 口令再执行（运行时契约的 scrubArgs；12-06）：往记忆里存东西的两件
 */
export const TOOL_POLICY = Object.freeze({
  capture_memory: Object.freeze({ scopes: ALL, classify: 'write', scrubArgs: true }),
  personal_archive_search: Object.freeze({ scopes: CHAT_WORK, classify: 'read', parallel: true, untrusted: true, archive: true }),
  get_source_excerpt: Object.freeze({ scopes: CHAT_WORK, classify: 'read', parallel: true, untrusted: true, archive: true }),
  search_memory: Object.freeze({ scopes: ALL, classify: 'read', parallel: true }),
  forget_memory: Object.freeze({ scopes: CHAT_WORK, classify: 'write' }),
  show_snapshot: Object.freeze({ scopes: CHAT_WORK, classify: 'read', temporary: true }),
  suggest_preference: Object.freeze({ scopes: CHAT_WORK, classify: 'write', scrubArgs: true }),
  suggest_procedure: Object.freeze({ scopes: CHAT_WORK, classify: 'write' }),
  show_memory_list: Object.freeze({ scopes: CHAT_WORK, classify: 'read' }),
});

export const ARCHIVE_FLAG = 'FEATURE_ARCHIVE_TOOL';

/**
 * 工具表二段式第一批里属于记忆的 7 件，值是索引里那一句用途（三语）。
 * 名单与用途逐字照旧 conversation.service 的 DEFERRED_TOOLS（第 3 步）；12 件分在 memory / records / tasks 三处，改要四处一起改。
 * 只在主对话、且这一轮允许收起（chat 编排器按灰度 TOOL_DEFER_USERS 给的 ctx.mode.toolDefer）时带 `defer: true` + deferHint。
 */
export const DEFERRED_TOOLS = Object.freeze({
  show_snapshot: Object.freeze({ zh: '出一张今天 / 本周 / 本月的状态快照卡', en: 'Show a status snapshot card for today, this week or this month', ja: '今日・今週・今月の状況スナップショットカードを出す' }),
  suggest_procedure: Object.freeze({ zh: '把用户定下的做法（怎么做、写成什么格式）记下来', en: 'Save a way of doing something the user has settled on (steps or a format)', ja: 'ユーザーが決めたやり方（手順・形式）を記録する' }),
  show_memory_list: Object.freeze({ zh: '把相关记忆列成一张卡给用户看', en: 'Show related memories to the user as a card', ja: '関連する記憶をカードにして見せる' }),
  get_source_excerpt: Object.freeze({ zh: '按 source_id 展开某份资料的更多原文', en: 'Expand more of a source document by source_id', ja: 'source_id で資料の原文をさらに展開する' }),
  forget_memory: Object.freeze({ zh: '按用户的要求忘掉某几条记忆', en: 'Forget specific memories when the user asks', ja: 'ユーザーに頼まれた記憶を忘れる' }),
  suggest_preference: Object.freeze({ zh: '把用户明说过的一条长期生活偏好记下来', en: 'Save a long-term life preference the user stated', ja: 'ユーザーがはっきり言った長期的な好みを記録する' }),
  personal_archive_search: Object.freeze({ zh: '在用户上传的资料原文里检索', en: "Search the original text of the user's uploaded documents", ja: 'ユーザーがアップロードした資料の原文を検索する' }),
});

/** 这一轮给不给名单上的工具打收起标：主对话（scope chat）且 chat 编排器说这一轮可以（ctx.mode.toolDefer，运行时契约 turn.mode）。 */
const deferThisTurn = (ctx) => ctx?.mode?.toolDefer === true && (ctx?.scope || 'chat') === 'chat';

/** 这一轮的记忆模式：hints.memory.memoryMode（chat 编排器给的）优先，其次 ctx.mode.memory（运行时以后把 turn.mode 带进 ctx 时），缺省 standard。 */
export function memoryModeOf(ctx) {
  const m = ctx?.hints?.memory?.memoryMode ?? ctx?.mode?.memory;
  return m === 'temporary' ? 'temporary' : 'standard';
}

/**
 * 这个工具这一轮给不给（旧 getAvailableTools 的三道 filter，见文件头）。scope 缺省当 chat。
 * archiveOn(userId) 由 createTools 按宿主的开关给；旧开关缺省开（FEATURE_ARCHIVE_TOOL !== 'false'）。
 */
export function toolVisible(name, ctx = {}, { archiveOn = () => true } = {}) {
  const p = TOOL_POLICY[name];
  if (!p) return false;
  const scope = ctx?.scope || 'chat';
  if (!p.scopes.includes(scope)) return false;
  if (!p.temporary && memoryModeOf(ctx) === 'temporary') return false;
  if (p.archive && !archiveOn(ctx?.userId)) return false;
  return true;
}

export function createTools(host) {
  bindHost(host);
  const log = host?.kernel?.log ?? console;
  const flags = host?.kernel?.platform?.flags ?? null;
  const archiveOn = (userId) => (typeof flags?.isEnabled === 'function' ? flags.isEnabled(ARCHIVE_FLAG, userId) === true : true);
  const env = { log };

  const tools = TOOL_NAMES.map((name) => {
    const spec = TOOL_SPECS[name];
    const p = TOOL_POLICY[name];
    return Object.freeze({
      name,
      description: spec.description,
      input_schema: spec.input_schema,
      scope: p.scopes.length === ALL.length ? 'all' : p.scopes[0],
      classify: p.classify,
      ...(p.parallel ? { parallel: true } : {}),
      ...(p.untrusted ? { untrusted: true } : {}),
      ...(p.scrubArgs ? { scrubArgs: true } : {}),
      execute: (args, ctx) => EXECUTORS[name](args ?? {}, ctx ?? {}, env),
    });
  });

  const provider = {
    provider: 'memory',
    /** 运行时每轮调：→ 这一轮能用的记忆工具（旧 getAvailableTools 里的先后）。 */
    list(ctx = {}) {
      const scope = ctx?.scope || 'chat';
      const defer = deferThisTurn(ctx);
      return tools
        .filter((t) => toolVisible(t.name, ctx, { archiveOn }))
        .map((t) => (t.scope === 'all' ? t : { ...t, scope }))
        // 工具表二段式：这一轮可以收起时名单上的带 defer + 一句用途（运行时契约 registries.mjs）；别的回合原样
        .map((t) => (defer && DEFERRED_TOOLS[t.name] ? { ...t, defer: true, deferHint: DEFERRED_TOOLS[t.name] } : t));
    },
  };
  return [provider];
}
