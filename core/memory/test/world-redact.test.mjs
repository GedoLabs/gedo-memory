// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (c) 2026 GEDO PTE. LTD.
/**
 * 给世界的句子用的脱敏（ops/world-reads.mjs 的 worldRedact，World 走查 11-29「挡上线」第 1 条）：
 * 常用词（工作室、城市、小区、超市……）原样过去；门牌、路号、楼号单元照旧遮；共用的 redactor.mjs 不动。
 * 纯函数；读口上的整条行为在 world-reads-cases.mjs（真假两跑）。
 * Run: npx vitest run test/world-redact.test.mjs
 */
import { describe, it, expect } from 'vitest';
import { worldRedact } from '../ops/world-reads.mjs';
import { redact } from '../src/persona/redactor.mjs';

const w = (s) => worldRedact(s).text;

describe('常用词原样过去（走查报的五句和时期名）', () => {
  it.each([
    '2021 年 3 月在新加坡开了自己的工作室',
    '2019 年搬到了一个新的城市',
    '在公司办公室加班到很晚',
    '住进了一个老小区',
    '周末常去楼下的超市',
    '澄工作室',
  ])('%s', (s) => {
    expect(w(s)).toBe(s);
    expect(redact(s).text).toContain('[ADDRESS]'); // 共用脱敏器照旧（分身对外、训练数据等别的调用方不松）
  });

  it.each([
    '我们小区门口新开了一家菜市场',
    '为了省钱自己做饭',
    '在教室里上自习',
    '回家乡过年',
    '去会议室开会',
    '他的手机号换了',
    '手机没电，靠问路走回去的',
    '走到半路下起了雨',
  ])('别的常用说法：%s', (s) => expect(w(s)).toBe(s));

  it('日期与地铁线不当门牌', () => {
    expect(w('2021 年 3 月 5 号去北京')).toBe('2021 年 3 月 5 号去北京');
    expect(w('2021年3月5号去北京')).toBe('2021年3月5号去北京');
    expect(w('26 号那天我们见了面')).toBe('26 号那天我们见了面');
    expect(w('坐 1 号线上班')).toBe('坐 1 号线上班');
    expect(w('I ran 5 miles down the road')).toBe('I ran 5 miles down the road');
  });
});

describe('真地址照旧遮', () => {
  it.each([
    ['住在阳光小区 3 栋 2 单元', ['阳光', '3 栋', '2 单元']],
    ['2021 年 3 月住进阳光小区 3 栋 2 单元', ['阳光', '3 栋', '2 单元']],
    ['搬到了杭州西湖区文三路 138 号', ['西湖区', '文三路', '138']],
    ['和哥哥一起搬到了杭州西湖区文三路', ['西湖区', '文三路']],
    ['公司在浦东新区', ['浦东']],
    ['走在南京路上', ['南京路']],
    ['住在中山一路', ['中山一路']],
    ['新家在 1201 室', ['1201']],
    ['在澄工作室楼下的 5 号楼 2 单元', ['5 号楼', '2 单元']],
    ['Moved to 221 Baker Street last spring', ['221', 'Baker']],
    ['lives at 12 baker street now', ['12 baker']],
    ['Unit #05-12 at Tampines', ['#05-12']],
  ])('%s', (s, gone) => {
    const out = w(s);
    expect(out).toContain('[ADDRESS]');
    for (const g of gone) expect(out).not.toContain(g);
  });

  it('门牌只遮名字和号码，前面的动词留着；连着的 [ADDRESS] 并成一个', () => {
    expect(w('住进阳光苑 3 栋')).toBe('住进[ADDRESS]');
    expect(w('搬到了杭州西湖区文三路 138 号')).not.toMatch(/\[ADDRESS\]\s*\[ADDRESS\]/);
  });
});

describe('共用规则照旧', () => {
  it('邮箱、电话照旧遮；密钥类整段不给', () => {
    expect(w('我的邮箱是 a@b.com，电话 13812345678')).toBe('我的邮箱是 [EMAIL]，电话 [PHONE]');
    expect(worldRedact('我的密码是 123')).toEqual({ text: '', blocked: true });
  });

  it('原文里的私用区字不会被当成占位换回别的词', () => {
    expect(w('城市超市')).toBe('城市超市');
  });

  it('空与非字符串', () => {
    expect(worldRedact('')).toEqual({ text: '', blocked: false });
    expect(worldRedact(null)).toEqual({ text: '', blocked: false });
  });
});
