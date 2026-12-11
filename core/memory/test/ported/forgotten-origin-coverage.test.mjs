// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (c) 2026 GEDO PTE. LTD.
/**
 * 遗忘闸覆盖面（信任面 V2 §2.3）：**每条不是用户亲手写的写入路径，都必须对遗忘指纹表态**。
 *
 * 为什么要单独一道闸：一条写入路径要登记两处 —— `trust.mjs` 的 `TRUST_BY_ORIGIN`（定
 * 权威徽标）与 `capture.mjs` 的 `AUTO_ORIGINS`（遗忘指纹挡谁）。只登记前一处不报错：
 * 徽标是对的、功能是通的，唯独用户勾过「以后也别再记这个」的内容照样写得进来。
 * `review_auto` 就是这么漏的 —— 打开「自动收下」的用户，说过别再记的事会被会话级复盘
 * 原样记回来，而调用点一直按「已被挡住」在处理返回值（09-12 登记，2026-09-30 补上）。
 * 单测对这类错是结构性透明的：复盘的测试用的都是新账号，遗忘表是空的，挡不挡都一样绿。
 *
 * 判据与 `capture.mjs` 的注释同一个口径：这次写入是不是用户**当下明确要的**。
 * 用户亲手 / 确认过的（authority 为 user_authored / user_confirmed）按定义不挡；
 * 其余的要么挡，要么进豁免表并写明理由，恰好其一。
 *
 * 扫描面与 eslint.config.mjs / llm-task-registry 同（src / scripts / db）。
 *
 * Run: npx vitest run test/ported/forgotten-origin-coverage.test.mjs
 *
 *（建账号落在假端口种子上）；扫描面改成整个 core/（memory、blocks/*、runtime、app、kernel，跳过 node_modules 与各模块的 test/）——
 * 旧树的 src / scripts / db 就是整个产品，新树里写入路径分在各模块（chat_tool、onboarding 在 chat），只扫记忆自己只有 4 种、
 * 过不了「≥ 5」那道扫描健康度的地板，也漏掉别的模块的写入路径。没有不搬的块。
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { TRUST_BY_ORIGIN } from '../../src/memory/trust.mjs';
import { AUTO_ORIGINS, FORGOTTEN_EXEMPT_ORIGINS, captureMemory } from '../../src/memory/capture.mjs';
import { forget } from '../../src/memory/forgotten.mjs';
import { wipeUserMemory } from '../../src/memory/memory-file.service.mjs';
import { Store } from '../helpers/ported-host.mjs';

// 新树里写入路径分在各模块：记忆自己（memory）与调它的模块（blocks/*、runtime、app），内核在内以防万一。根是 core/。
const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../..');
const SCAN_DIRS = ['memory', 'blocks', 'runtime', 'app', 'kernel'];
/** 旧扫描面（src / scripts / db）本来就不含测试：新树的测试散在各模块的 test/ 里，跳过。 */
const SKIP_DIRS = new Set(['node_modules', 'test']);
/** 用户当场按下的：手动记一笔、确认收下。三个月前的一次「别再记」不该挡住它们。 */
const USER_INTENT = new Set(['user_authored', 'user_confirmed']);

function* walkMjs(dir) {
  if (!fs.existsSync(dir)) return;
  for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
    if (SKIP_DIRS.has(ent.name)) continue;
    const full = path.join(dir, ent.name);
    if (ent.isDirectory()) yield* walkMjs(full);
    else if (ent.isFile() && ent.name.endsWith('.mjs')) yield full;
  }
}

/**
 * 收集所有 `writeOrigin: '<字面量>'`。算出来的值（inbox 那处按候选状态二选一的三元式）
 * 静态查不了 —— 跳过而不是误报，那两个值由 captureMemory / addEpisode 的运行时 warn 兜着。
 */
