// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (c) 2026 GEDO PTE. LTD.
/**
 * P0 度量基线（架构文档 §4.0）。
 *
 * 全仓原先零指标——「buildCards 每轮 3 次全库 parse」这类成本完全隐形，任何
 * 优化都无法验收。这里提供进程内直方图 + 计数器 + 事件循环延迟监控，经
 * GET /metrics 以文本暴露（内网端口，nginx 不代理该路径）。
 *
 * 设计约束：零外部依赖；热路径成本 = 一次 Map 查找 + 整数自增；固定桶直方图
 * 分位数为桶上界估值（够用来看趋势与回归，不追求精确分位）。
 */

import { monitorEventLoopDelay, performance } from 'node:perf_hooks';

const BUCKETS_MS = [1, 5, 10, 25, 50, 100, 250, 500, 1000, 2500, 5000, 10000, 30000];

function newHist() {
  return { count: 0, sum: 0, buckets: new Array(BUCKETS_MS.length + 1).fill(0) };
}

function observe(h, ms) {
  h.count += 1;
  h.sum += ms;
  let i = 0;
  while (i < BUCKETS_MS.length && ms > BUCKETS_MS[i]) i++;
  h.buckets[i] += 1;
}

// 桶上界估分位：返回第一个累计计数跨过 q 分位的桶上界。
function pct(h, q) {
  if (!h.count) return 0;
  const target = h.count * q;
  let acc = 0;
  for (let i = 0; i < h.buckets.length; i++) {
    acc += h.buckets[i];
    if (acc >= target) return i < BUCKETS_MS.length ? BUCKETS_MS[i] : BUCKETS_MS[BUCKETS_MS.length - 1] * 3;
  }
  return BUCKETS_MS[BUCKETS_MS.length - 1] * 3;
}

const httpByRoute = new Map(); // `${method} ${route}` → hist
const counters = new Map();    // name → number（累计）
const gauges = new Map();      // name → number（瞬时）
const hists = new Map();       // name → hist

/** 路由归一：id 形态的段收敛为 :id，防指标基数爆炸。 */
export function normalizeRoute(pathname) {
  const norm = String(pathname || '/').split('/').map((seg) => {
    if (!seg) return seg;
    if (/^\d+$/.test(seg)) return ':id';
    if (/^[0-9a-fA-F][0-9a-fA-F-]{15,}$/.test(seg)) return ':id';
    if (/^[a-z]+_[A-Za-z0-9]{6,}$/.test(seg)) return ':id';
    if (seg.length > 48) return ':x';
    return seg;
  }).join('/');
  return norm || '/';
}

export function observeHttp(method, pathname, ms, status) {
  const key = `${method} ${normalizeRoute(pathname)}`;
  let h = httpByRoute.get(key);
  if (!h) {
    if (httpByRoute.size >= 500) return; // 基数保险丝：超限的新路由不再单列
    h = newHist();
    httpByRoute.set(key, h);
  }
  observe(h, ms);
  incr(`http_status_${Math.floor((status || 0) / 100)}xx_total`);
}

export function incr(name, n = 1) {
  counters.set(name, (counters.get(name) || 0) + n);
}

/** 计数器读数（测试/调试用）。 */
export function getCounter(name) {
  return counters.get(name) || 0;
}

/**
 * 按前缀列出计数器（评测 harness 把写入去向 `memory_route_*` 汇总进 Add 报表用）。
 * 返回 { name: value }，按名字排序，便于直接落成表。
 */
export function listCounters(prefix = '') {
  const out = {};
  for (const name of [...counters.keys()].sort()) {
    if (name.startsWith(prefix)) out[name] = counters.get(name);
  }
  return out;
}

export function setGauge(name, v) {
  gauges.set(name, v);
}

export function observeNamed(name, ms) {
  let h = hists.get(name);
  if (!h) { h = newHist(); hists.set(name, h); }
  observe(h, ms);
}

/** 计时便签：const done = startTimer(); …; done() → 毫秒。 */
export function startTimer() {
  const t0 = performance.now();
  return () => performance.now() - t0;
}

