// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (c) 2026 GEDO PTE. LTD.
/**
 * @gedo/kernel/http 的公开面：按 core/kernel/contract/public.json 原名导出（实测别的模块今天拿走的符号）。
 * 子模块内部文件可以互相 import；别的模块只许从这里拿。要加导出先加进 public.json 的口径。
 */
export { GMP_PACK_MAX_BYTES, MAX_GMP_BYTES, readBodyBuffer, readBodyToTempFile, readFormOrJsonBody, readJsonBody } from './body.mjs';
export { ENABLE_LLM, ROLE, RUNS_API, RUNS_JOBS, writerGateDecision } from './config.mjs';
// RAW_PAGE_CSP 是 §2.2 第③类下沉进内核的常量（原在旧树 lib/page-sandbox.mjs）：uploads 的回发头用它，skills 的壳页反过来从这里拿。
// public.json 记的是「实测今天被拿走的符号」，这一条是搬入时新开的口径（scaffold --kernel 重算时收进去）。
export { RAW_PAGE_CSP } from './csp.mjs';
export { createEmailCodeResponders } from './email-code-responses.mjs';
// memoryWriteAllow（12-22）：手动写入记忆的按人限速，记忆引擎的两条写入路由用；同样是搬入后新开的口径。
export { a2aPushRateAllow, emailCodeRateAllow, memoryWriteAllow, oauthRateAllow, oauthRegisterRateAllow, personaRateAllow, ttsAllow, voiceTranscribeAllow, watchCodeRateAllow, watchPollRateAllow, widgetTokenRateAllow } from './rate-limit.mjs';
export { clientIp, clientKind } from './request.mjs';
export { corsHeaders, sendInternalError, sendJson, sendText, sendVaultLocked } from './respond.mjs';
export { createRouteContext } from './route-context.mjs';
// 上传件回发（11-10 认领；搬自旧树 domains/public/routes.mjs 的 serveUpload 闭包，依赖全注入，由 createKernel 组装进 kernel.http）
export { PAGE_WRAP_MAX_BYTES, createServeUpload, createUploadRoutes, registerPageWrap, uploadDisplayName } from './serve-upload.mjs';
export { createRouter } from './router.mjs';
export { activeSseConns, beginSSE, sendSSE } from './sse.mjs';
export { supportCreateAllow, supportVerifyAllow, unverifiedCapReached } from './support-guard.mjs';
// 12-24：写请求成了以后在总线上说一声（分发器用；「等你确认」听）
export { announceWrite } from './user-wrote.mjs';
export { UPLOADS_DIR, ensureUploadsDir, isActiveUpload, isHtmlUpload, redirectsToObjectStore, sniffImageExt, uploadMimeOf, uploadResponseHeaders } from './uploads.mjs';