function collectLiteralOrigins() {
  const hits = [];
  const re = /\bwriteOrigin\s*:\s*(['"])([^'"\n]+)\1/g;
  for (const dir of SCAN_DIRS) {
    for (const file of walkMjs(path.join(ROOT, dir))) {
      const text = fs.readFileSync(file, 'utf8');
      for (const m of text.matchAll(re)) {
        const line = text.slice(0, m.index).split('\n').length;
        hits.push({ file: path.relative(ROOT, file), line, origin: m[2] });
      }
    }
  }
  return hits;
}

const ORIGINS = Object.entries(TRUST_BY_ORIGIN);

describe('遗忘闸覆盖面：写入路径 × AUTO_ORIGINS', () => {
  it('源码里每个 writeOrigin 字面量都在 TRUST_BY_ORIGIN 登记过', () => {
    // 这一条是下面那条的前提：没登记的路径落 UNKNOWN_ORIGIN（auto_saved），
    // 不在登记表里，下面的逐条表态就轮不到它 —— 新路径最省事的漏法正是这个。
    const hits = collectLiteralOrigins();
    const missing = hits.filter(h => !TRUST_BY_ORIGIN[h.origin]).map(h => `${h.file}:${h.line} → '${h.origin}'`);
    expect(missing, '未登记的写入路径（去 memory/trust.mjs 登记，再到 capture.mjs 表态挡不挡）').toEqual([]);

    // 扫描本身的健康度：正则一旦失配会「一个都没扫到」而通过 —— 用地板挡住。
    expect(new Set(hits.map(h => h.origin)).size).toBeGreaterThanOrEqual(5);
  });

  it('不是用户亲手写的路径：要么挡（AUTO_ORIGINS），要么写明理由豁免，恰好其一', () => {
    const undecided = [];
    const both = [];
    for (const [origin, { authority }] of ORIGINS) {
      if (USER_INTENT.has(authority)) continue;
      const gated = AUTO_ORIGINS.has(origin);
      const exempt = Object.hasOwn(FORGOTTEN_EXEMPT_ORIGINS, origin);
      if (!gated && !exempt) undecided.push(`${origin}（${authority}）`);
      if (gated && exempt) both.push(origin);
    }
    expect(undecided, '这些路径没对遗忘指纹表态：进 capture.mjs 的 AUTO_ORIGINS，或进 FORGOTTEN_EXEMPT_ORIGINS 并写明理由').toEqual([]);
    expect(both, '同一条路径不能既挡又豁免').toEqual([]);
  });

  it('用户亲手 / 确认过的路径不挡 —— 否则用户自己再记一遍都写不进去', () => {
    const wrong = ORIGINS
      .filter(([origin, { authority }]) => USER_INTENT.has(authority)
        && (AUTO_ORIGINS.has(origin) || Object.hasOwn(FORGOTTEN_EXEMPT_ORIGINS, origin)))
      .map(([origin]) => origin);
    expect(wrong).toEqual([]);
  });

  it('两张表只引用登记过的路径，豁免都写了理由', () => {
    // 改名 / 删路径时留下的死条目：它们永远匹配不上，却让人以为那条路被管着。
    const stale = [...AUTO_ORIGINS, ...Object.keys(FORGOTTEN_EXEMPT_ORIGINS)].filter(o => !TRUST_BY_ORIGIN[o]);
    expect(stale).toEqual([]);
    for (const [origin, reason] of Object.entries(FORGOTTEN_EXEMPT_ORIGINS)) {
      expect(typeof reason === 'string' && reason.trim().length >= 4, origin).toBe(true);
    }
  });
});

describe('闸读的就是这张表：逐条路径实测', () => {
  const store = Store();
  let uid;
  beforeAll(() => { uid = store.createUser({ email: `forgot-cov-${Date.now()}@test.local` }).id; });
  // 两处都要清：wipeUser 只管 store.json（旧层 item），碎片与 forgotten.json 在记忆目录里。
  afterAll(async () => {
    if (!uid) return;
    await store.wipeUser(uid);
    wipeUserMemory(uid);
  });

  it('AUTO_ORIGINS 里的被挡，其余的写得进去', () => {
    // 表是对的、闸却读了别的东西（或者改成了别的判据）时，上面四条照样全绿 —— 这里把
    // 登记表与 captureMemory 的实际行为逐条对上。
    const content = '逐条路径实测：以后也别再记这个';
    forget(uid, { type: 'important_info', contentRaw: content });
    const mismatch = [];
    for (const [origin] of ORIGINS) {
      const r = captureMemory({
        store, userId: uid, type: 'important_info', contentRaw: content,
        tags: [], source: 'text', writeOrigin: origin, embed: false,
      });
      const blocked = r.dropped === 'forgotten';
      if (blocked !== AUTO_ORIGINS.has(origin)) mismatch.push(`${origin}: ${blocked ? '被挡' : '写入'}`);
      if (blocked) expect(r.item, origin).toBeNull();
    }
    expect(mismatch).toEqual([]);
  });
});