// 事件循环延迟。**采样间隔就是读数的地板**：monitorEventLoopDelay 的直方图记的是
// 「定时器实际间隔」，空闲时它恒等于 resolution —— 原先 resolution:20 于是空闲永远报
// p50≈20.2ms，看着像 20 毫秒的延迟，其实是仪器地板（2026-09-04 实测：resolution 取
// 20/10/5/1，空闲 p50 分别是 19.78/10.36/4.66/1.15）。
// §10.2 那条「p50 期望 <2」就是被这个地板骗的，用当时的配置根本测不出来。
//
// 两处修正：
//   ① resolution 取 Node 默认的 10（20 太粗；1 会把样本数抬到 ~1300/s，反而把偶发阻塞
//      稀释掉——实测注入 5 次 120ms 阻塞，resolution=1 的 p99 仍是 1.21，完全看不见）。
//   ② 上报**超出采样间隔的部分**，让空闲归零、数字真正表示「滞后」。实测这个减法是准的：
//      注入 120ms 阻塞后 max=130.22（res=10）→ 报 120.2ms，与注入值吻合。
//
// 读的时候注意：**p50 几乎永远接近 0**（绝大多数样本是空闲的），偶发卡顿只会顶起
// p99 与 max —— 判断事件循环健不健康看 max，别看 p50。
const LOOP_RESOLUTION_MS = 10;
const loopDelay = monitorEventLoopDelay({ resolution: LOOP_RESOLUTION_MS });
loopDelay.enable();

/** 直方图原始纳秒 → 「超出采样间隔」的毫秒（地板归零，永不为负）。 */
export function loopDelayExcessMs(rawNs) {
  return Math.max(0, rawNs / 1e6 - LOOP_RESOLUTION_MS);
}

/**
 * 渲染事件循环那三行。抽出来是为了能拿假直方图做确定性断言 ——
 * 直接对活直方图断绝对值会在负载下假红（整套测试跑起来时事件循环本来就是忙的）。
 */
export function loopDelayLines(hist) {
  return [
    `event_loop_delay_ms{q="p50"} ${loopDelayExcessMs(hist.percentile(50)).toFixed(1)}`,
    `event_loop_delay_ms{q="p99"} ${loopDelayExcessMs(hist.percentile(99)).toFixed(1)}`,
    `event_loop_delay_ms{q="max"} ${loopDelayExcessMs(hist.max).toFixed(1)}`,
  ];
}

function histLines(name, h) {
  return [
    `${name}_ms{q="p50"} ${pct(h, 0.5)}`,
    `${name}_ms{q="p95"} ${pct(h, 0.95)}`,
    `${name}_ms{q="p99"} ${pct(h, 0.99)}`,
    `${name}_count ${h.count}`,
    `${name}_avg_ms ${h.count ? (h.sum / h.count).toFixed(1) : 0}`,
  ];
}

export function renderMetrics(extra = {}) {
  const lines = [`# gedo backend-api metrics ${new Date().toISOString()}`];
  for (const [k, v] of Object.entries(extra)) lines.push(`${k} ${v}`);
  lines.push(...loopDelayLines(loopDelay));
  for (const [name, v] of [...gauges].sort((a, b) => a[0].localeCompare(b[0]))) lines.push(`${name} ${v}`);
  for (const [name, v] of [...counters].sort((a, b) => a[0].localeCompare(b[0]))) lines.push(`${name} ${v}`);
  for (const [name, h] of [...hists].sort((a, b) => a[0].localeCompare(b[0]))) lines.push(...histLines(name, h));
  // HTTP 路由直方图按流量降序，只列前 120 条
  const routes = [...httpByRoute].sort((a, b) => b[1].count - a[1].count).slice(0, 120);
  for (const [key, h] of routes) {
    lines.push(`http{route="${key}",q="p50"} ${pct(h, 0.5)}`);
    lines.push(`http{route="${key}",q="p95"} ${pct(h, 0.95)}`);
    lines.push(`http{route="${key}",count} ${h.count}`);
  }
  return lines.join('\n') + '\n';
}

export default { normalizeRoute, observeHttp, incr, getCounter, listCounters, setGauge, observeNamed, startTimer, renderMetrics };
