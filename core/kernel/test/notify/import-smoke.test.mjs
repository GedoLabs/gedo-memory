// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (c) 2026 GEDO PTE. LTD.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';

// notify 子模块的 import 冒烟（内核规矩 6）：每个文件在**干净 env 的真 Node 子进程**里 import 一遍。
// 真 Node 而不是本进程：缺失的 ESM 具名导出在真 Node 是 SyntaxError（vitest 会把它变成 undefined）。
// 干净 env：没有 .env、没有 VAPID_* / EXPO_* / PG / REDIS——import 期若调 Store()（引擎占位会抛）、预热 web-push、
// 建代理连接、取 vaultPort()（没登记会抛），这里就会露出来。只多给一个空的临时 GEDO_DATA_DIR：
// store/data-dir 在 import 期解析数据根、没有就拒起（store 车道有意为之，不是 notify 的副作用），并顺带断言 import 期没往里写东西。
const PKG = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const href = (p) => JSON.stringify(pathToFileURL(path.join(PKG, p)).href);
const publicSurface = JSON.parse(fs.readFileSync(path.join(PKG, 'contract/public.json'), 'utf8'));

const FILES = [
  'notify/index.mjs',
  'notify/notification-group.mjs',
  'notify/notification-prefs.mjs',
  'notify/notification.service.mjs',
  'notify/push-delivery.service.mjs',
  'notify/push.service.mjs',
  'notify/store.slice.mjs',
  'notify/expo-push.client.mjs',
  'notify/notifications.routes.mjs',
  'notify/push.routes.mjs',
];

/** 干净 env 的真 Node 子进程；跑完断言临时数据根还是空的，再清掉它。 */
function runClean(script) {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'kernel-notify-smoke-'));
  try {
    const r = spawnSync(process.execPath, ['--input-type=module', '-e', script], {
      cwd: PKG, encoding: 'utf8', timeout: 60_000, env: { PATH: process.env.PATH, GEDO_DATA_DIR: dataDir },
    });
    assert.deepEqual(fs.readdirSync(dataDir), [], 'import 期不该在数据根里建任何东西');
    return r;
  } finally {
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
}

test('notify：10 个文件在干净 env 的真 Node 子进程里 import 不抛、不打日志、不落盘（import 期无副作用）', () => {
  const onDisk = fs.readdirSync(path.join(PKG, 'notify')).filter((f) => f.endsWith('.mjs')).map((f) => `notify/${f}`).sort();
  assert.deepEqual(onDisk, [...FILES].sort(), '目录里多了 / 少了文件：把它加进这份清单');
  const script = FILES.map((f) => `await import(${href(f)});`).join('\n')
    + '\nconst live = process.getActiveResourcesInfo().filter((x) => /^(TCP|TLS|GetAddrInfo|Connect|Timeout)/i.test(x));'
    + '\nif (live.length) { console.error("import 期留下了句柄: " + live.join(",")); process.exit(4); }'
    + '\nconsole.log("ok");';
  const r = runClean(script);
  assert.equal(r.status, 0, r.stderr);
  assert.equal(r.stdout.trim(), 'ok', `import 期不该有任何输出（[push] / [expo-push] 之类的起动日志）：\n${r.stdout}`);
  assert.equal(r.stderr, '');
});

test('notify/index.mjs 按 public.json 原名导出（不多不少）；两份 routes 各导出 createRoutes(ctx)', () => {
  const expected = Object.values(publicSurface.submodules.notify.files).flat().map((e) => e.symbol).filter((s) => s !== '*').sort();
  assert.ok(expected.length >= 12, expected.join(','));
  const script = `const m = await import(${href('notify/index.mjs')});
const keys = Object.keys(m).sort();
const missing = ${JSON.stringify(expected)}.filter((n) => typeof m[n] !== 'function');
if (missing.length) { console.error('missing from index.mjs: ' + missing.join(',')); process.exit(2); }
for (const f of [${href('notify/notifications.routes.mjs')}, ${href('notify/push.routes.mjs')}]) {
  const r = await import(f);
  if (typeof r.createRoutes !== 'function') { console.error('no createRoutes: ' + f); process.exit(3); }
}
console.log(JSON.stringify(keys));`;
  const r = runClean(script);
  assert.equal(r.status, 0, r.stderr || r.stdout);
  // 公开面 = 口径 + 两份路由工厂的公开名（两份 routes 的 createRoutes 同名，index 里各取一名 createNotificationsRoutes / createPushRoutes，
  // 组合根按名装；是搬入时新开的口径，写在 AGENTS.md「公开面 index.mjs 从此手工维护」）
  const EXTRA = ['createNotificationsRoutes', 'createPushRoutes',
    'registerNotifyStoreSlice', 'categoryForType', 'notificationHidden', 'toLegacyProactive', 'NOTIFY_COLLECTIONS',
    'NOTIFICATION_PREF_CATEGORIES', 'DEFAULT_NOTIFICATION_PREFS', 'availableNotificationCategories', 'normalizeNotificationPrefs', 'mergeNotificationPrefsPatch', 'minutesOfDayInTz',
    'collapseIdForDedupKey', 'collapseIdForGroup', 'collapseKeyFor', 'actionSetOf', 'lineKindOf', 'isLineMuted'];
  assert.deepEqual(JSON.parse(r.stdout.trim()), [...expected, ...EXTRA].sort(), '公开面多出口径外的符号：要加导出先写进 index.mjs 并注明');
});
