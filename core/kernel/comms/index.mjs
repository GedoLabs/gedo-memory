// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (c) 2026 GEDO PTE. LTD.
/**
 * @gedo/kernel/comms 的公开面：按 core/kernel/contract/public.json 原名导出（实测别的模块今天拿走的符号）。
 * 子模块内部文件可以互相 import；别的模块只许从这里拿。要加导出先加进 public.json 的口径。
 */
export { sendEmail } from './email/client.mjs';
export { isSmsAvailable } from './sms/verify.mjs';
export { sendFeedbackReward } from './email.service.mjs';
// public.json 里 services/email.service.mjs 的符号是 `*`：旧树 10 处 `import * as EmailService`（account / app / avatar / me / memory / ops），
// 一共用到 16 个 send* / verifyUnsubscribeToken。脚手架没把 `*` 展开，这里按原名全量再导出（口径没变，只是补齐）。
export * from './email.service.mjs';
