// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (c) 2026 GEDO PTE. LTD.
/** 「说一句就改」几份测试共用的台子：起一台测试宿主、直接叫路由，模型换成「这次就这么答」。 */
import { Readable } from 'node:stream';
import { createRoutes } from '../../routes.mjs';
import { Store } from '../../src/lib/store.mjs';
import * as Mem from '../../src/memory/memory-file.service.mjs';
import { unbindHost } from '../../src/_host/binding.mjs';
import { createRealTestHost } from '../helpers/real-host.mjs';

/** @param {string} who  这一份测试的名字：几份测试共用一个数据根，用户编号不能撞 */
export async function sayBench(who) {
  /** 跟 Gedo 分身世界打过的招呼：[挂点, ...给的东西] */
  const worlds = [];
  const cloudHooks = Object.fromEntries(['worlds.redactSources', 'worlds.redactEpisodes', 'worlds.retraceReconcile'].map((name) => [name, async (...a) => { worlds.push([name, ...a]); }]));
  const t = await createRealTestHost({ config: { cloudHooks } });
  // 和线上一样，请求体只从流里读：在进程里叫路由的也得给流
  t.kernel.http.readJsonBody = async (req) => JSON.parse(Buffer.concat(await req.toArray()).toString('utf8') || 'null');
  const routes = createRoutes(t.host);
  let n = 0;

  const newUser = (settings = {}) => { const id = `${who}-${n += 1}`; Store().updateSettings(id, { timezone: 'Asia/Shanghai', language: 'zh', ...settings }); return id; };
  async function call(userId, method, path, body, params = {}) {
    let out = ''; let status = 0;
    const res = { writeHead(s) { status = s; }, setHeader() {}, end(x) { out += x ?? ''; } };
    const u = new URL(`http://local${path}`);
    await routes.find((r) => r.method === method && r.path === u.pathname).handler(Object.assign(Readable.from(body ? [Buffer.from(JSON.stringify(body))] : []), { method, url: path, headers: { 'user-agent': 'say-bench' } }), res, { u, params, user: { id: userId } });
    return { status, ...JSON.parse(out) };
  }
  const add = (userId, contentRaw, extra = {}) => Mem.addEpisode(userId, { type: 'important_info', contentRaw, source: 'text', writeOrigin: 'manual', ...extra });

  /** 模型这次怎么答，要看着提示词答的给函数。ops 写成 [target, field, value, was]，照提示词里的写法。回一个取提示词原文的函数。 */
  function model(plan) {
    let prompt = '';
    t.kernel.llm.answers.set('memory.command', async ({ messages }) => {
      prompt = messages[0].content;
      const { ops = [], ...rest } = typeof plan === 'function' ? plan(prompt) : plan;
      return { text: JSON.stringify({ kind: 'ops', candidates: [], ...rest, ops: ops.map((o) => (Array.isArray(o) ? { target: o[0], field: o[1], value: o[2], was: o[3] ?? '' } : o)) }) };
    });
    return () => prompt;
  }
  const asked = () => t.kernel._records.llm.filter((x) => x.task === 'memory.command').length;
  return { t, newUser, call, add, model, asked, worlds, done: () => { unbindHost(); t.cleanup(); } };
}
