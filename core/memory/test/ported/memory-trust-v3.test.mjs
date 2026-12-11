// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (c) 2026 GEDO PTE. LTD.
/**
 * 信任面 V3：来源隐私分级 / 识别警告 / 复盘依据与两区。
 *
 * 三件事各自守的那条线：
 *   隐私分级 —— **宁可判低不判高**。误判 sensitive 会让一份正常资料静默失去 AI
 *                能力，用户只会看到「它怎么读不懂我传的东西」，比漏判更难发现；
 *                所以只有形状明确的证件号/卡号/凭据才升到 sensitive。
 *   识别警告 —— 解析**成功了但打了折扣**要说出来（不拦）；而旧版 .doc 这种
 *                「会解析成一堆乱码却不报错」的必须拦——静默的成功比失败更坏。
 *   复盘     —— 「我的补充」是用户的：AI 重新生成整段替换 AI 区，**碰不到它**。
 *                依据指纹算的是内容不是 id——记录被编辑过，依据就算变了。
 *
 * Run: npx vitest run test/ported/memory-trust-v3.test.mjs
 *
 * 复盘（createReview / updateReview）归 tasks；随之去掉 Store / wipeUserMemory 与建用户的小工具（只有那一组在用）。
 */
import { describe, it, expect } from 'vitest';
import {
  detectPrivacyLevel, mayProcessWithAI, mayLeaveToPersona, normalizePrivacyLevel, PRIVACY_LEVELS,
} from '../../src/memory/source-privacy.mjs';
import { parseSourceInput, WARNINGS } from '../../src/services/source-parsers/index.mjs';

describe('来源隐私分级（§7 K-1）', () => {
  it('形状 + 校验位 + 语境都对上的证件 / 卡号 → sensitive', () => {
    const cases = [
      ['身份证号 110101199003074514 请核对', 'cn_id'],
      ['卡号 6222 0202 0001 2345 670', 'bank_card'],
      ['my visa card number is 4111 1111 1111 1111', 'bank_card'],
      ['护照号 E12345678，下周出发要用', 'passport'],
    ];
    for (const [text, reason] of cases) {
      const r = detectPrivacyLevel(text);
      expect(r.level, text.slice(0, 12)).toBe('sensitive');
      expect(r.reasons).toContain(reason);
    }
  });

  it('⟨09-30⟩ 撞了形状但不是证件 / 卡号的 → 不升 sensitive（普通会话里到处都是）', () => {
    for (const text of [
      '身份证号 110101199003074512',             // 校验位不对
      '会议定在 2026-09-30 2026-10-05 之间',      // 两个日期连起来 16 位，恰好还过 Luhn
      '时间戳 1790723152628 与 1790723152629',
      'ISBN 978-7-111-54742-6',
      '订单号 4111 1111 1111 1111',               // 过 Luhn，但附近没有卡号语境
      'E12345678 是这台机器的型号',               // 护照形状，没有护照语境
    ]) {
      expect(detectPrivacyLevel(text).level, text).not.toBe('sensitive');
    }
  });

  it('⟨09-30⟩ 病历与凭据降到 private：前者要 AI 读懂，后者先清洗再入档', () => {
    for (const [text, reason] of [
      ['这是我的诊断证明，医生说……', 'medical'],
      ['-----BEGIN RSA PRIVATE KEY-----\nMIIE\n-----END RSA PRIVATE KEY-----', 'credential'],
      ['我的 key 是 sk-abcdefghijklmnopqrstuv，别外传', 'credential'],
    ]) {
      const r = detectPrivacyLevel(text);
      expect(r.level, text.slice(0, 12)).toBe('private');
      expect(r.reasons).toContain(reason);
    }
  });

  it('只有关键词的敏感话题 → private，不升 sensitive（误判的代价不对称）', () => {
    for (const text of ['这是我的体检安排', '劳动合同条款讨论', '手机号 13800138000', '银行流水导出']) {
      expect(detectPrivacyLevel(text).level, text).toBe('private');
    }
  });

  it('普通资料 → normal', () => {
    expect(detectPrivacyLevel('一篇关于分布式系统的笔记，讲了 Raft 与 Paxos').level).toBe('normal');
    expect(detectPrivacyLevel('').level).toBe('normal');
  });

  it('sensitive 默认不发模型；用户显式允许后可发', () => {
    expect(mayProcessWithAI({ privacy_level: 'sensitive' })).toBe(false);
    expect(mayProcessWithAI({ privacy_level: 'sensitive', ai_processing_allowed: true })).toBe(true);
    expect(mayProcessWithAI({ privacy_level: 'normal' })).toBe(true);
    // 显式禁止压过档位：normal 也能被用户按住
    expect(mayProcessWithAI({ privacy_level: 'normal', ai_processing_allowed: false })).toBe(false);
    expect(mayProcessWithAI(null)).toBe(true);
  });

  it('private 与 sensitive 都不进对外分身（红线延伸）', () => {
    expect(mayLeaveToPersona({ privacy_level: 'private' })).toBe(false);
    expect(mayLeaveToPersona({ privacy_level: 'sensitive' })).toBe(false);
    expect(mayLeaveToPersona({ privacy_level: 'normal' })).toBe(true);
  });

  it('脏值落 normal 会泄露，所以钳制到白名单', () => {
    expect(normalizePrivacyLevel('whatever')).toBe('normal');
    for (const l of PRIVACY_LEVELS) expect(normalizePrivacyLevel(l)).toBe(l);
  });
});

describe('识别警告（§7 K-3）', () => {
  it('OCR 出来的正文一律带警告——它是识别不是读取', async () => {
    // 1×1 PNG：走图片分支，OCR 由参数注入（parsers 本身零 LLM 依赖）
    const PNG = Buffer.from(
      'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==',
      'base64',
    );
    const r = await parseSourceInput({
      buffer: PNG, type: 'file', filename: 'scan.png', ocr: async () => '识别出来的一段字',
    });
    expect(r.kind).toBe('doc');
    expect(r.warnings).toContain(WARNINGS.OCR_FALLBACK);
  });

  it('JSON 结构没认出来只拼字符串 → 说清楚它降级了', async () => {
    const buf = Buffer.from(JSON.stringify({ a: '第一段有点长的文字', b: { c: '第二段也有点长的文字' } }), 'utf8');
    const r = await parseSourceInput({ buffer: buf, type: 'file', filename: 'weird.json' });
    expect(r.kind).toBe('doc');
    expect(r.warnings).toContain(WARNINGS.JSON_FLATTENED);
  });

  it('正常文档不带警告——恒亮的警告等于没有警告', async () => {
    const r = await parseSourceInput({ buffer: Buffer.from('# 标题\n\n正文若干。', 'utf8'), type: 'file', filename: 'a.md' });
    expect(r.warnings ?? []).toEqual([]);
  });

  it('旧版 .doc 必须报错，**不许**当 UTF-8 乱码放过去', async () => {
    // OLE2 复合文档魔数 + 一段二进制：不拦的话它会「解析成功」，
    // 一路乱码进分块、进提取、进向量，而且没有任何报错。
    const ole2 = Buffer.concat([
      Buffer.from([0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1]),
      Buffer.from(Array.from({ length: 256 }, (_, i) => i % 256)),
    ]);
    const err = await parseSourceInput({ buffer: ole2, type: 'file', filename: 'old.doc' }).catch((e) => e);
    expect(err).toBeInstanceOf(Error);
    expect(err.code).toBe('LEGACY_OFFICE_FORMAT');
  });
});
