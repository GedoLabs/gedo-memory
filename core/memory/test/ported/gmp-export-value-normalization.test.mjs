// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (c) 2026 GEDO PTE. LTD.
/**
 * PCP → .gmp 的取值归一契约。
 *
 * 这个文件是一次生产事故的碑：`expertise.domains[].level` 在 PCP 侧是 0–1 浮点
 * （consolidation 提示词写死 `"level": 0.0-1.0`），在 .gmp schema 里却是
 * novice|intermediate|advanced|expert 的字符串枚举。映射层原样透传，于是
 * exporter 的 assertOrWarn 抛错 → **整份导出 500**。凡是攒出过专长领域的账号
 * 全中，只有空档案能导出；web 那边又把错误 catch 掉了，用户看到的是「点了没反应」。
 *
 * 同一类分叉还有第二处：episode 的 source 按 **PCP 的** EPISODE_SOURCES 放行，
 * 而 PCP 比 .gmp 多一个 'import'（来源中心）。这些条目进得了包、过不了逐条校验，
 * 于是被静默丢掉——实测一个账号 54 条丢 36 条，只留一行 warning。
 *
 * 所以守的是同一条纪律：**映射层必须是全函数**——认得出就归一，认不出就丢字段
 * （或落 extra），绝不把 schema 会拒的值往外送；枚举一律从权威 schema 派生，
 * 不维护平行副本。
 *
 * Run: npx vitest run test/ported/gmp-export-value-normalization.test.mjs
 *
 */

import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { Store } from '../helpers/ported-host.mjs';
import { buildPack } from '../../src/gmp/exporter.mjs';
import { validate, SCHEMAS } from '../../src/gmp/schemas.mjs';
import {
  pcpProfileToGmpIdentity,
  pcpProfileToGmpSemantic,
  pcpEpisodeToGmpEpisode,
  gmpToPcpProfile,
} from '../../src/gmp/pcp-mapping.mjs';
import { updateProfile, addEpisode } from '../../src/memory/memory-file.service.mjs';

const store = Store();
let user;

beforeAll(() => {
  user = store.createUser({ email: `gmp-norm-${Math.random().toString(36).slice(2, 8)}@example.com` });
});
afterAll(async () => { if (user) await store.wipeUser(user.id); });

const idOf = (ci) => pcpProfileToGmpIdentity({ core_identity: ci });

describe('expertise.level：PCP 浮点 → .gmp 枚举', () => {
  it('四档按等分落桶，边界含下不含上', () => {
    const domains = [
      { domain: 'a', level: 0 }, { domain: 'b', level: 0.24 },
      { domain: 'c', level: 0.25 }, { domain: 'd', level: 0.49 },
      { domain: 'e', level: 0.5 }, { domain: 'f', level: 0.74 },
      { domain: 'g', level: 0.75 }, { domain: 'h', level: 1 },
    ];
    const out = idOf({ expertise: { domains } });
    expect(out.expertise.domains.map(d => d.level)).toEqual([
      'novice', 'novice', 'intermediate', 'intermediate',
      'advanced', 'advanced', 'expert', 'expert',
    ]);
    expect(validate('identity', out).valid).toBe(true);
  });

  it('level=0 不再被当成"没有值"丢掉（旧写法 `d.level ?` 会吞掉 0）', () => {
    const out = idOf({ expertise: { domains: [{ domain: 'x', level: 0 }] } });
    expect(out.expertise.domains[0].level).toBe('novice');
  });

  it('已是枚举串的旧数据原样保留；认不出的值丢掉 level 而不是丢掉整条', () => {
    const out = idOf({ expertise: { domains: [
      { domain: 'legacy', level: 'advanced' },
      { domain: 'garbage', level: '魔法' },
    ] } });
    expect(out.expertise.domains).toEqual([
      { domain: 'legacy', level: 'advanced' },
      { domain: 'garbage' },
    ]);
    expect(validate('identity', out).valid).toBe(true);
  });

  it('导出→回灌→再导出 稳定（枚举取各档中点换回浮点）', () => {
    const domains = [{ domain: 'a', level: 0.88 }, { domain: 'b', level: 0.35 }];
    const first = idOf({ expertise: { domains } });
    const pcp = gmpToPcpProfile(first, pcpProfileToGmpSemantic({}));
    const again = pcpProfileToGmpIdentity(pcp);
    expect(again.expertise.domains).toEqual(first.expertise.domains);
    // 回灌后必须还是数字：下游 context-builder 会算 level*100，字符串出 NaN%
    for (const d of pcp.core_identity.expertise.domains) {
      expect(typeof d.level).toBe('number');
      expect(Number.isFinite(Math.round(d.level * 100))).toBe(true);
    }
  });
});

