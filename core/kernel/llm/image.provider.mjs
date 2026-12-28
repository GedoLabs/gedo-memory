// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (c) 2026 GEDO PTE. LTD.
/**
 * 图像生成 provider（OpenAI gpt-image）—— 分身立绘定制管线专用。
 *
 * 刻意不进对话 LLM router：生图是独立调用面（长耗时、按张计费、无流式），
 * 混进 chat 路由只会互相拖累。Provider 选型
 * （OpenAI 为既有子处理器，零新 DPA —— Luna 拍板同款判据）。
 *
 * 直接请求 webp 输出（output_format），运行时零图像处理依赖（不引 sharp）。
 * 代理语义与对话 provider 一致：OPENAI_PROXY 显式配置才走代理，生产直连。
 */

import { fetch as undiciFetch, FormData as UndiciFormData } from 'undici';
import { resolveProxyUrl, maskProxy, makeProxyAgent } from './proxy.mjs';
// 出站同意闸调用时取用（platform/ai-consent 在 import 期就连 store 引擎；见 ./outbound-guard.mjs）
import { guardOutbound } from './outbound-guard.mjs';

const API_BASE = 'https://api.openai.com/v1';
/**
 * 生成与编辑分开选型（2026-09-12 从 gpt-image-1 升级）。同族两个变体**同价**，
 * 差别只在取舍：flare 是快档（官方口径：比 gpt-image-2 低 50% 延迟），
 * sunburst 是精修档（编辑精度优先，更慢）。本管线正好是两种活：
 *   · hero 立绘 = 一次成图，用户在等 → flare
 *   · 各状态与方形头像 = 以 hero 为参考图做编辑、要的是**角色一致性** → sunburst
 * 2026-12-22 升到 2.6：同价、同两个接口，生成 7.9s、编辑 15.8s，各真打过一张（medium），参数照旧收。下面这句实测与 IMAGE_COST_USD 的 token 数仍是 2.5 上量的。
 * 实测两者都吃我们既有的整套参数（moderation:'low' / webp / output_compression /
 * quality / 1024x1536），一个字没改。生成 13.5s、编辑 19.8s。
 */
export const IMAGE_MODEL_GENERATE = 'gpt-image-2.6-flare';
export const IMAGE_MODEL_EDIT = 'gpt-image-2.6-sunburst';

/**
 * 单张成本估算（美元）。进 recordUsage 的 estimatedCostUsd → 成本桶自动折算扣点
 * （usage-credits §8.3），价目变动只改这里，不碰计费表。
 *
 * 2026-09-12 按 gpt-image-2.5 重定，数字是**真打一次读 usage 折算的**，不是估的：
 * 该族按 token 计价（文本入 $5 / 图入 $8 / 图出 $30 per 1M），实测出图 token
 * 1024×1536 high=1372 / medium=343，1024×1024 medium=439；编辑还要加参考图的
 * 图入 1536 token（≈$0.0123）。据此：
 *   high        hero：生成 $0.041；带参考照片时走编辑 +$0.012 → 取 0.055 兜住两种路径
 *   medium      状态图（编辑 1024×1536）：$0.0123 + $0.0103 = $0.0227 → 取 0.025
 *   squareMedium 方形头像（编辑 1024×1024）：$0.0123 + $0.0132 = $0.0255 → 取 0.028
 * 一律向上取整一档：低估要自己掏钱，高估只是保守一点。
 * 旧表（high 0.25 / medium 0.07 / squareMedium 0.042）是 gpt-image-1 的按张价，
 * 新模型便宜得多 —— 不改这里等于每张多扣用户三到五倍的点。
 * `low` 一并删掉：全仓（src + test）没有任何消费点，留着只会是下一个过期的数字。
 */
export const IMAGE_COST_USD = { high: 0.055, medium: 0.025, squareMedium: 0.028 };

