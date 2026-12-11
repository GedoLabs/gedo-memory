// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (c) 2026 GEDO PTE. LTD.
/** @memory-adapter plugin:records — 旧树：生活记录的读写（校验、配额、提醒、名词挂接）归 records 模块，这里 RecordService 的 get / list / create / update / delete 转给 host.ports.plugins.records.service(userId) 拿到的那位用户的服务；没登记 records＝没有记录（get → null、list → []、update / delete 什么都不做），create 与旧实现认不出 kind 时一样拒绝（code invalid_input）*/
/**
 * 引擎的调用点（签名与旧 RecordService 一致，第一参都是 userId，都是 async）：
 *   memory/inbox.service.mjs     收下 record_suggest → create(userId, input)；撤销 → get(userId, id)、delete(userId, id)
 *   memory/forget-request.mjs    遗忘 / 撤销遗忘 → update(userId, id, { ai_excluded: true | false })
 * 对到插件（PLUGIN_POINTS.records.service(userId) 返回这位用户的服务）：
 *   create                    → createFromCandidate(input, deps)（引擎只在「收下一条候选」时建记录）
 *   update { ai_excluded }    → hideFromAi(id) / unhideFromAi(id)；别的补丁 → update(id, patch)
 *   get / list / delete / findDuplicate → 同名
 * 返回值原样交回。
 */
import { plugins } from '../_host/binding.mjs';

/** 与旧 record.service 的 invalid() 同形：Error + code + details。 */
function invalid(error, details) {
  const e = new Error(details || error);
  e.code = error;
  e.details = details;
  return e;
}

function serviceFor(userId) {
  const p = plugins('records');
  if (!p || typeof p.service !== 'function') return null;
  const s = p.service(userId);
  return s && typeof s === 'object' ? s : null;
}

const has = (s, m) => Boolean(s) && typeof s[m] === 'function';

export const RecordService = {
  async list(userId, opts = {}) {
    const s = serviceFor(userId);
    if (!has(s, 'list')) return [];
    return (await s.list(opts)) ?? [];
  },

  async get(userId, id) {
    const s = serviceFor(userId);
    if (!has(s, 'get')) return null;
    return (await s.get(id)) ?? null;
  },

  /**
   * @param {string} userId
   * @param {object} input { kind, title?, fields, links?, origin? … }
   * @param {object} [deps] 旧实现的配额闸注入（checkQuota），原样交给插件
   */
  async create(userId, input = {}, deps = {}) {
    const s = serviceFor(userId);
    if (!has(s, 'createFromCandidate')) {
      const kind = String(input?.kind || '');
      throw invalid('invalid_input', `unknown kind "${kind}"; expected one of:  or one of your custom forms`);
    }
    return s.createFromCandidate(input, deps);
  },

  async update(userId, id, patch = {}) {
    const s = serviceFor(userId);
    if (!s) return null;
    const keys = patch && typeof patch === 'object' ? Object.keys(patch) : [];
    if (keys.length === 1 && keys[0] === 'ai_excluded' && typeof patch.ai_excluded === 'boolean') {
      const verb = patch.ai_excluded ? 'hideFromAi' : 'unhideFromAi';
      if (has(s, verb)) return s[verb](id);
    }
    if (!has(s, 'update')) return null;
    return s.update(id, patch);
  },

  async delete(userId, id) {
    const s = serviceFor(userId);
    if (!has(s, 'delete')) return false;
    return s.delete(id);
  },

  /**
   * 写入侧查重（旧 RecordService.findDuplicate：只对开了 dedupeByTitle 的对象型 kind 生效，规则归 records）。
   * 回合后处理出记录建议前调它（services/conversation.service.mjs createRecordSuggestions）——11-16 之前适配器漏了这个方法，
   * 那一段一调就抛、被外层 catch 吞成一行日志，一条建议都不出；搬来的 records-extract / record-link 测试打开后抓到。
   * 没有插件、插件没给、或它抛了：回 null（旧实现同样吞错回 null——查不了重就当没有重复）。
   */
  async findDuplicate(userId, kind, title) {
    const s = serviceFor(userId);
    if (!has(s, 'findDuplicate')) return null;
    try { return (await s.findDuplicate(kind, title)) ?? null; } catch { return null; }
  },
};
