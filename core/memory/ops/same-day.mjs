// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (c) 2026 GEDO PTE. LTD.
/**
 * 一条经历，和同一天的别的经历（1.0「记忆」一条记忆那页的「同一天」）。
 * 哪天算同一天只听 when.mjs：写了发生的日子的算那天，没写的算记下的那天；只说到月、季、年的没有同一天。
 * 纯函数：行由调用方给全（含旧版本、含「不让 AI 提起」的），真实现（added.mjs）和假实现（../contract/fake.mjs）共用。
 */
import { whenOf } from './when.mjs';

/** 它自己，再往前是它改掉的那几版（改正文会换编号，当时留下的线索还指着旧的那条）。近的在前。 */
function versionsOf(episodes, id) {
  const ids = new Set([id]);
  for (const cur of ids) {   // 边走边加：新加进来的旧版本也会轮到
    for (const old of episodes.find((ep) => ep.id === cur)?.supersedes || []) ids.add(old);
    for (const ep of episodes) if (ep.superseded_by === cur) ids.add(ep.id);
  }
  return [...ids];
}

/**
 * @param {object[]} episodes  这个人的全部经历，新的在前
 * @param {string} episodeId
 * @param {{ timezone: string, recordIdOf?: (ep: object) => string|null }} o  recordIdOf＝它和哪条生活记录说的是同一件事
 * @returns {{ episode: object, record_id: string|null, versions: string[], day: string|null, timezone: string, others: Array<{ episode: object, record_id: string|null }> } | null}
 *   others 新的在前，不含被取代的旧版本
 */
export function sameDayOf(episodes, episodeId, { timezone, recordIdOf = () => null }) {
  const episode = episodes.find((ep) => ep.id === episodeId);
  if (!episode) return null;
  const { day } = whenOf(episode, timezone);
  const others = day ? episodes.filter((ep) => ep.id !== episodeId && ep.status !== 'superseded' && whenOf(ep, timezone).day === day) : [];
  return {
    episode, record_id: recordIdOf(episode), versions: versionsOf(episodes, episodeId), day, timezone,
    others: others.map((ep) => ({ episode: ep, record_id: recordIdOf(ep) })),
  };
}
