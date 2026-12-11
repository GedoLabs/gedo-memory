// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (c) 2026 GEDO PTE. LTD.
/**
 * @gedo/memory 的契约 v1。只是声明：这个目录只 import 自己（守卫 core-contract-self-contained），
 * 实现在 ../api.mjs（createApi(host)，真引擎）与 ./fake.mjs（createFake(host)，内存假实现）。
 *
 * 别的模块怎么用：host.modules.memory['share.forKey'](userId, key)——host.modules.memory 是组合根装上的 createApi 结果，
 * 测试台（core/testkit assembleFakes）里是 createFake 的结果。两者形状相同：OPERATIONS 的每个键一个成员。
 *
 *   OPERATIONS     旧树里被别的模块 import 的引擎符号 168 个（参数与返回值原样，名字 `<领域>.<动作>`，旧名在 legacy；./operations.mjs，生成）
 *                  + 上层模块按新契约点名要的（./added.mjs，手写，legacy 为 null）
 *   PARTITIONS     能力模型分区（./partitions.mjs）
 *   REGISTRATIONS  在记忆之下或同层的模块（kernel、account、runtime）不能调记忆；记忆往它们的注册表登记什么、代替哪些今天的逆向调用
 *   事件            ./events.mjs；端口与插件点（宿主要实现的东西）在 ../host/ports.mjs
 */
import { OPERATIONS as GENERATED } from './operations.mjs';
import { ADDED_OPERATIONS } from './added.mjs';

/** 168 个从旧树归并来的操作（./operations.mjs，生成）+ 上层点名新加的（./added.mjs，手写）。 */
export const OPERATIONS = Object.freeze({ ...GENERATED, ...ADDED_OPERATIONS });
export { ADDED_OPERATIONS };
export { PARTITIONS, partitionOf } from './partitions.mjs';
export { MEMORY_EVENTS, PUBLISHED, SUBSCRIBED, assertEventPayload } from './events.mjs';
export { DROPPED_STORE_PARAM } from './signatures.mjs';

export const CONTRACT_VERSION = 1;
export const OPERATION_NAMES = Object.freeze(Object.keys(OPERATIONS));
export const LEGACY_INDEX = Object.freeze(Object.fromEntries(Object.entries(OPERATIONS).filter(([, op]) => op.legacy).map(([name, op]) => [op.legacy, name])));

/** 层号 > 2 的模块与组合根、世界、平行人生（life）可以直接调；其余（kernel、account、sovereignty、同层的 runtime）是逆向，走 REGISTRATIONS。 */
export const DIRECT_CONSUMERS = Object.freeze(['records', 'skills', 'connect', 'tasks', 'avatar', 'chat', 'ops', 'world', 'life', 'app']);
export const INVERTED_CONSUMERS = Object.freeze(['kernel', 'account', 'sovereignty', 'runtime']);

export const ERRORS = Object.freeze({ NOT_BUILT: 'not_built', NOT_IN_FAKE: 'not_in_fake', INVALID: 'invalid' });
export class MemoryError extends Error {
  constructor(code, message) { super(message); this.name = 'MemoryError'; this.code = code; }
}

/** 一个 api 对象是否实现了契约：函数操作都是函数，常量操作都有值。 */
export function assertImplements(api, where = 'memory api') {
  const missing = [];
  for (const [name, op] of Object.entries(OPERATIONS)) {
    const v = api?.[name];
    if (op.kind === 'function' || op.kind === 'class' ? typeof v !== 'function' : v === undefined) missing.push(name);
  }
  if (missing.length) throw new MemoryError(ERRORS.INVALID, `${where}: missing ${missing.length} operation(s): ${missing.slice(0, 8).join(', ')}${missing.length > 8 ? ' …' : ''}`);
  return api;
}

const L = (...legacy) => Object.freeze(legacy.map((n) => {
  const name = LEGACY_INDEX[n];
  if (!name) throw new Error(`REGISTRATIONS: ${n} is not a contract operation`);
  return name;
}));

/**
 * 记忆往下层与同层登记的东西。into = 登记进哪里；replaces = 今天那个模块直接调的契约操作，登记生效后改由记忆自己调。
 */
