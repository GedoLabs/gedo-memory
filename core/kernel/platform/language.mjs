// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (c) 2026 GEDO PTE. LTD.
/**
 * Shared language-directive helpers for LLM system prompts.
 *
 * The product supports zh/en/ja UI locales (see web/i18n/routing.ts) and
 * persists the user's choice in settings.language (store.mjs). Historically
 * every system prompt across conversation/planner/persona/memory-engine
 * services hardcoded a Chinese-language instruction, so the model always
 * replied in Chinese regardless of the user's chosen language. These two
 * helpers are the single place that turns a language code into a model
 * directive — call sites just interpolate the result into their prompt.
 *
 * Two flavors:
 *   - replyLanguageDirective: for back-and-forth chat. Soft default + follows
 *     the user if they switch languages mid-conversation (mirrors how a
 *     bilingual person would behave).
 *   - outputLanguageDirective: for one-shot structured generation (plans,
 *     narratives, JSON fields) where there's no conversational turn to
 *     follow — it's a hard "write everything in X" instruction.
 */

const SUPPORTED = ['zh', 'en', 'ja'];

// 兜底默认英文（English-first）：账号未显式设置 / 值非法时回落 en。
// 明确设为 zh 或 ja 的账号不受影响。见 memory: i18n-default-en-principle。
export function normalizeLang(lang) {
  return SUPPORTED.includes(lang) ? lang : 'en';
}

export function replyLanguageDirective(lang) {
  switch (normalizeLang(lang)) {
    case 'en':
      return 'Default to replying in English. Judge the user\'s language only from what the user wrote themselves, never from system-provided material such as <turn_context>, recalled memories or tool results, which may be in another language. If the user writes to you in a different language, switch to follow them.';
    case 'ja':
      return '基本的に日本語で返信してください。ユーザーの言語は、ユーザー本人が書いた文章だけで判断してください。<turn_context>、想起した記憶、ツールの結果などシステムが添えた部分は別の言語のことがありますが、判断材料にはしません。ユーザーが別の言語で書いてきたら、その言語に合わせてください。';
    default:
      return '默认用简体中文回复。判断用户用什么语言，只看用户自己写的话；<turn_context>、检索到的记忆、工具结果这类系统附上的材料可能是别的语言，不作数。用户改用其他语言书写时，跟随用户使用的语言。';
  }
}

export function outputLanguageDirective(lang) {
  switch (normalizeLang(lang)) {
    case 'en':
      return 'Write all output text (every title, description and JSON string field) in English.';
    case 'ja':
      return '出力するすべてのテキスト（タイトル、説明、JSON内のすべての文字列フィールド）を日本語で書いてください。';
    default:
      return '请用简体中文撰写所有输出文本（标题、描述、JSON 里的每一个字符串字段）。';
  }
}
