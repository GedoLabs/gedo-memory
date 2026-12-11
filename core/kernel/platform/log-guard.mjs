// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (c) 2026 GEDO PTE. LTD.
/**
 * 进程入口第一行 import 它：在任何模块打第一条日志之前给 console 装上兜底（lib/log.mjs）。
 * 单独成文件是为了 ESM 的求值顺序——import 按书写顺序求值，放在 server.mjs 第一行才能盖住
 * 其余模块顶层的 console.*。
 */
import { installConsoleGuard } from './log.mjs';

installConsoleGuard();
