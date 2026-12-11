// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (c) 2026 GEDO PTE. LTD.
/** @memory-adapter kernel — 旧树：内核 platform 子模块的原名再导出（11-16 起不再抄一份：此前整份抄来的那几个函数与内核的逐字相同，scripts 对过）。*/
export { abortIdempotent, beginIdempotent, normalizeRequestId, settleIdempotent } from '../../../kernel/platform/index.mjs';