describe('其余枚举 / 格式字段不得原样透传', () => {
  it('自由文本的 preferences.communication_style 不冒充 preferred_tone', () => {
    const bad = idOf({ preferences: { communication_style: '简洁直接' } });
    expect(bad.communication).toBeUndefined();
    expect(validate('identity', bad).valid).toBe(true);
    // 恰好落在枚举里的旧值仍然认
    const good = idOf({ preferences: { communication_style: 'Direct' } });
    expect(good.communication.preferred_tone).toBe('direct');
  });

  it('cognition 枚举、0-1 数值、MBTI、BCP-47 语言标签各自归一', () => {
    const out = idOf({
      cognition: { learning_style: 'telepathic', reasoning_mode: 'MIXED', decision_speed: 4.2 },
      communication: { verbosity: -1, languages: ['zh-CN', 'Chinese', 'EN'] },
      personality: { mbti_proxy: 'intj-a' },
    });
    expect(out.cognition.learning_style).toBeUndefined();
    expect(out.cognition.reasoning_mode).toBe('mixed');
    expect(out.cognition.decision_speed).toBe(1);
    expect(out.communication.verbosity).toBe(0);
    expect(out.communication.languages).toEqual(['zh-CN', 'en']);
    expect(out.personality.mbti_proxy).toBe('INTJ');
    expect(validate('identity', out).valid).toBe(true);
  });

  it('超长文本按 schema 上限截断，不靠 schema 来拒', () => {
    const out = idOf({ name: 'n'.repeat(500), north_star: 's'.repeat(9999), traits: ['t'.repeat(200)] });
    expect(out.name.length).toBe(128);
    expect(out.north_star.length).toBe(512);
    expect(out.traits[0].length).toBe(64);
    expect(validate('identity', out).valid).toBe(true);
  });

  it('cross_dimension_patterns.dimensions 过滤后为空则整个不落（schema minItems:1）', () => {
    const out = pcpProfileToGmpSemantic({ semantic_memory: {
      cross_dimension_patterns: [{ pattern: 'p', dimensions: ['not_a_dimension'] }],
    } });
    expect(out.cross_dimension_patterns[0].dimensions).toBeUndefined();
    expect(validate('semantic', out).valid).toBe(true);
  });

  it('milestone 的 impact/ts 认不出就丢，不整条否掉', () => {
    const out = pcpProfileToGmpSemantic({ semantic_memory: {
      milestone_events: [{ event: 'e', impact: 'catastrophic', ts: '去年某天' }],
    } });
    expect(out.milestone_events[0]).toEqual({ event: 'e' });
    expect(validate('semantic', out).valid).toBe(true);
  });
});

describe('episode 的枚举按 .gmp schema 判，不按 PCP 判', () => {
  it('PCP 独有的 source=import 不再让整条 episode 被丢掉', () => {
    const out = pcpEpisodeToGmpEpisode({
      id: '11111111-1111-4111-8111-111111111111',
      type: 'important_info', content_raw: '来自导入的一条', source: 'import',
      created_at: new Date().toISOString(),
    });
    expect(validate('episode', out).valid).toBe(true);
    expect(out.source).toBeUndefined();          // 不伪造一个枚举值
    expect(out.extra.pcp_source).toBe('import'); // 原值留在扩展位
  });

  it('两套枚举必须由 schema 派生：schema 认的 source 一个都不能被吞', () => {
    for (const src of SCHEMAS.episode.properties.source.enum) {
      const out = pcpEpisodeToGmpEpisode({
        id: '22222222-2222-4222-8222-222222222222',
        type: 'key_event', content_raw: 'x', source: src,
        created_at: new Date().toISOString(),
      });
      expect(out.source).toBe(src);
      expect(validate('episode', out).valid).toBe(true);
    }
  });

  it('system_tags / decay_class / reminder_date 认不出就丢字段', () => {
    const out = pcpEpisodeToGmpEpisode({
      id: '33333333-3333-4333-8333-333333333333',
      type: 'date_reminder', content_raw: 'x',
      system_tags: ['goal_related', 'made_up'], decay_class: 'forever',
      reminder_date: '2026-03-04T05:06:07.000Z',
      created_at: new Date().toISOString(),
    });
    expect(out.system_tags).toEqual(['goal_related']);
    expect(out.decay_class).toBeUndefined();
    expect(out.reminder_date).toBe('2026-03-04');
    expect(validate('episode', out).valid).toBe(true);
  });
});

describe('端到端：真实形状的档案导得出来', () => {
  it('浮点 level + import 来源的账号能导出完整的包，零 warning', async () => {
    updateProfile(user.id, {
      core_identity: {
        name: '测试用户',
        expertise: { domains: [{ domain: 'AI 产品设计', level: 0.88 }, { domain: '系统架构', level: 0.45 }] },
        preferences: { communication_style: '简洁直接' },
      },
    });
    addEpisode(user.id, { type: 'important_info', contentRaw: '导入来的记忆', source: 'import' });
    addEpisode(user.id, { type: 'key_event', contentRaw: '聊出来的记忆', source: 'chat' });

    const { manifest, warnings } = await buildPack(user.id, { displayName: 'e2e' });
    expect(warnings).toEqual([]);          // 一条都不许被静默丢掉
    expect(manifest.stats.episodes).toBe(2);
  });
});
