// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (c) 2026 GEDO PTE. LTD.
import { describe, it, expect } from 'vitest';
import { OPERATIONS } from '../contract/operations.mjs';
import { REGISTRATIONS, INVERTED_CONSUMERS, DIRECT_CONSUMERS } from '../contract/index.mjs';

describe('registrations', () => {
  it('每个操作的每个消费方要么能直接调（层号更高），要么是逆向、由某条登记接走', () => {
    const covered = new Set(REGISTRATIONS.flatMap((r) => r.replaces));
    const missing = [];
    for (const [name, op] of Object.entries(OPERATIONS)) {
      for (const c of op.consumers) {
        if (DIRECT_CONSUMERS.includes(c) || c === 'me') continue;
        expect(INVERTED_CONSUMERS, `${name} <- ${c}`).toContain(c);
        if (!covered.has(name)) missing.push(`${name} <- ${c}`);
      }
    }
    expect(missing).toEqual([]);
  });

  it('登记里写的操作都在契约里，且至少有一个逆向消费方', () => {
    for (const r of REGISTRATIONS) for (const name of r.replaces) {
      expect(OPERATIONS[name], `${r.into}: ${name}`).toBeTruthy();
      expect(OPERATIONS[name].consumers.some((c) => INVERTED_CONSUMERS.includes(c)), `${r.into}: ${name}`).toBe(true);
    }
  });
});