export const REGISTRATIONS = Object.freeze([
  {
    into: 'runtime.tools',
    what: '记忆的 9 个对话工具：capture_memory · forget_memory · search_memory · show_memory_list · get_source_excerpt · personal_archive_search · suggest_preference · suggest_procedure · show_snapshot（附录 C）',
    replaces: L('captureMemory', 'applyForget', 'resolveForgetRequest', 'resolveForgetTargets', 'coversForgotten', 'forgetUndoable', 'FORGET_MAX',
      'recallOwnEpisodes', 'archiveSearch', 'getSource', 'readChunks', 'isCodingSessionSource', 'parsePdf', 'parseDocx', 'mayProcessWithAI',
      'suggestProcedure', 'normalizePreference', 'preferenceSuggestPayload', 'preferenceSuggestContent', 'getCollection', 'getMemoryStore'),
  },
  {
    into: 'runtime.context',
    what: '记忆的上下文提供者：画像 / 状态 / 叙事 / 召回 / 回复偏好 / 待补的核心槽 / 人物卡 / 记录链接——今天 buildSystemBlocks 里逐块手写的那几段',
    replaces: L('buildMemoryContext', 'isMemoryPaused', 'renderPreferenceBlock', 'replyPreferenceLines', 'getUnfilledSlots', 'getSlot', 'slotLabel',
      'aboutCounterpart', 'exactPersonCard', 'normalizeCounterpart', 'langOf', 'detectEntityMentions', 'getEntityFillGaps', 'entityFactValue',
      'stripEphemeralContext', 'parseEventTimeFromText', 'recordLinesFor', 'matchDraftToUnits', 'unitIdFor', 'numericDualWriteEnabled'),
  },
  {
    into: 'runtime.afterTurn',
    what: '记忆的回合后钩子：候选抽取、分级写入、取代与冲突、原文层、嵌入、人生节点、遗忘撤销——今天 _postProcessTurn 里的记忆半边',
    replaces: L('analyzeMessage', 'analyzeRecordDrafts', 'writeProvisionalFragment', 'coldBudgetFor', 'routeCount', 'ingestTurnRaw', 'embedEpisode', 'embedEpisodesBatch',
      'findSupersedeTargets', 'findValueConflicts', 'tierSweepEnabled', 'decideRoute', 'IMPACT_BY_IMPORTANCE', 'salienceOf', 'specificityOf', 'tieredWriteEnabled',
      'tierOf', 'tierThresholds', 'episodeFingerprint', 'normalizeTags', 'markDirty', 'classifyLifeEventByRules', 'resolveExtractedLifeEvent', 'organizerEnabled',
      'detectForgetRequest', 'detectUndoForget', 'undoCapturesBatch', 'buildSlotPatches', 'mentionsTerm'),
  },
  {
    into: 'kernel.routes',
    what: '记忆自己的路由：/v1/memory/*、/v1/tree/*、/v1/ecs/*，me 域里搬过来的记忆路由（§5.12），以及设置页里回复偏好、改动记录、核心槽那几条——account 不再替记忆读写这些',
    replaces: L('listReplyPreferences', 'removeReplyPreference', 'listChanges', 'readSlotFills', 'resolveAutoAcceptEnabled'),
  },
  {
    into: 'events',
    what: 'account 的活跃账、笔记计数今天直接读记忆；改订阅 memory.episode_written / memory.sources_changed（./events.mjs）',
    replaces: L('listNoteEventMeta', 'getMemoryStore'),
  },
  {
    into: 'kernel.store',
    what: '记忆的集合切片（../store.slice.mjs）：今天 lib/store.mjs 里调 normalizeTags / tieredWriteEnabled / organizerEnabled 的那些方法随切片搬进记忆',
    replaces: L('normalizeTags', 'tieredWriteEnabled', 'organizerEnabled'),
  },
  {
    into: 'connect.mcpServer',
    what: '外部 AI 经 MCP 用的记忆工具（memory_search · memory_capture · profile_get · activity_report）：由组合根以 mcpServer.registerTools(\'memory\', …) 登记，工具的 call 调本模块的 reads.* 与 capture.write',
    replaces: Object.freeze([]),
  },
]);
