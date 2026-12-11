// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (c) 2026 GEDO PTE. LTD.
/** 图像块两种方言的互转（旧 test/chat-attachment-vision.test.mjs 里的几条）。 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { isImageBlock, toAnthropicImage, toOpenAIImage, imageBlockFromBuffer } from '../../llm/image-blocks.mjs';

test('image_url(data:) → Anthropic base64 source', () => {
  assert.deepEqual(
    toAnthropicImage({ type: 'image_url', image_url: { url: 'data:image/jpeg;base64,QUJD' } }),
    { type: 'image', source: { type: 'base64', media_type: 'image/jpeg', data: 'QUJD' } },
  );
  // image_url 也可以直接是字符串
  assert.deepEqual(toAnthropicImage({ type: 'image_url', image_url: 'data:image/png;base64,QUJD' }).source.media_type, 'image/png');
});

test('image_url(http) → Anthropic url source；Anthropic 块原样返回；非图片块 null', () => {
  assert.deepEqual(toAnthropicImage({ type: 'image_url', image_url: { url: 'https://x/y.png' } }), { type: 'image', source: { type: 'url', url: 'https://x/y.png' } });
  const anth = { type: 'image', source: { type: 'url', url: 'https://x/y.png' } };
  assert.equal(toAnthropicImage(anth), anth);
  assert.equal(toAnthropicImage({ type: 'text', text: 'hi' }), null);
  assert.equal(toAnthropicImage(null), null);
  assert.equal(toAnthropicImage({ type: 'image_url', image_url: {} }), null);
});

test('imageBlockFromBuffer 是规范形状；→ OpenAI image_url(data:)；url source → 直链', () => {
  const block = imageBlockFromBuffer(Buffer.from('ABC'), 'image/png');
  assert.deepEqual(block, { type: 'image', source: { type: 'base64', media_type: 'image/png', data: 'QUJD' } });
  assert.deepEqual(toOpenAIImage(block), { type: 'image_url', image_url: { url: 'data:image/png;base64,QUJD' } });
  assert.deepEqual(toOpenAIImage({ type: 'image', source: { type: 'url', url: 'https://x/y.png' } }), { type: 'image_url', image_url: { url: 'https://x/y.png' } });
  const oa = { type: 'image_url', image_url: { url: 'https://x/y.png' } };
  assert.equal(toOpenAIImage(oa), oa);
  assert.equal(toOpenAIImage({ type: 'image', source: { type: 'base64', media_type: 'image/png', data: '' } }), null);
  assert.equal(toOpenAIImage({ type: 'tool_use', id: 'x' }), null);
});

test('isImageBlock 认两种方言', () => {
  assert.equal(isImageBlock({ type: 'image' }), true);
  assert.equal(isImageBlock({ type: 'image_url' }), true);
  assert.equal(isImageBlock({ type: 'text' }), false);
  assert.equal(isImageBlock(undefined), false);
});
