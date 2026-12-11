// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (c) 2026 GEDO PTE. LTD.
/**
 * 回复偏好的两条路由（旧 domains/settings/routes.mjs 里那一块，路由体原样；规则在引擎的 memory/reply-preferences.mjs）。
 * 从别家 AI 搬来、在确认队列里收下的「怎么回复我」：只能在确认队列里加、在这里看与删，**不走** PUT /v1/settings。
 * 旧 settings 路由文件归 account（已换装），这两条当时留给了记忆。
 */
import { listReplyPreferences, removeReplyPreference } from '../src/memory/reply-preferences.mjs';

export function createReplyPreferenceRoutes(ctx) {
  const { sendJson, corsHeaders } = ctx;
  return [
  {
    method: 'GET', path: '/v1/me/reply-preferences',
    handler: (req, res, { user }) => sendJson(res, 200, { items: listReplyPreferences(user.id) }, corsHeaders()),
  },
  {
    method: 'DELETE', path: '/v1/me/reply-preferences/:id',
    handler: (req, res, { user, params }) => {
      removeReplyPreference(user.id, params.id);
      return sendJson(res, 200, { items: listReplyPreferences(user.id) }, corsHeaders());
    },
  },
  ];
}
