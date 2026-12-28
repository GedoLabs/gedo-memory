// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (c) 2026 GEDO PTE. LTD.
/**
 * @gedo/kernel/platform 的公开面：按 core/kernel/contract/public.json 原名导出（实测别的模块今天拿走的符号）。
 * 子模块内部文件可以互相 import；别的模块只许从这里拿。要加导出先加进 public.json 的口径。
 */
export { compareFigure, hoursFigure, listFigure, progressFigure, quoteFigure, rescheduleDaypart, shortDate, shortDateRange, sparkFigure, statFigure, timelineFigure, trailFigure, weekFigure } from './brief-figures.mjs';
export { dayKeyOf, daysBetween, naturalWindow, parsePeriodKey, periodKeyOfDay, periodLabel, previousPeriodKey, shiftDay, weekdayOf } from './brief-period.mjs';
export { agentBridge, bindAgentBridge } from './agent-bridge.mjs';
export { aiConsentState, aiSharingDeclined, assertAiSharingAllowed, isAiConsentRequiredError, setAiConsent } from './ai-consent.mjs';
export { appendAnalyticsEvent } from './analytics-store.mjs';
export { clipAtWord } from './clip-text.mjs';
export { normalizeCountry, renderCrisisBlock, renderVisitorCrisisBlock } from './crisis-lines.mjs';   // 11-24 危机热线：chat 的 chat.crisis_line 块；12-24 加通话的写法、分身访客那一段
export { getCloudHook, registerCloudHook } from './cloud-hooks.mjs';
export { LIFE_DIMENSIONS } from './constants.mjs';
export { enqueueCompensation, startCompensator, stopCompensator } from './credential-compensator.mjs';
export { captureDedupKey, captureText, diceCoefficient, factValuesConflict, factValuesDiffer, isNearDuplicate, isSameFact, normalizeForDedup, numbersOrDatesDiffer } from './dedup.mjs';   // factValuesDiffer：11-16 memory 车道点名
export { isCloud, isOSS } from './edition.mjs';
export { default as edition } from './edition.mjs';   // 旧树 import default
export { classifyFailure, failureReason } from './failure-reason.mjs';
export { UPLOAD_PREFIX, exchangeForOpenLink, heldUploadName, isPrivateUploadName, signUploadUrl, signUploadsDeep, stripUploadSignature, uploadNameFromPath, verifyUploadSignature } from './file-access.mjs';
export { getAllFlags, goalsEmergeMode, isEnabled, roleLooksFor, shellV3For, taskCloseoutMode } from './flags.mjs';
export { detectPlacesInText, lookupPlace } from './geo/cities.mjs';
export { abortIdempotent, beginIdempotent, normalizeRequestId, settleIdempotent } from './idempotency.mjs';
export { normalizeLang, outputLanguageDirective, replyLanguageDirective } from './language.mjs';
export { errorForLog, logSnippet } from './log-snippet.mjs';
export { extractMarkdownTables, markdownTitle, markdownToHtml, stripCardFences } from './markdown-html.mjs';
export { hasContentCredentials, probeImageSize, probePdfPages } from './media-probe.mjs';
export { deleteObject, getObject, isObjectStoreConfigured, putObject } from './object-store.mjs';
export { publicBaseHealth } from './public-base.mjs';
export { readActiveUser, writeActiveUser } from './redis-active-store.mjs';
export { closeRedisClient, getRedisClient, isRedisAvailable } from './redis-client.mjs';
export { deleteCredentialCache, readCredentialCache, updateCredentialCachePassword, writeCredentialCache } from './redis-credential-cache.mjs';
export { parseRobots, robotsVerdict } from './robots.mjs';
export { inRollout } from './rollout.mjs';
// 12-17 运行时配置（运营台开关页 #switches，ADMIN_CONSOLE_1_0 §4.7）：登记表、按项读（快照 30 秒）、process.env 的运行时视图、开关页的一览与改动
export { registerRuntimeConfigItems, runtimeConfigItems, RUNTIME_CONFIG_COLLECTIONS, RUNTIME_CONFIG_TTL_MS, RUNTIME_CONFIG_AUDIT_ACTIONS, bindRuntimeConfigSource, invalidateRuntimeConfig, runtimeConfigItem, runtimeEnv, runtimeRaw, runtimeValue, runtimeSource, validateRuntimeValue, describeRuntimeConfig, planRuntimeConfigChange, runtimeConfigStoreMethods, registerRuntimeConfigStoreSlice } from './runtime-config.mjs';
export { isWebUrl } from './safe-link.mjs';
export { findSensitiveSpans, scrubSensitive } from './sensitive-spans.mjs';
export { scrubSensitiveArgs } from './sensitive-args.mjs';   // 工具入参层再擦一次（12-06，1.0 收口 E2）：运行时对 scrubArgs 的工具用它
export { FALLBACK_TIMEZONE, accountTimezone, isValidTimeZone, resolveNow, toWallClock, tzOffsetMs, wallClockToUtcIso, weekdayInTz } from './timezone.mjs';
export { weekNote, weekRanges } from './week-note.mjs';
export { sentenceCaseTitle } from './title-case.mjs';
export { deleteUploadBlob, listUploads, parseRange, readUploadBuffer, resolveUploadForServe, statUploadBlob, writeLocalUpload, writeUploadBlob } from './upload-blobs.mjs';
export { runSerial, isBusy, _resetUserSerial, _stats } from './user-serial.mjs';   // isBusy / _resetUserSerial / _stats：11-16 memory 车道点名（记忆的按人串行适配器改成再导出，与旧树并成一张锁表）
export { GEDO_BOT_UA, assertPublicHost, fetchPublicUrl, isPrivateIp } from './web-fetch.mjs';
// 12-06 受保护出站（SSRF 计划第 1b 批第 1 步）：拨号时校验的 fetch / dispatcher，地址判定转出契约那一页
export { EgressBlockedError, createGuardedLookup, egressPolicyFromEnv, guardedDispatcher, guardedFetch, isEgressBlockedError, makeGuardedFetch, preflightEgressUrl, addressVerdict, hostnameVerdict, isBlockedAddress, isBlockedHostname } from './guarded-egress.mjs';
export { cellValue, writeCsv, writeXlsx } from './xlsx-writer.mjs';
export { scrubFields, scrubSecrets } from './secret-scrub.mjs';
