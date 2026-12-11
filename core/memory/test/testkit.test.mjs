// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (c) 2026 GEDO PTE. LTD.
import { describe, it, expect } from 'vitest';
import manifest from '../manifest.mjs';
import { createFake } from '../contract/fake.mjs';
// 测试台还不是包；成包后改成 @gedo/core-testkit
import { createFakeHost } from '../../testkit/fake-host.mjs';

describe('testkit 假宿主', () => {
  it('假实现装在测试台的假宿主上能用（上层模块的测试就是这么拿到 host.modules.memory 的）', async () => {
    const events = [];
    const host = await createFakeHost({ manifest, modules: {} });
    const origEmit = host.emit;
    const memory = createFake({ ...host, emit: (n, p) => { events.push(n); return origEmit?.(n, p); } });
    const { episode } = memory['capture.write']({ userId: 'u1', type: 'important_info', contentRaw: '测试台', writeOrigin: 'test' });
    expect(memory['episodes.search']('u1', '测试台').map((e) => e.id)).toEqual([episode.id]);
    expect(events).toContain('memory.episode_written');
  });
});
