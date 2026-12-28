// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (c) 2026 GEDO PTE. LTD.
/**
 * @gedo/kernel/llm 的公开面：按 core/kernel/contract/public.json 原名导出（实测别的模块今天拿走的符号）。
 * 子模块内部文件可以互相 import；别的模块只许从这里拿。要加导出先加进 public.json 的口径。
 *
 * 第 1 轮另加的四个口（方案 §2.2 ② 端口注入 / §2.4 注册表 / §4 运行时契约；public.json 待补）：
 *   registerKeyProvider（自带模型密钥，sovereignty 登记）· registerLlmTasks / listTasks（各模块 llm-tasks.mjs 登记）·
 *   registerStrictSchema / strictSchemaFor（严格 schema 随任务登记）· stream / createStream（host.kernel.llm.stream）。
 */
export { AnthropicProvider } from './anthropic.provider.mjs';
export { ClaudeFastProvider, claudeFastLaneEnabled } from './claude-fast.provider.mjs';
export { imageBlockFromBuffer } from './image-blocks.mjs';
export { IMAGE_COST_USD, IMAGE_MODEL_EDIT, IMAGE_MODEL_GENERATE, createImageProvider } from './image.provider.mjs';
export { parseLLMJson } from './json-utils.mjs';
export { isDeepLaneConfigured } from './lanes.mjs';
export { OpenAIEnhancedProvider } from './openai-enhanced.provider.mjs';
export { createLLMProvider } from './provider.mjs';
export { applyProxy, makeProxyAgent, resolveProxyUrl, proxyFetchFor } from './proxy.mjs';
export { getLLMRouter, resolveApiKey, withoutOwnKeys, ownKeysBypassed, connectionInUse, stepwise } from './router.mjs';
export { maybeRunShadow } from './shadow.mjs';
export { getTask, isSovereignMode, registerTasks, taskOwner, registerLlmTasks, listTasks } from './tasks.mjs';
export { ADAPTER_NAME_RE, twinEndpointConfig } from './twin.provider.mjs';
export { createUsageAccumulator, normalizeUsage } from './usage-accumulator.mjs';
export { registerStrictSchema, strictSchemaFor } from './strict-schemas.mjs';
export { registerKeyProvider } from './key-provider.mjs';
export { stream, createStream } from './stream.mjs';
// 新写（12-13，统计计划第 4 步）：路由出口的用量账——sink 由组合根登记（account 落一行），归属经 withUsageAttribution / opts.attribution
export { registerUsageLedger, withUsageAttribution, currentUsageAttribution, estimateTokensFromText, LEDGER_CALLER, meterUsage, METER_KINDS, meterEmbedding, EMBED_FEATURE } from './ledger.mjs';
// GET /v1/llm/status（旧 domains/llm/routes.mjs）：组合根经 kernel.llm.createRoutes() 挂（11-10 真组合时补上门面）
export { createRoutes as createLlmRoutes } from './routes.mjs';
// 新写：工具表二段式——编排层打 defer 标、执行 load_tools、看灰度 TOOL_DEFER_USERS 用这几件
export { LOAD_TOOLS, DEFER_MARK, toolReferenceContent, isToolReferenceContent, toolDeferFor } from './tool-defer.mjs';
export { supportsToolDefer } from './lanes.mjs';
// 新写：第三方模型接入——sovereignty 用用户的密钥和地址建 provider
export { createConnectionProvider } from './connection.provider.mjs';
export { createConnectionFetch } from './connection-transport.mjs';
export { canonicalModelName, connectionErrorCode, CONNECTION_ERROR_CODES } from '../contract/model-connection.mjs';
