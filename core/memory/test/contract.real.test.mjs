// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (c) 2026 GEDO PTE. LTD.
/**
 * 契约用例跑在真引擎上（§10.2 ②）：旧树原样拷来的 150 个文件 + 66 个适配器，装在测试台的假内核 / 假宿主上（孤立起动，§10.2 ③）。
 * 与 contract.test.mjs（假实现）跑同一套 test/contract-suite.mjs——真假结果一致是合入门槛。
 */
import { runContractSuite } from './contract-suite.mjs';
import { createRealTestHost } from './helpers/real-host.mjs';
import { createApi } from '../api.mjs';
import { Store } from '../src/lib/store.mjs';
import { unbindHost } from '../src/_host/binding.mjs';
import { decideInboxBatch } from '../src/memory/inbox.service.mjs';
import { applySupersede } from '../src/memory/supersede.mjs';
import { createNote } from '../src/memory/knowledge-store.mjs';
import { saveText, saveChunks } from '../src/memory/source-store.mjs';
import { chunkDocument } from '../src/memory/chunking.mjs';
import { addEpisode, saveDimensionAssessment, appendIdentityVersion, savePeriod, saveDecision, setEpisodeFlag, setEpisodeReasons } from '../src/memory/memory-file.service.mjs';

runContractSuite('real', async () => {
  const t = await createRealTestHost();
  const api = createApi(t.host);
  return {
    api,
    ports: t.ports,
    events: t.events,
    seedEntity: (userId, e) => Store().upsertEntity(userId, { entity_type: e.type ?? 'person', ...e }),
    inviteTokenFor: (userId, id) => Store().generateInviteToken(userId, id)?.invite_token ?? null,
    // 给世界的读口的用例要的原始行：用引擎自己的写入函数种
    seedEpisode: (userId, f) => addEpisode(userId, { type: 'key_event', ...f }),
    seedDimensionAssessment: (userId, a) => saveDimensionAssessment(userId, a),
    seedIdentity: (userId, v) => appendIdentityVersion(userId, v),
    seedPeriod: (userId, input) => savePeriod(userId, input),
    seedDecision: (userId, input) => saveDecision(userId, input),
    seedNote: (userId, n) => createNote(userId, n),
    saveSourceText: (userId, id, text) => { saveText(userId, id, text); saveChunks(userId, id, chunkDocument(text)); },
    seedPlanOutcome: (userId, id, outcome) => setEpisodeFlag(userId, id, { plan_outcome: outcome }),
    seedSuperseded: (userId, id, byId) => applySupersede(userId, { newEpisodeId: byId, targetIds: [id] }),
    seedReasons: (userId, rows) => setEpisodeReasons(userId, rows),
    decide: (userId, decisions) => decideInboxBatch({ id: userId }, decisions),
    cleanup: () => { unbindHost(); t.cleanup(); },
  };
});
