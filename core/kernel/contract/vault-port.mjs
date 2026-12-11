// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (c) 2026 GEDO PTE. LTD.
/**
 * vault 挂点门面。
 * 密封的机制全部在 sovereignty 模块；内核只认下面四组函数名，组合根起动时由 sovereignty 把实现登记进来
 *（registerVaultPort），内核里的 13 处调用只经这个门面。缺省实现只在 VAULT_MODE=off 可用：mode 不是 off
 * 而没登记，assertVaultReady 拒起——宁可起不来，也不能在 enforce 下把明文落盘。
 * 函数名表与 的 KERNEL_HOOKS 一字不差（它从这里 re-export）。
 * 这个目录只 import 自己。
 */

export const VAULT_MODES = Object.freeze(['off', 'shadow', 'enforce']);

export const VAULT_HOOKS = Object.freeze({
  /** 静态密封：行（store 落库 diff）、文件轨（同签名 fs 垫片）、上传件（GVU1 分块）。 */
  seal: Object.freeze([
    'mode', 'isSealedCollection', 'sealRow', 'syncRow', 'openInPlace', 'lockInPlace', 'isSealedPlaceholder',
    'fileTrackOf', 'readFile', 'writeFile', 'appendFile', 'writeFileAtomic', 'writeJsonAtomic',
    'isSealableUploadName', 'prepareUploadBytes', 'openUpload', 'createUploadReadStream', 'readUploadHeader', 'uploadPlainSize',
  ]),
  /**
   * 文件轨的同签名 fs 垫片（11-03 记忆车道提：引擎 37k 行按 node:fs 的 *Sync 读写文件轨，不改成 async）：
   * seal.fs 是一个对象、方法名与 node:fs 一字不差，按 fileTrackOf(路径) 的轨道封 / 开；不在轨道上的路径就是 node:fs 本身。
   * 另两件原子写与 store/fs-atomic.mjs 同形。调用方按需取 vaultPort().seal.fs，没登记（off）就是 node:fs。
   */
  sealFs: Object.freeze(['readFileSync', 'writeFileSync', 'appendFileSync', 'existsSync', 'readdirSync', 'mkdirSync', 'unlinkSync', 'renameSync', 'statSync', 'createReadStream', 'writeFileAtomic', 'writeJsonAtomic']),
  /** 钥匙：人在场的会话解锁、人不在场的任务按用途解锁；锁着读不到的错误类型判别。 */
  unlock: Object.freeze(['ensureSession', 'ensureJobUnlocked', 'unlockedUsers', 'isVaultLockedError', 'onKeyChange']),
  /** 机器凭据：服务端主钥封装（MCP 头与环境变量、OAuth 令牌、两步验证种子、补偿队列）。 */
  secrets: Object.freeze(['isConfigured', 'seal', 'open', 'isSealed', 'maskAccount']),
  /** 自带模型密钥：LLM 路由按人取钥（登记进 llm.registerKeyProvider）、鉴权后预热。 */
  llmKeys: Object.freeze(['peekScope', 'warm', 'kick']),
});

/** 一份实现是否把四组函数都给齐了（多给的放行）。 */
/**
 * 可选挂点（11-03 sovereignty 符号面去处表 gap ②）：avatar 要 parseUploadHeader，skills 要 isSealedUpload / sealOwnedBlob（prepareUploadBytes 有前缀闸，
 * 工作区 tar 会静默不封）。名字由内核定、off 缺省给原样实现；真门面（sovereignty port.mjs）转发旧 vault-uploads 的同名函数。
 * 严格校验不查它们：调用方 `vaultPort().seal.sealOwnedBlob?.(…)`，没提供时自己兜底。
 */
export const VAULT_HOOKS_OPTIONAL = Object.freeze({
  seal: Object.freeze(['parseUploadHeader', 'isSealedUpload', 'sealOwnedBlob']),
  // 11-15（内核第 2 轮，avatar 点名）：整个目录删掉（关念白、删号、撤专属模型）。sovereignty 的真垫片是 node:fs 的 Proxy、本来就直通，
  // 生产（VAULT_MODE ≠ off）里目录整个消失。**off 缺省刻意不给**：avatar 有十条测试专测「垫片没有它时逐个文件删、空目录壳留着」那条降级路，
  // off 缺省一给，这条路就只剩测试里手搭的垫片能走到。调用方一律 `typeof sfs.rmSync === 'function'` 判
  sealFs: Object.freeze(['rmSync', 'rmdirSync']),
});

export function assertVaultPort(impl, where = 'vault-port') {
  if (!impl || typeof impl !== 'object') throw new Error(`${where}: not an object`);
  for (const [group, names] of Object.entries(VAULT_HOOKS)) {
    if (group === 'sealFs') continue;   // 挂在 seal.fs 上，下面单独查
    if (!impl[group] || typeof impl[group] !== 'object') throw new Error(`${where}: missing group "${group}"`);
    for (const n of names) if (typeof impl[group][n] !== 'function') throw new Error(`${where}: ${group}.${n} must be a function`);
  }
  if (!impl.seal.fs || typeof impl.seal.fs !== 'object') throw new Error(`${where}: missing seal.fs (node:fs-shaped sync shim for file tracks)`);
  for (const n of VAULT_HOOKS.sealFs) if (typeof impl.seal.fs[n] !== 'function') throw new Error(`${where}: seal.fs.${n} must be a function`);
  return impl;
}

