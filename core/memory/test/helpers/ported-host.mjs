// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (c) 2026 GEDO PTE. LTD.
/**
 * 搬来的旧树测试（test/ported/）用的宿主。旧测试直接 import 引擎文件、经 Store() 读写；在新树里适配器要先绑宿主才动得了——
 * 旧树里这件事由进程级单例代劳。import 这个文件就在装载期绑上一个真测试宿主（假内核 + 假端口 + 本次运行的数据根），
 * 整份测试文件共用，文件跑完解绑。
 *
 * 用法：把旧测试的 `import { Store } from '../src/lib/store.mjs'` 换成 `import { Store, ported } from '../helpers/ported-host.mjs'`。
 * 这里的 Store() 是引擎 Store 适配器外面套一层：多出旧测试搭场子用、但不归记忆的几个方法（建账号、删账号、目标），
 * 都落在假端口的种子上；其余原样转给引擎。引擎内部拿到的还是真适配器，不会看见这几个。
 */
import { afterAll } from 'vitest';
import { randomUUID } from 'node:crypto';
import { createRealTestHost } from './real-host.mjs';
import { createFakePorts } from '../../host/fake-ports.mjs';
import { bindHost, unbindHost } from '../../src/_host/binding.mjs';
import { Store as EngineStore } from '../../src/lib/store.mjs';

let t = await createRealTestHost();
bindHost(t.host);
afterAll(() => { unbindHost(); t?.cleanup(); });

/** 当前绑着的测试宿主：host / kernel / ports（ports.seed 是种子入口）/ events（宿主收到的每个事件）。 */
export const ported = {
  get host() { return t.host; },
  get kernel() { return t.kernel; },
  get ports() { return t.ports; },
  get seed() { return t.ports.seed; },
  get events() { return t.events; },
  /** 换一套端口（或别的选项）重绑：createFakePorts(overrides) 的覆盖写法。 */
  async rebind({ ports, ...opts } = {}) {
    unbindHost();
    t = await createRealTestHost({ ...opts, ports: ports ?? createFakePorts() });
    bindHost(t.host);
    return t;
  },
};

const goalsOf = (userId) => t.ports.context.goals(userId);
const findGoal = (userId, id) => goalsOf(userId).find((g) => g.id === id) ?? null;

/** 旧测试搭场子用、在新树里不归记忆的方法（账号归 account、目标归 tasks）：落在假端口的种子上。 */
const SETUP = {
  /** 旧 store.createUser：只回账号行，种进 users / identity 端口。 */
  createUser({ email = null, password_hash = null, locale = null, display_name = null, avatar_url = null, email_verified = false } = {}) {
    const id = randomUUID();
    const row = { id, email, password_hash, locale, display_name, avatar_url, email_verified, created_at: new Date().toISOString() };
    t.ports.seed.setUser(id, row);
    return { ...row };
  },
  /** 旧 store.wipeUser：账号与产品数据归 account；记忆这半边由测试自己调 wipeUserMemory。这里只把种子里的账号拿掉。 */
  async wipeUser(userId) { t.ports.seed.setUser(userId, { deleted: true }); return { ok: true }; },
  /** 旧 store.createGoal：种进 context.goals。 */
  createGoal(userId, fields = {}) {
    const row = { id: randomUUID(), user_id: userId, status: 'active', created_at: new Date().toISOString(), updated_at: new Date().toISOString(), ...fields };
    t.ports.seed.addGoal(userId, row);
    return { ...row };
  },
  updateGoal(userId, goalId, patch = {}) {
    const g = findGoal(userId, goalId);
    if (!g) return null;
    Object.assign(g, patch, { updated_at: new Date().toISOString() });
    return { ...g };
  },
  updateGoalStatus(userId, goalId, status) { return SETUP.updateGoal(userId, goalId, { status }); },
};

const view = new Proxy({}, {
  get(_t, key) { return Object.hasOwn(SETUP, key) ? SETUP[key] : EngineStore()[key]; },
  has(_t, key) { return Object.hasOwn(SETUP, key) || key in EngineStore(); },
  ownKeys() { return [...new Set([...Object.keys(SETUP), ...Reflect.ownKeys(EngineStore())])]; },
  getOwnPropertyDescriptor(_t, key) {
    if (Object.hasOwn(SETUP, key)) return { value: SETUP[key], enumerable: true, configurable: true, writable: false };
    const d = Reflect.getOwnPropertyDescriptor(EngineStore(), key);
    return d ? { ...d, configurable: true } : undefined;
  },
});

/** 旧测试的 Store()：引擎 Store 适配器 + 上面几个搭场子的方法。 */
export function Store() { return view; }
