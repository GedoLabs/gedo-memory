// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (c) 2026 GEDO PTE. LTD.
/**
 * 图像块的两种方言与互转。
 *
 * 仓内**规范形状取 Anthropic 那套** `{type:'image', source:{type:'base64'|'url', …}}`：
 * 对话消息本来就说这门方言（tool_use / tool_result 全是），再引第二套只会让
 * conversation.service 里到处判分支。OpenAI 兼容端点在 **provider 边界上**转成
 * `image_url`（data: URL 或直链），Anthropic 端点原样发。
 *
 * 反向（image_url → image）也留着，因为它修的是一个活着的缺陷：来源导入的 OCR
 * （services/ocr.service.mjs）一直在发 OpenAI 形状，而 `memory.import.ocr` 的降级链
 * 第二跳是 primary＝Anthropic —— 不转的话那一跳必然 400，**兜底从写下那天起就是死的**。
 */

/** data:image/png;base64,xxxx —— 拆回 media_type 与裸 base64。 */
const DATA_URL_RE = /^data:([^;,]+);base64,([\s\S]+)$/;

export function isImageBlock(block) {
  return !!block && (block.type === 'image' || block.type === 'image_url');
}

/** 任意方言 → Anthropic `image` 块；不是图片块返回 null。 */
export function toAnthropicImage(block) {
  if (!block) return null;
  if (block.type === 'image') return block;
  if (block.type !== 'image_url') return null;
  const url = typeof block.image_url === 'string' ? block.image_url : block.image_url?.url;
  if (!url) return null;
  const m = DATA_URL_RE.exec(url);
  return m
    ? { type: 'image', source: { type: 'base64', media_type: m[1], data: m[2] } }
    : { type: 'image', source: { type: 'url', url } };
}

/** 任意方言 → OpenAI `image_url` 块；不是图片块返回 null。 */
export function toOpenAIImage(block) {
  if (!block) return null;
  if (block.type === 'image_url') return block;
  if (block.type !== 'image') return null;
  const src = block.source || {};
  const url = src.type === 'base64'
    ? (src.data ? `data:${src.media_type || 'image/png'};base64,${src.data}` : null)
    : src.url;
  return url ? { type: 'image_url', image_url: { url } } : null;
}

/** 字节 + MIME → 规范图像块（服务端读盘后唯一的构造入口）。 */
export function imageBlockFromBuffer(buffer, mediaType) {
  return {
    type: 'image',
    source: { type: 'base64', media_type: mediaType, data: buffer.toString('base64') },
  };
}

export default { isImageBlock, toAnthropicImage, toOpenAIImage, imageBlockFromBuffer };
