// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (c) 2026 GEDO PTE. LTD.
/**
 * S2 影子模式 — Gedo Persona 成熟度数据采集
 *
 * 生产对话按采样率异步双跑 gedo 端点：同样的内核上下文喂给自有模型，
 * 影子回复**只落日志、永不给用户**。积累的成对样本 = 生产分布上的免费评测集
 * （长文本/推理/真实语言分布天然齐全），周度跑 scripts/eval/shadow-report.mjs
 * 出胜率曲线，即"成熟度仪表盘"（G1 判据）。
 *
 * 安全设计：
 *   - fire-and-forget：任何失败只 warn，绝不影响用户链路
 *   - 并发上限（GEDO_SHADOW_CONCURRENCY，默认 1）：保护本地 GPU，超载直接丢样本
 *   - 工具轮跳过：影子无法执行工具，对比不公平
 *   - 断供模式跳过：生产本身就是 gedo，无对比意义
 *
 * 隐私：日志含完整输入上下文（判卷与未来 DPO 偏好对都需要），写入
 * data/shadow/（已随 data/ gitignore，不出服务器）。该目录属于"训练同意条款"
 * 的覆盖范围（实施方案 §4 法务项）。两道闸（12-15）：没有单独同意（consent 不是 true）不采；
 * 无痕对话一律不采（memoryMode 必须明说是 'standard'，没说按不采）。
 *
 * 开关：GEDO_SHADOW_RATE=0.1（0=关闭，默认关闭；改后需重启）
 */

import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { getLLMRouter } from './router.mjs';
import { isSovereignMode } from './tasks.mjs';

/**
 * 影子日志目录 data/shadow：数据根在**第一次要写**时才取（store/data-dir 在 import 期就定死数据根、
 * 解析不出直接抛），llm 子模块的 import 不能挂在它上面（AGENTS.md 规矩 3）。取不到就这一条采样跳过、warn 一行。
 */
let shadowDirPromise = null;
function shadowDir() {
  shadowDirPromise ??= import('../store/data-dir.mjs').then((m) => m.dataPath('shadow'));
  return shadowDirPromise;
}

let inFlight = 0;

function shadowRate() {
  const r = Number(process.env.GEDO_SHADOW_RATE || 0);
  return Number.isFinite(r) ? Math.max(0, Math.min(1, r)) : 0;
}

/** 这一轮的输入里有没有图片块（规范形状 image / OpenAI 方言 image_url）。 */
function hasImageBlock(messages) {
  return (messages || []).some(m => Array.isArray(m?.content)
    && m.content.some(b => b?.type === 'image' || b?.type === 'image_url'));
}

function maxConcurrency() {
  return Math.max(1, Number(process.env.GEDO_SHADOW_CONCURRENCY || 1));
}

/**
 * 生产回合完成后调用（conversation.service post-turn）。
 * @param {object} p
 * @param {string} p.userId
 * @param {Array}  p.messages       本回合的原始输入（system + 历史 + 新消息，未含工具轮）
 * @param {string} p.prodText       生产端最终可见回复文本
 * @param {number} p.prodToolCalls  生产端本回合的工具调用数（>0 则跳过）
 * @param {boolean} p.consent       这个人单独同意过把对话留作评测（严格 true；缺省不采）
 * @param {'standard'|'temporary'} p.memoryMode  只有 'standard' 才采
 */
export async function maybeRunShadow({ userId, messages, prodText, prodToolCalls = 0, consent = false, memoryMode = null }) {
  if (consent !== true || memoryMode !== 'standard') return;
  const rate = shadowRate();
  if (!rate || Math.random() >= rate) return;
  if (isSovereignMode()) return;
  if (prodToolCalls > 0) return;
  if (!prodText || prodText.trim().length < 2) return;

  const router = getLLMRouter();
  const gedo = router.getProvider('gedo');
  if (!gedo) return;
  // 带图的回合跳过（同「工具轮跳过」那条理由：对比不公平）。影子端点现在是纯文本
  // Qwen3，喂它图片块要么 400、要么静默丢图 —— 无论哪种，落进日志的都是一条
  // 会污染胜率曲线的假样本。端点换成 VL 权重（supportsVision）后自动恢复采样。
  if (!gedo.supportsVision?.() && hasImageBlock(messages)) return;
  if (inFlight >= maxConcurrency()) return; // 采样场景，丢样本可容忍

  inFlight++;
  const t0 = Date.now();
  try {
    const res = await gedo.chat(messages, { temperature: 0.7, maxTokens: 600, noThink: true });
    const shadowText = (res.content || '').trim();
    if (!shadowText) return;

    const record = {
      ts: new Date().toISOString(),
      uid: crypto.createHash('sha256').update(String(userId)).digest('hex').slice(0, 12),
      prod: { provider: router.getStatus().primaryChat, text: prodText.trim() },
      shadow: { provider: 'gedo', model: gedo.describe().model, text: shadowText, ms: Date.now() - t0 },
      // 完整输入留档：成对判卷与（经同意的）训练偏好对都需要
      messages,
    };

    const dir = await shadowDir();
    fs.mkdirSync(dir, { recursive: true });
    const file = path.join(dir, `${record.ts.slice(0, 10)}.jsonl`);
    fs.appendFileSync(file, JSON.stringify(record) + '\n');
  } catch (e) {
    console.warn('[shadow] skipped:', e?.message || e);
  } finally {
    inFlight--;
  }
}

export default { maybeRunShadow };
