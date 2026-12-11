// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (c) 2026 GEDO PTE. LTD.
// share.worldClassesOfText（contract/added.mjs，11-26 G15 跟进，世界点名）：世界的拼包拿它过待办标题——
// 和 reads.events 给情节判类是同一个函数，记忆的敏感类再加「关系和婚育」。外部 AI 那道闸照旧用 share.sensitiveOfText。
import { describe, it, expect } from 'vitest';
import { ADDED_IMPL } from '../ops/added.mjs';
import { ADDED_OPERATIONS } from '../contract/added.mjs';
import { createFake } from '../contract/fake.mjs';
import { worldClassesOf } from '../ops/world-classes.mjs';

const real = ADDED_IMPL['share.worldClassesOfText'];
const fake = createFake()['share.worldClassesOfText'];

describe('share.worldClassesOfText', () => {
  it('只登记给世界', () => {
    expect(ADDED_OPERATIONS['share.worldClassesOfText'].consumers).toEqual(['world']);
  });
  it('待办标题：配偶和孩子的事认得出；别的敏感类照旧；离婚、怀孕改记这一类', () => {
    for (const impl of [real, fake]) {
      expect(impl('给老婆买生日礼物')).toEqual(['relationship']);
      expect(impl('Pick up my daughter from school')).toEqual(['relationship']);
      expect(impl('産休の申請を出す')).toEqual(['relationship']);
      expect(impl('去医院复查')).toEqual(['health']);
      expect(impl('交房贷')).toEqual(['finance']);
      expect(impl('准备离婚材料')).toEqual(['relationship']);
      expect(impl('约律师谈离婚')).toEqual(['legal', 'relationship']);
      expect(impl('写周报')).toEqual([]);
      expect(impl(null)).toEqual([]);
    }
  });
  it('和情节用的是同一个函数（只看正文）', () => {
    for (const t of ['和老公吵了一架', '怀孕了', 'divorce papers', '买菜']) expect(real(t)).toEqual(worldClassesOf({ text: t }));
  });
});