/**
 * 缺省实现：VAULT_MODE=off 的语义——什么都不封、谁都解锁、凭据原样存、没有自带钥匙。
 * 文件读写直接用 node:fs（内核 fs 门面在 off 模式下就是它）。
 */
export async function createOffVaultPort({ fs } = {}) {
  // 签名与 sovereignty 的真实现一致：
  // 行级收对象回统计；文件轨与上传件同步（node:fs 的 *Sync 同签名，37 个调用文件今天就是这么用的）；任务解锁回 { ok }。
  const nfs = fs ?? (await import('node:fs'));
  const path = await import('node:path');
  function writeAtomic(file, data) {
    const tmp = path.join(path.dirname(file), `.${path.basename(file)}.${process.pid}.${Date.now()}.tmp`);
    nfs.writeFileSync(tmp, data);
    nfs.renameSync(tmp, file);
  }
  const NONE_OPENED = () => ({ opened: 0, locked: 0, corrupt: 0 });
  // 机器凭据不归 VAULT_MODE 管：没有登记真实现就**拒绝**（与旧 secret-box 没配 SECRETS_MASTER_KEY 时一样），
  // 绝不原样存——那会让 MCP 请求头、OAuth 令牌、两步验证种子在 off 环境里静默明文落库。
  const noSecrets = () => { throw Object.assign(new Error('secrets: no implementation registered (sovereignty) — refusing to store credentials in plaintext'), { code: 'secrets_unavailable' }); };
  return {
    seal: {
      mode: () => 'off',
      isSealedCollection: () => false,
      sealRow: (p) => ({ row: structuredClone(p?.row), sealed: 0, reused: 0, fallback: 0, orphan: 0 }),
      syncRow: NONE_OPENED, openInPlace: NONE_OPENED, lockInPlace: () => 0,
      isSealedPlaceholder: () => false,
      fileTrackOf: () => null,
      readFile: (file, opts) => nfs.readFileSync(file, opts), writeFile: (file, data, opts) => nfs.writeFileSync(file, data, opts),
      appendFile: (file, data, opts) => nfs.appendFileSync(file, data, opts),
      writeFileAtomic: writeAtomic, writeJsonAtomic: (file, value) => writeAtomic(file, JSON.stringify(value, null, 2)),
      isSealableUploadName: () => false, prepareUploadBytes: (_name, bytes) => bytes, openUpload: (_name, bytes) => bytes,
      createUploadReadStream: (fp, _name, { start, end } = {}) => nfs.createReadStream(fp, { start, end }),
      readUploadHeader: () => null, uploadPlainSize: (fp) => nfs.statSync(fp).size,
      // 可选挂点（VAULT_HOOKS_OPTIONAL.seal）：off 不封，原样回
      parseUploadHeader: () => null, isSealedUpload: () => false, sealOwnedBlob: (_name, bytes) => bytes,
      // off：文件轨垫片就是 node:fs 本身（加两件原子写）
      fs: {
        readFileSync: (...a) => nfs.readFileSync(...a), writeFileSync: (...a) => nfs.writeFileSync(...a), appendFileSync: (...a) => nfs.appendFileSync(...a),
        existsSync: (...a) => nfs.existsSync(...a), readdirSync: (...a) => nfs.readdirSync(...a), mkdirSync: (...a) => nfs.mkdirSync(...a),
        unlinkSync: (...a) => nfs.unlinkSync(...a), renameSync: (...a) => nfs.renameSync(...a), statSync: (...a) => nfs.statSync(...a),
        createReadStream: (...a) => nfs.createReadStream(...a),
        writeFileAtomic: writeAtomic, writeJsonAtomic: (file, value) => writeAtomic(file, JSON.stringify(value, null, 2)),
      },
    },
    unlock: {
      ensureSession: async () => true, ensureJobUnlocked: async () => ({ ok: true, acquired: false }), unlockedUsers: async (users) => users,
      isVaultLockedError: (e) => e?.code === 'vault_locked', onKeyChange: () => () => {},
    },
    secrets: {
      isConfigured: () => false, seal: noSecrets, open: noSecrets, isSealed: (v) => typeof v === 'string' && v.startsWith('sb1:'),
      maskAccount: (v) => (typeof v === 'string' && v.length > 4 ? `${v.slice(0, 2)}…${v.slice(-2)}` : '…'),
    },
    llmKeys: { peekScope: () => null, warm: async () => null, kick: () => {} },
  };
}

let current = null; let registeredBy = null;
export function registerVaultPort(impl, { by = 'sovereignty' } = {}) { assertVaultPort(impl, by); current = impl; registeredBy = by; return impl; }
export function vaultPort() { if (!current) throw new Error('vault-port: nothing registered yet (call registerVaultPort, or createOffVaultPort for VAULT_MODE=off)'); return current; }
export function vaultPortRegisteredBy() { return registeredBy; }
/** 起动闸：mode 不是 off 而没登记真实现 → 拒起。 */
export function assertVaultReady(mode = process.env.VAULT_MODE || 'off') {
  if (!VAULT_MODES.includes(mode)) throw new Error(`vault-port: bad VAULT_MODE "${mode}"`);
  if (mode !== 'off' && (!current || registeredBy === 'off')) throw new Error(`vault-port: VAULT_MODE=${mode} but no implementation registered — refusing to start`);
  return mode;
}
/** 测试与 off 模式用：装上缺省实现。 */
export async function useOffVaultPort() { return registerVaultPort(await createOffVaultPort(), { by: 'off' }); }
