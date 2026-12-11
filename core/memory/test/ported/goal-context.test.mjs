// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (c) 2026 GEDO PTE. LTD.
/**
 * 对话里「在追的事」只认目标表。
 *
 * 锁这几件事：
 *   ① 系统提示「### 进行中的目标」：只列顶层目标（KR / 月度节点不混进来），每行带真 goal_id 与一行现状；
 *      ai_excluded 与不在进行中的不进；最近动过的在前。
 *   ② 记忆上下文：意图分类 / 按目标收窄检索读目标表（trackedGoalsOf），挑这句话提到的那个目标；
 *      L2 工作记忆不再渲染那份模型自己维护的「当前目标」。
 *   ③ create_task：goal_id 的说明指向「进行中的目标」。
 *
 * Run: npx vitest run test/ported/goal-context.test.mjs
 *
 *（建账号、建目标、改目标落在假端口种子上，引擎经 context.goals 读回）；① 系统提示「### 进行中的目标」（buildSystemBlocks）
 * 与 ③ create_task 的 goal_id 说明（getAvailableTools）不搬——系统提示与工具说明归 chat；GOALS 常量只有 ① 用，一并去掉。
 */

import { describe, it, expect, afterAll } from 'vitest';
import { Store } from '../helpers/ported-host.mjs';
import { trackedGoalsOf, pickConeGoal, buildMemoryContext } from '../../src/memory/context-builder.mjs';
import { updateWorkingMemory } from '../../src/memory/memory-file.service.mjs';

const store = Store();
const users = [];
afterAll(() => { for (const u of users) store.wipeUser(u.id); });

describe('② 记忆上下文读目标表', () => {
  it('trackedGoalsOf：进行中的顶层目标，ai_excluded 不进', () => {
    const u = store.createUser({ email: `gctx2-${Math.random().toString(36).slice(2, 8)}@example.com` });
    users.push(u);
    const a = store.createGoal(u.id, { title: '新加坡 EP 落地' });
    store.updateGoalStatus(u.id, a.id, 'active');
    const kr = store.createGoal(u.id, { title: '拿到 EP 卡', parent_id: a.id, level: 'key_result', status: 'active' });
    const hidden = store.createGoal(u.id, { title: '藏起来的目标' });
    store.updateGoalStatus(u.id, hidden.id, 'active');
    store.updateGoal(u.id, hidden.id, { ai_excluded: true });
    const ids = trackedGoalsOf(u.id).map((g) => g.id);
    expect(ids).toEqual([a.id]);
    expect(ids).not.toContain(kr.id);
  });

  it('pickConeGoal：挑这句话提到的那个；都没提到就最近动过的', () => {
    const goals = [{ id: 'a', title: '半马完赛' }, { id: 'b', title: '新加坡 EP 落地' }];
    expect(pickConeGoal(goals, '新加坡 EP 落地还差什么').id).toBe('b');
    expect(pickConeGoal(goals, '今天吃什么').id).toBe('a');
    expect(pickConeGoal([], '随便')).toBeNull();
  });

  it('工作记忆里存量的 active_goals 不再渲染成「当前目标」', async () => {
    const u = store.createUser({ email: `gctx3-${Math.random().toString(36).slice(2, 8)}@example.com` });
    users.push(u);
    updateWorkingMemory(u.id, { active_goals: [{ id: 'fake', title: '模型自己编的目标', phase: 'in_progress' }] });
    const ctx = await buildMemoryContext(u.id, { query: '我最近在忙什么' });
    expect(JSON.stringify(ctx)).not.toContain('模型自己编的目标');
  });
});
