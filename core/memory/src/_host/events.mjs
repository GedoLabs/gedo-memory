// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (c) 2026 GEDO PTE. LTD.
/**
 * 引擎发事件的唯一入口（contract/events.mjs）。旧树没有事件——这是新契约加的能力，所以在拷来的引擎文件里加了几处发事件，
 * 每处都标着 `@memory-event`（migration/ledger.json 里这些文件记为「搬入后改过」，旧树同一文件再改时要手工合）。
 * 没绑宿主时什么都不做（引擎文件可以在测试里单独 import）；载荷先过 assertEventPayload（只带 id，正文混进来就炸）。
 * 改动记录（memory/change-log.mjs）的订阅也在这里接成事件 memory.change_recorded（旧树是进程内回调，见 changeEventOf）。
 */
import { assertEventPayload } from '../../contract/events.mjs';
import { isBound, emit } from './binding.mjs';
import { onChangeRecorded } from '../memory/change-log.mjs';

export function publish(name, payload) {
  if (!isBound()) return;
  try { emit(name, assertEventPayload(name, payload)); }
  catch (e) { console.warn(`[memory] event ${name} not published:`, e?.message || e); }
}

/**
 * 改动记录的一行 → memory.change_recorded 的载荷：只带 id 与枚举（op、动过的字段名、会让对外范围变窄的那几个值），
 * 正文与 life_event 的内容不出去。旧树 avatar 的分身页服务在进程内 onChangeRecorded(fn) 收整行；跨模块只能走事件。
 */
export function changeEventOf(userId, row) {
  const f = row?.fields && typeof row.fields === 'object' ? row.fields : {};
  return {
    user_id: String(userId),
    op: row?.op ?? null,
    episode_id: row?.episode_id ?? null,
    ...(row?.superseded_by ? { superseded_by: String(row.superseded_by) } : {}),
    ...(Object.keys(f).length ? { changed: Object.keys(f) } : {}),
    ...(f.ai_excluded === true ? { ai_excluded: true } : {}),
    ...(typeof f.persona_audience === 'string' ? { persona_audience: f.persona_audience } : {}),
    ...(f.life_event === null ? { life_event_cleared: true } : {}),
  };
}

// 进程里登记一次（模块单例）：每写一行改动记录就发一个事件；没绑宿主时 publish 自己不发
onChangeRecorded((userId, row) => publish('memory.change_recorded', changeEventOf(userId, row)));

/**
 * 给 MemoryStore 实例套一层：写入与删除情节时发事件。MemoryStore 构造时已把方法绑成实例自己的属性，这里原地换掉这三个。
 * 同步与异步实现（文件轨 / pgvector 混合）都照原样返回。
 */
export function tapMemoryStore(store) {
  if (!store || store.__memoryEventsTapped) return store;
  const after = (v, fn) => (v && typeof v.then === 'function' ? v.then((r) => { fn(r); return r; }) : (fn(v), v));
  const orig = { addEpisode: store.addEpisode, deleteEpisode: store.deleteEpisode, removeEpisode: store.removeEpisode };
  store.addEpisode = (userId, data, ...rest) => after(orig.addEpisode(userId, data, ...rest), (ep) => {
    if (ep?.id) publish('memory.episode_written', { user_id: userId, episode_id: ep.id, type: ep.type ?? null, origin: ep.provenance?.origin ?? ep.write_origin ?? null, tier: ep.tier ?? null });
  });
  for (const k of ['deleteEpisode', 'removeEpisode']) {
    if (typeof orig[k] !== 'function') continue;
    store[k] = (userId, episodeId, changeMeta, ...rest) => after(orig[k](userId, episodeId, changeMeta, ...rest), (r) => {
      if (r !== false && r !== null) publish('memory.episode_removed', { user_id: userId, episode_ids: [episodeId], actor: changeMeta?.actor ?? null });
    });
  }
  Object.defineProperty(store, '__memoryEventsTapped', { value: true, enumerable: false });
  return store;
}
