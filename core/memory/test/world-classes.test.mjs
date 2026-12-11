// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (c) 2026 GEDO PTE. LTD.
/**
 * 给 Gedo 世界的「关系和婚育」一类（G15，11-26）：认哪些、不认哪些，和记忆原有的法律 / 健康两类怎么交界。
 * 纯函数（ops/world-classes.mjs）；读口上的整条行为在 world-reads-cases.mjs（真假两跑）。
 * Run: npx vitest run test/world-classes.test.mjs
 */
import { describe, it, expect } from 'vitest';
import {
  worldClassesOf, isRelationshipText, isRelationshipRelation, isRelationshipEvent, relationshipCardIds, RELATIONSHIP_SUBKINDS,
} from '../ops/world-classes.mjs';
import { LIFE_EVENT_SUBKINDS } from '../src/memory/types.mjs';

describe('正文：三语的情侣和孩子的事', () => {
  it('认得出', () => {
    for (const t of [
      '上个月和女朋友分手了', '下周去领证', '我老公最近很忙', '和爸妈吵了一架', '怀孕了', '女儿上小学了', '前任又联系我了',
      'I broke up with my girlfriend', 'We got engaged last week', 'my wife and I moved', 'had a fight with my parents', 'she is pregnant', 'our kids started school',
      '彼氏と別れた', '来月結婚します', '夫と旅行した', '妊娠しました', '息子が生まれた', '親とけんかした',
    ]) expect(isRelationshipText(t), t).toBe(true);
  });
  it('不认：人际交往、日文的「她」、你自己小时候、大丈夫、和同事吵、忙于某事', () => {
    for (const t of [
      '提升人际交往能力', '彼女は同僚です', '子供の頃は大阪にいた', '大丈夫です', '和同事吵了一架', 'engaged in a project',
    ]) expect(isRelationshipText(t), t).toBe(false);
  });
});

describe('关系词：配偶、伴侣、前任、孩子', () => {
  it('认得出（含中文复合、英文复数、日文）', () => {
    for (const r of ['妻子', '老公', '爱人', '前夫', '大女儿', '继子', 'wife', 'Partner', 'kids', 'son', '妻', '旦那', '息子', '娘', '長女']) expect(isRelationshipRelation(r), r).toBe(true);
  });
  it('不认：父母、兄弟姐妹、朋友、同事', () => {
    for (const r of ['妈妈', '爸爸', '哥哥', '妹妹', '朋友', '同事', 'mother', 'brother', 'friend', 'colleague', '母', '兄', '友達']) expect(isRelationshipRelation(r), r).toBe(false);
  });
  it('人物卡：只挑关系是这一类的人', () => {
    const ids = relationshipCardIds([
      { id: 'w', entity_type: 'person', relation: '妻子' }, { id: 'm', entity_type: 'person', relation: '妈妈' },
      { id: 'p', entity_type: 'place', relation: '妻子' }, { id: 'k', type: 'person', relation: 'daughter' },
    ]);
    expect([...ids].sort()).toEqual(['k', 'w']);
  });
});

describe('人生事件', () => {
  it('种类是「关系」，或细种类是在一起、结婚、分手离婚、生孩子；亲人去世不算（那是健康那道闸）', () => {
    expect(isRelationshipEvent({ kind: 'relationship', subkind: 'meeting' })).toBe(true);
    expect(isRelationshipEvent({ kind: 'family', subkind: 'marriage' })).toBe(true);
    expect(isRelationshipEvent({ kind: 'family', subkind: 'childbirth' })).toBe(true);
    expect(isRelationshipEvent({ kind: 'family', subkind: 'bereavement' })).toBe(false);
    expect(isRelationshipEvent({ kind: 'career' })).toBe(false);
    expect(isRelationshipEvent(null)).toBe(false);
  });
  it('列的细种类都在记忆的细种类表里', () => {
    for (const k of RELATIONSHIP_SUBKINDS) expect(LIFE_EVENT_SUBKINDS).toHaveProperty(k);
  });
});

describe('一条记忆在世界这边带哪几类', () => {
  it('不是这一类的：照记忆原有的（模型标 ∪ 关键词）', () => {
    expect(worldClassesOf({ text: '换了新工作' })).toEqual([]);
    expect(worldClassesOf({ text: '去医院复查' })).toEqual(['health']);
    expect(worldClassesOf({ text: '换了新工作', tags: ['finance'] })).toEqual(['finance']);
  });
  it('是这一类的：加 relationship；指着配偶 / 孩子卡的也算', () => {
    expect(worldClassesOf({ text: '去京都看红叶', entityIds: ['w'], relCards: new Set(['w']) })).toEqual(['relationship']);
    expect(worldClassesOf({ text: '今天领了证', lifeEvent: { kind: 'family', subkind: 'marriage' } })).toEqual(['relationship']);
  });
  it('只因离婚 / 怀孕几个词才算法律 / 健康的：改记这一类；还有别的法律、健康说法的两类都留', () => {
    expect(worldClassesOf({ text: '前年离婚了' })).toEqual(['relationship']);
    expect(worldClassesOf({ text: '离婚官司请了律师' })).toEqual(['legal', 'relationship']);
    expect(worldClassesOf({ text: '怀孕三个月了' })).toEqual(['relationship']);
    expect(worldClassesOf({ text: '怀孕以后查出妊娠糖尿病' })).toEqual(['health', 'relationship']);
    expect(worldClassesOf({ text: 'I got divorced in 2019' })).toEqual(['relationship']);
    expect(worldClassesOf({ text: '離婚して親権で揉めた' })).toEqual(['relationship']);
  });
  it('模型标了法律 / 健康、正文里只有离婚 / 怀孕那几个词的，也改记；正文里没有那几个词的，模型的标照留', () => {
    expect(worldClassesOf({ text: '前年离婚了', tags: ['legal'] })).toEqual(['relationship']);
    expect(worldClassesOf({ text: '和前夫还在走程序', tags: ['legal'] })).toEqual(['legal', 'relationship']);
    expect(worldClassesOf({ text: '怀孕了', tags: ['health', 'maybe'] })).toEqual(['maybe', 'relationship']);
  });
});
