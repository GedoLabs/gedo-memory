// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (c) 2026 GEDO PTE. LTD.
/**
 * Load <cwd>/.env before LLM router initialization.
 *
 * Node's --env-file does not override already-set env vars; shells (and some
 * cloud previews) often inject ANTHROPIC_API_KEY="" which blocks .env values.
 *
 * 内核规矩 3：import 期不读 .env。旧树在文件末尾 import 即执行；搬入后改为由组合根起动时**显式**调
 * `loadEnvFile()`（在初始化任何读 env 的子系统之前）。函数本身一字未改。
 */
import fs from 'node:fs';
import path from 'node:path';

const ENV_PATH = path.join(process.cwd(), '.env');

const API_KEY_VARS = ['ANTHROPIC_API_KEY', 'OPENAI_API_KEY'];

/** Treat shell-injected empty strings as unset so .env can supply the real value. */
function clearEmptyApiKeySlots() {
  for (const key of API_KEY_VARS) {
    const v = process.env[key];
    if (v !== undefined && String(v).trim() === '') {
      delete process.env[key];
    }
  }
}

function parseEnvFile(text) {
  for (const line of text.split('\n')) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith('#')) continue;
    const eq = trimmed.indexOf('=');
    if (eq <= 0) continue;
    const key = trimmed.slice(0, eq).trim();
    let val = trimmed.slice(eq + 1).trim();
    if (
      (val.startsWith('"') && val.endsWith('"')) ||
      (val.startsWith("'") && val.endsWith("'"))
    ) {
      val = val.slice(1, -1);
    }
    if (process.env[key] === undefined) process.env[key] = val;
  }
}

export function loadEnvFile() {
  clearEmptyApiKeySlots();

  if (!fs.existsSync(ENV_PATH)) {
    return { loaded: false, path: ENV_PATH };
  }

  try {
    if (typeof process.loadEnvFile === 'function') {
      process.loadEnvFile(ENV_PATH);
    } else {
      parseEnvFile(fs.readFileSync(ENV_PATH, 'utf8'));
    }
    clearEmptyApiKeySlots();
    console.log(`[backend-api] Loaded .env from ${ENV_PATH}`);
    return { loaded: true, path: ENV_PATH };
  } catch (err) {
    console.warn('[backend-api] Failed to load .env:', err.message);
    return { loaded: false, path: ENV_PATH, error: err.message };
  }
}
