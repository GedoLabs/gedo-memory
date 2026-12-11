// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (c) 2026 GEDO PTE. LTD.
/**
 * GEDO Memory Pack — schema loader + compiled validators（多版本）。
 *
 * 从 /specs/gmp/v<ver>/ 载入权威 JSON Schema，用 ajv（Draft 2020-12 +
 * ajv-formats）各编译一次，导出原始 schema（给下游工具）与按层的 validate()。
 *
 * **为什么要多版本**：导出永远写最新版，但导入必须认得住旧包 —— 用户三个月前
 * 导出的 v0.1 包，今天还得能导回来。这是「可携带是底线」那条纪律的实现面
 * 每个版本的 schema 目录是**冻结**的：v0.2 加字段就新开一个目录，绝不回头改
 * v0.1 那份 —— 改了它，昨天导出的包今天就可能验不过。
 *
 * v0.1 → v0.2 的差异全是**加法**（episodes 的 valid_at/invalid_at/expired_at
 * 与 provenance，即归集方案 §12 的 R1/R2 字段）。因为各层 schema 都是
 * additionalProperties:false，加字段就必须 bump 版本，否则新导出的包会被自己
 * 的校验器拒掉。
 */

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import Ajv from 'ajv/dist/2020.js';
import addFormats from 'ajv-formats';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
// → repo-root/specs/gmp/
const SPEC_ROOT = path.resolve(__dirname, '../../../../specs/gmp');

/** 导出写这个版本。 */
export const GMP_SCHEMA_VERSION = '0.2';
export const GMP_SCHEMA_ID = `gedo-memory-pack/v${GMP_SCHEMA_VERSION}`;
/** 导入认这些版本（新→旧）。 */
export const GMP_SUPPORTED_VERSIONS = ['0.2', '0.1'];

const LAYERS = {
  manifest: 'manifest',
  identity: 'identity',
  semantic: 'semantic',
  procedural: 'procedural',
  episode: 'episodes',
};

function load(version, name) {
  return JSON.parse(fs.readFileSync(path.join(SPEC_ROOT, `v${version}`, `${name}.schema.json`), 'utf8'));
}

/** { '0.2': { manifest, identity, … }, '0.1': { … } } */
export const SCHEMAS_BY_VERSION = {};
const validatorsByVersion = {};

for (const version of GMP_SUPPORTED_VERSIONS) {
  // 每个版本一个 ajv 实例：同名 $id 在一个实例里会撞（两版的 $id 已按目录区分，
  // 但分实例还省了「哪版编译过了」的心智负担）。
  const ajv = new Ajv({ allErrors: true, strict: false });
  addFormats(ajv);
  SCHEMAS_BY_VERSION[version] = {};
  validatorsByVersion[version] = {};
  for (const [kind, file] of Object.entries(LAYERS)) {
    const schema = load(version, file);
    SCHEMAS_BY_VERSION[version][kind] = schema;
    validatorsByVersion[version][kind] = ajv.compile(schema);
  }
}

/** 当前版本的 schema（既有调用方形状不变）。 */
export const SCHEMAS = SCHEMAS_BY_VERSION[GMP_SCHEMA_VERSION];

/** 'gedo-memory-pack/v0.1' → '0.1'；认不出的返回 null。 */
export function versionOfSchemaId(schemaId) {
  const m = /^gedo-memory-pack\/v(\d+\.\d+)$/.exec(String(schemaId || ''));
  return m && GMP_SUPPORTED_VERSIONS.includes(m[1]) ? m[1] : null;
}

/**
 * 校验一份解析后的 JSON。
 * @param {'manifest'|'identity'|'semantic'|'procedural'|'episode'} kind
 * @param {object} doc
 * @param {string} [version] 缺省当前版本；导入时应传包自己声明的版本。
 * @returns {{ valid: boolean, errors?: Array<{path: string, message: string}> }}
 */
export function validate(kind, doc, version = GMP_SCHEMA_VERSION) {
  const set = validatorsByVersion[version];
  if (!set) throw new Error(`Unknown GMP schema version: ${version}`);
  const fn = set[kind];
  if (!fn) throw new Error(`Unknown schema: ${kind}`);
  if (fn(doc)) return { valid: true };
  return {
    valid: false,
    errors: (fn.errors || []).map(e => ({
      path: e.instancePath || '/',
      message: e.message || 'invalid',
    })),
  };
}

/** Throw if invalid. Useful inside the importer. */
export function assertValid(kind, doc, version = GMP_SCHEMA_VERSION) {
  const r = validate(kind, doc, version);
  if (!r.valid) {
    const err = new Error(`Invalid ${kind}: ${r.errors.map(e => `${e.path} ${e.message}`).join('; ')}`);
    err.code = 'GMP_SCHEMA_INVALID';
    err.details = r.errors;
    throw err;
  }
}

export default {
  SCHEMAS, SCHEMAS_BY_VERSION, validate, assertValid,
  versionOfSchemaId, GMP_SCHEMA_VERSION, GMP_SCHEMA_ID, GMP_SUPPORTED_VERSIONS,
};
