// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (c) 2026 GEDO PTE. LTD.
/**
 * 记忆引擎发出的事件。名字一律「memory.<蛇形>」（kernel assertManifest 的规矩；
 * 下游 account / records / tasks 已按 memory.capture_decided / memory.record_suggested / memory.forgotten 订阅）。上层模块订阅它们，代替今天直接 import 引擎内部或被引擎 import。
 * 载荷只带 id 与枚举，不带正文——正文要读就回到契约里按 id 取，取的时候过 H 层（共享范围、AI 不可见、暂停）。
 * 这个文件只 import 自己。
 */
export const MEMORY_EVENTS = Object.freeze({
  /** 候选被定案（确认 / 驳回 / 自动收下）。tasks 订阅 todo 候选建任务，records 订阅 record_suggest 建记录（§3.3）。 */
  'memory.capture_decided': Object.freeze({ fields: ['user_id', 'capture_id', 'kind', 'decision', 'episode_ids', 'auto'] }),
  /** 候选被撤销（撤销窗口内）。tasks 订阅它删掉由这条候选建出来的任务。 */
  'memory.capture_undone': Object.freeze({ fields: ['user_id', 'capture_ids', 'kind'] }),
  /** 写进一条碎片（任何写入路径）。 */
  'memory.episode_written': Object.freeze({ fields: ['user_id', 'episode_id', 'type', 'origin', 'tier'] }),
  /** 碎片被删除（含跟着删的旧版本）。records / avatar 据此清引用。 */
  'memory.episode_removed': Object.freeze({ fields: ['user_id', 'episode_ids', 'actor'] }),
  /** 遗忘生效（AI 不再提起；撤销窗口内可撤回）。records 订阅它把关联记录标 AI 不可见。 */
  'memory.forgotten': Object.freeze({ fields: ['user_id', 'capture_id', 'episode_ids', 'record_ids', 'mode', 'undo_until'] }),
  /** 遗忘被撤销。 */
  'memory.forget_undone': Object.freeze({ fields: ['user_id', 'capture_id', 'episode_ids', 'record_ids'] }),
  /** 抽取发现一条可以记成生活记录的内容（今天 extract 直接调 records；改成事件，records 自己决定建不建）。 */
  'memory.record_suggested': Object.freeze({ fields: ['user_id', 'capture_id', 'kind'] }),
  /** 一份来源（导入、转发、同步）处理完。avatar 的专属模型订阅它收用户原话（今天 source-pipeline 直接调 persona/twin）。 */
  'memory.source_ingested': Object.freeze({ fields: ['user_id', 'source_id', 'channel', 'platform', 'episode_count'] }),
  /** 来源列表变了（客户端刷新；今天是 live-bus noticeChanged(userId, 'sources')）。 */
  'memory.sources_changed': Object.freeze({ fields: ['user_id'] }),
  /** 收件箱变了：新候选进来、或候选状态改了（客户端刷新；今天是 noticeChanged(userId, 'inbox')，内核装成 notice 帧 kind=inbox）。 */
  'memory.inbox_changed': Object.freeze({ fields: ['user_id'] }),
  /** 删了一张人物卡。avatar 订阅它清掉关系边那一份（旧 deleteEntity 顺手删 relationships 的孪生行与 connections 里 card_id 指向它的边）。 */
  'memory.entity_deleted': Object.freeze({ fields: ['user_id', 'entity_id'] }),
  /** 这个人能交给 AI 用的记忆变少了：删了一条情节（reason 'memory_deleted'）或标了「不让 AI 提起」（'memory_excluded'）。avatar 订阅后给专属模型排清洗（旧 scheduleTwinPurge）。 */
  'memory.ai_scope_narrowed': Object.freeze({ fields: ['user_id', 'reason'] }),
  /**
   * 一条记忆变了（改动记录 memory/change-log.mjs 记下一行时发；旧树 onChangeRecorded 的跨模块形态）。avatar 订阅它撤下 / 改指
   * 以这条记忆为来源的分身页产物。只带 id 与枚举：op 是改动类型，changed 是动过的字段名，
   * ai_excluded / persona_audience / life_event_cleared 是会让对外范围变窄的那几个值（正文、life_event 内容不出去）。
   */
  'memory.change_recorded': Object.freeze({ fields: ['user_id', 'op', 'episode_id', 'superseded_by', 'changed', 'ai_excluded', 'persona_audience', 'life_event_cleared'] }),
  /** 两张人物卡并成一张（source 删了）。records 订阅后把 links.entity_id 指向 source 的记录改指 target；avatar 删 relationships 里 source 的同 id 行。 */
  'memory.entity_merged': Object.freeze({ fields: ['user_id', 'source_id', 'target_id'] }),
  /** 夜间巩固跑完一个用户。 */
  'memory.consolidated': Object.freeze({ fields: ['user_id', 'mode', 'merged', 'superseded'] }),
});

export const PUBLISHED = Object.freeze(Object.keys(MEMORY_EVENTS));

/** 引擎自己订阅的事件：没有。引擎不认识上层模块；上层要它做事走契约，要它回调走插件点（host/ports.mjs）。 */
export const SUBSCRIBED = Object.freeze([]);

/** 校验一个将要发出的载荷：字段只能是登记过的那几个，值不能是长文本（防止正文混进事件）。 */
export function assertEventPayload(name, payload) {
  const spec = MEMORY_EVENTS[name];
  if (!spec) throw new Error(`memory event: unknown event ${name}`);
  for (const [k, v] of Object.entries(payload ?? {})) {
    if (!spec.fields.includes(k)) throw new Error(`memory event ${name}: field ${k} is not declared`);
    if (typeof v === 'string' && v.length > 200) throw new Error(`memory event ${name}: field ${k} looks like content (${v.length} chars); events carry ids only`);
  }
  return payload;
}