export function createImageProvider({
  apiKey = process.env.OPENAI_API_KEY,
  proxyUrl,
} = {}) {
  const resolved = resolveProxyUrl({ explicitEnvVar: 'OPENAI_PROXY', configProxyUrl: proxyUrl });
  let dispatcher = null;
  if (resolved) {
    try {
      dispatcher = makeProxyAgent(resolved);   // 一律 HTTP/1.1，原因见 proxy.mjs
      console.log(`[image-provider] Routing via proxy ${maskProxy(resolved)}`);
    } catch (err) {
      console.warn(`[image-provider] Proxy init failed (${err.message}); using direct connection`);
    }
  }
  // undici 的 ProxyAgent 只能配 undici 自己的 fetch（见 proxy.mjs 模块头 gotcha）。
  const doFetch = dispatcher
    ? (url, opts) => undiciFetch(url, { ...opts, dispatcher })
    : (url, opts) => fetch(url, opts);
  // 同一 gotcha 的第二半：npm-undici 的 fetch 只认 npm-undici 自己的 FormData
  // （跨包 instanceof 失败会把 body 当字符串发成 text/plain → 400）。实测踩过。
  const FormDataImpl = dispatcher ? UndiciFormData : FormData;

  async function requestImage(endpoint, payload) {
    // 描述与参考照交给 OpenAI：拒绝过第三方 AI 共享的人不发（platform/ai-consent，经 outbound-guard）。
    await guardOutbound();
    const isForm = payload instanceof FormDataImpl;
    const res = await doFetch(`${API_BASE}${endpoint}`, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${apiKey}`,
        ...(isForm ? {} : { 'content-type': 'application/json' }),
      },
      body: isForm ? payload : JSON.stringify(payload),
      // 单张生成 30–90s 属正常；3 分钟仍无响应按失败处理，别让任务悬死。
      signal: AbortSignal.timeout(180_000),
    });
    if (!res.ok) {
      const text = (await res.text().catch(() => '')).slice(0, 400);
      const err = new Error(`image_api_${res.status}`);
      err.detail = text;
      // provider 内置安全拦截（400 + moderation 字样）单列错误码，前端好提示改写。
      if (res.status === 400 && /moderation|safety|content_policy/i.test(text)) err.code = 'blocked_by_safety';
      throw err;
    }
    const json = await res.json();
    const b64 = json?.data?.[0]?.b64_json;
    if (!b64) throw new Error('image_api_empty');
    return Buffer.from(b64, 'base64');
  }

  return {
    isAvailable: () => !!apiKey,

    /** 文生图 → webp Buffer。 */
    async generate(prompt, { size = '1024x1536', quality = 'medium' } = {}) {
      return requestImage('/images/generations', {
        model: IMAGE_MODEL_GENERATE, prompt, size, quality,
        // provider 侧输出审核调低（实测 'auto' 会误杀茶道师傅这类无害题材）；
        // 真正的发布闸是我们自己的 moderateImage 复检（红线不动）。
        moderation: 'low',
        output_format: 'webp', output_compression: 85, n: 1,
      });
    },

    /** 参考图编辑（保角色一致性）→ webp Buffer。 */
    async edit(referenceBuffer, prompt, { size = '1024x1536', quality = 'medium' } = {}) {
      const form = new FormDataImpl();
      form.append('model', IMAGE_MODEL_EDIT);
      form.append('image[]', new Blob([referenceBuffer], { type: 'image/webp' }), 'reference.webp');
      form.append('prompt', prompt);
      form.append('size', size);
      form.append('quality', quality);
      form.append('output_format', 'webp');
      form.append('output_compression', '85');
      return requestImage('/images/edits', form);
    },

    /**
     * 文本审核（omni-moderation，免费）。API 故障时 fail-open（返回 flagged:false
     * 并大声记日志）—— 生图端仍有 provider 内置安全兜底；flagged 时 fail-closed。
     */
    async moderateText(text) {
      // 审核也是把内容交给 OpenAI。放在 try 外：这里 fail-open 的是「审核服务挂了」，不是「不许发」。
      await guardOutbound();
      try {
        const res = await doFetch(`${API_BASE}/moderations`, {
          method: 'POST',
          headers: { authorization: `Bearer ${apiKey}`, 'content-type': 'application/json' },
          body: JSON.stringify({ model: 'omni-moderation-latest', input: String(text).slice(0, 4000) }),
        });
        if (!res.ok) throw new Error(`moderation_${res.status}`);
        const json = await res.json();
        const r = json?.results?.[0];
        return { flagged: !!r?.flagged, categories: r?.categories || {} };
      } catch (err) {
        console.error('[image-provider] text moderation unavailable, failing open:', err?.message);
        return { flagged: false, categories: {}, unavailable: true };
      }
    },

    /**
     * 图像审核（omni-moderation 收 data URL）。公开曝光面红线：flagged 即废图。
     * API 故障 fail-open 同上（生成端已有内置安全层）。
     */
    async moderateImage(buffer) {
      await guardOutbound();
      try {
        const res = await doFetch(`${API_BASE}/moderations`, {
          method: 'POST',
          headers: { authorization: `Bearer ${apiKey}`, 'content-type': 'application/json' },
          body: JSON.stringify({
            model: 'omni-moderation-latest',
            input: [{
              type: 'image_url',
              image_url: { url: `data:image/webp;base64,${buffer.toString('base64')}` },
            }],
          }),
        });
        if (!res.ok) throw new Error(`moderation_${res.status}`);
        const json = await res.json();
        const r = json?.results?.[0];
        return { flagged: !!r?.flagged, categories: r?.categories || {} };
      } catch (err) {
        console.error('[image-provider] image moderation unavailable, failing open:', err?.message);
        return { flagged: false, categories: {}, unavailable: true };
      }
    },
  };
}
