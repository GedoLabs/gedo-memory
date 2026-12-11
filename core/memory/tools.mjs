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
      return tools
        .filter((t) => toolVisible(t.name, ctx, { archiveOn }))
        .map((t) => (t.scope === 'all' ? t : { ...t, scope }));
    },
  };
  return [provider];
}
