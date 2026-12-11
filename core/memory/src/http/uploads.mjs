// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (c) 2026 GEDO PTE. LTD.
/** @memory-adapter kernel — 旧树：（内核 http）只用到 UPLOADS_DIR（数据根下的 uploads/）。与旧树一样是装载时算好的字符串：经本包 lib/data-dir.mjs 的 dataPath('uploads')，所以和引擎其余文件落在同一个数据根上（宿主先绑、或 GEDO_DATA_DIR 先设，再装引擎）；装载时不调宿主的任何方法。唯一的调用方 attachment-archive 也收 deps.uploadsDir 覆盖。*/
import { dataPath } from '../lib/data-dir.mjs';

// In production, uploads should go to R2 (see env.example); locally we persist
// under data/uploads and serve via GET /public/v1/uploads/:file.
export const UPLOADS_DIR = dataPath('uploads');
