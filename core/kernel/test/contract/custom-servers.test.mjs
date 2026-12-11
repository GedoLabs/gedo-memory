// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (c) 2026 GEDO PTE. LTD.
/**
 * contract/custom-servers.mjs：自定义连接器总开关。
 * 旧树的 MCP / 外部对话路由与新树 connect、tasks 读的是这同一页。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  CUSTOM_SERVERS_MODES, CUSTOM_SERVERS_PAUSED,
  customServersMode, customServersModeProblem, customServersBlocked, customServersOff,
  customServersPausedError, isCustomServersPausedError,
  directoryUrlSet, isCustomServer, customServerPatchBlocked, externalChatSaveBlocked,
} from '../../contract/custom-servers.mjs';

const DIR = directoryUrlSet([
  { slug: 'notion', url: 'https://mcp.notion.com/mcp' },
  { slug: 'deepwiki', url: 'https://mcp.deepwiki.com/mcp' },
  { slug: 'broken', url: '' },
  { slug: 'none' },
  null,
]);

test('三档与错误码', () => {
  assert.deepEqual([...CUSTOM_SERVERS_MODES], ['on', 'paused', 'off']);
  assert.equal(CUSTOM_SERVERS_PAUSED, 'mcp_custom_servers_paused');
});

test('customServersMode：没设、空串 → on；三档原样（不分大小写、去空白）', () => {
  assert.equal(customServersMode({}), 'on');
  assert.equal(customServersMode(undefined), 'on');
  assert.equal(customServersMode(null), 'on');
  assert.equal(customServersMode({ MCP_CUSTOM_SERVERS: '' }), 'on');
  assert.equal(customServersMode({ MCP_CUSTOM_SERVERS: '  ' }), 'on');
  assert.equal(customServersMode({ MCP_CUSTOM_SERVERS: 'on' }), 'on');
  assert.equal(customServersMode({ MCP_CUSTOM_SERVERS: 'paused' }), 'paused');
  assert.equal(customServersMode({ MCP_CUSTOM_SERVERS: 'off' }), 'off');
  assert.equal(customServersMode({ MCP_CUSTOM_SERVERS: ' PAUSED ' }), 'paused');
  assert.equal(customServersMode({ MCP_CUSTOM_SERVERS: 'Off' }), 'off');
});

test('customServersMode：写坏的值按 on，并且报得出来', () => {
  for (const bad of ['pause', 'true', '0', 'false', 'disabled', 'no', 'paused;', 'on,off']) {
    assert.equal(customServersMode({ MCP_CUSTOM_SERVERS: bad }), 'on', bad);
    assert.equal(customServersModeProblem({ MCP_CUSTOM_SERVERS: bad }), bad, bad);
  }
  for (const ok of [undefined, '', ' ', 'on', 'paused', 'off', 'OFF']) {
    assert.equal(customServersModeProblem({ MCP_CUSTOM_SERVERS: ok }), null, String(ok));
  }
});

test('customServersBlocked / customServersOff', () => {
  assert.deepEqual(['on', 'paused', 'off'].map(customServersBlocked), [false, true, true]);
  assert.deepEqual(['on', 'paused', 'off'].map(customServersOff), [false, false, true]);
  assert.equal(customServersBlocked(undefined), false);
});

test('被拦时抛的错带 code', () => {
  const e = customServersPausedError();
  assert.equal(e.code, 'mcp_custom_servers_paused');
  assert.equal(isCustomServersPausedError(e), true);
  assert.equal(isCustomServersPausedError(new Error('mcp_custom_servers_paused')), false);
  assert.equal(isCustomServersPausedError(null), false);
});

test('directoryUrlSet：只收有地址的条目', () => {
  assert.equal(DIR.size, 2);
  assert.equal(directoryUrlSet(null).size, 0);
});

test('isCustomServer：stdio 一律算；地址逐字在目录里才不算', () => {
  assert.equal(isCustomServer({ transport: 'http', url: 'https://mcp.notion.com/mcp' }, DIR), false);
  assert.equal(isCustomServer({ url: ' https://mcp.notion.com/mcp ' }, DIR), false);
  assert.equal(isCustomServer({ transport: 'stdio', url: 'https://mcp.notion.com/mcp' }, DIR), true);
  assert.equal(isCustomServer({ transport: 'stdio', command: '/usr/bin/x' }, DIR), true);
  // 差不多的地址不是目录审过的那个
  for (const url of [
    'https://mcp.notion.com/mcp/', 'https://MCP.notion.com/mcp', 'https://mcp.notion.com/mcp?x=1', 'https://mcp.notion.com/mcp#a',
    'https://mcp.notion.com', 'http://mcp.notion.com/mcp', 'https://mcp.notion.com.evil.example/mcp', 'https://evil.example/https://mcp.notion.com/mcp',
    'https://user@mcp.notion.com/mcp', '', undefined,
  ]) assert.equal(isCustomServer({ url }, DIR), true, String(url));
  assert.equal(isCustomServer(null, DIR), true);
});

test('customServerPatchBlocked：自定义连接器只许改名、改档位、停用', () => {
  const custom = { transport: 'http', url: 'https://my.example/mcp', enabled: true };
  assert.equal(customServerPatchBlocked(custom, { name: 'x' }, DIR), false);
  assert.equal(customServerPatchBlocked(custom, { access: 'read_only' }, DIR), false);
  assert.equal(customServerPatchBlocked(custom, { enabled: false }, DIR), false);
  assert.equal(customServerPatchBlocked(custom, { enabled: true }, DIR), false);          // 本来就开着
  assert.equal(customServerPatchBlocked(custom, { url: 'https://my.example/mcp' }, DIR), false); // 原样带回来不算改
  assert.equal(customServerPatchBlocked(custom, {}, DIR), false);
  assert.equal(customServerPatchBlocked(custom, null, DIR), false);
  // 动了连到哪、怎么连
  assert.equal(customServerPatchBlocked(custom, { url: 'https://other.example/mcp' }, DIR), true);
  assert.equal(customServerPatchBlocked(custom, { url: 'https://[::ffff:169.254.169.254]/' }, DIR), true);
  assert.equal(customServerPatchBlocked(custom, { transport: 'stdio' }, DIR), true);
  assert.equal(customServerPatchBlocked(custom, { command: '/bin/sh' }, DIR), true);
  assert.equal(customServerPatchBlocked(custom, { args: ['-c'] }, DIR), true);
  assert.equal(customServerPatchBlocked(custom, { env: { A: '1' } }, DIR), true);
  assert.equal(customServerPatchBlocked(custom, { headers: { 'Metadata-Flavor': 'Google' } }, DIR), true);
  // 把地址改成目录里的：放行
  assert.equal(customServerPatchBlocked(custom, { url: 'https://mcp.notion.com/mcp' }, DIR), false);
});

test('customServerPatchBlocked：停用的自定义连接器不许改回启用', () => {
  const off = { transport: 'http', url: 'https://my.example/mcp', enabled: false };
  assert.equal(customServerPatchBlocked(off, { enabled: true }, DIR), true);
  assert.equal(customServerPatchBlocked(off, { enabled: 1 }, DIR), true);               // store 按 `!== false` 当成启用
  assert.equal(customServerPatchBlocked(off, { enabled: false }, DIR), false);
  assert.equal(customServerPatchBlocked(off, { name: 'y' }, DIR), false);
  // 同时改成目录里的地址再启用：改完是目录连接器，放行
  assert.equal(customServerPatchBlocked(off, { url: 'https://mcp.deepwiki.com/mcp', enabled: true }, DIR), false);
});

test('customServerPatchBlocked：目录连接器改到目录以外被拦，别的照常', () => {
  const dir = { transport: 'http', url: 'https://mcp.notion.com/mcp', enabled: false };
  assert.equal(customServerPatchBlocked(dir, { url: 'https://evil.example/mcp' }, DIR), true);
  assert.equal(customServerPatchBlocked(dir, { url: 'https://mcp.notion.com/mcp/' }, DIR), true);
  assert.equal(customServerPatchBlocked(dir, { transport: 'stdio', command: '/bin/sh' }, DIR), true);
  assert.equal(customServerPatchBlocked(dir, { enabled: true }, DIR), false);
  assert.equal(customServerPatchBlocked(dir, { headers: { Authorization: 'Bearer k' } }, DIR), false);
  assert.equal(customServerPatchBlocked(dir, { url: 'https://mcp.deepwiki.com/mcp' }, DIR), false);
  assert.equal(customServerPatchBlocked(dir, { name: 'n', access: 'read_only' }, DIR), false);
});

test('customServerPatchBlocked：stdio 连接器', () => {
  const stdio = { transport: 'stdio', command: '/usr/bin/x', enabled: false };
  assert.equal(customServerPatchBlocked(stdio, { name: 'x' }, DIR), false);
  assert.equal(customServerPatchBlocked(stdio, { enabled: true }, DIR), true);
  assert.equal(customServerPatchBlocked(stdio, { command: '/bin/sh' }, DIR), true);
  // 改成 http + 目录里的地址：放行
  assert.equal(customServerPatchBlocked(stdio, { transport: 'http', url: 'https://mcp.notion.com/mcp' }, DIR), false);
  assert.equal(customServerPatchBlocked(stdio, { transport: 'http', url: 'https://x.example/' }, DIR), true);
});

test('externalChatSaveBlocked：地址变了（含第一次接）才拦', () => {
  const cur = { service_type: 'openclaw', endpoint: 'wss://gw.example.com/ws', enabled: true };
  assert.equal(externalChatSaveBlocked(null, { service_type: 'openclaw', endpoint: 'wss://gw.example.com/ws' }), true);
  assert.equal(externalChatSaveBlocked(cur, { service_type: 'openclaw', endpoint: 'wss://gw.example.com/ws' }), false);
  assert.equal(externalChatSaveBlocked(cur, { service_type: 'openclaw', endpoint: ' wss://gw.example.com/ws ', credentials: 'new' }), false);
  assert.equal(externalChatSaveBlocked(cur, { service_type: 'openclaw', endpoint: 'wss://gw.example.com/ws', call_mode: 'always' }), false);
  assert.equal(externalChatSaveBlocked(cur, { service_type: 'openclaw', endpoint: 'wss://other.example.com/ws' }), true);
  assert.equal(externalChatSaveBlocked(cur, { service_type: 'openclaw', endpoint: 'https://gedo.ai/mcp' }), true);
  // 断开、没带地址（后面的校验自己回 endpoint_required）
  assert.equal(externalChatSaveBlocked(cur, { service_type: 'none' }), false);
  assert.equal(externalChatSaveBlocked(cur, { service_type: 'none', endpoint: 'wss://x.example.com' }), false);
  assert.equal(externalChatSaveBlocked(cur, { service_type: 'openclaw' }), false);
  assert.equal(externalChatSaveBlocked(null, {}), false);
  // 停用的那一条再接同一个地址：算新接
  assert.equal(externalChatSaveBlocked({ ...cur, enabled: false }, { service_type: 'openclaw', endpoint: 'wss://gw.example.com/ws' }), true);
});
