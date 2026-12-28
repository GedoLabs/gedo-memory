// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (c) 2026 GEDO PTE. LTD.
import { runContractSuite } from './contract-suite.mjs';
import { createFake } from '../contract/fake.mjs';
import { createFakePorts } from '../host/fake-ports.mjs';

runContractSuite('fake', () => {
  const ports = createFakePorts();
  const events = [];
  const api = createFake({ ports, emit: (name, payload) => events.push({ name, payload }) });
  return { ports, events, api, seedEntity: (userId, e) => api.__seed.entity(userId, e), inviteTokenFor: (userId, id) => api.__seed.inviteToken(userId, id),
    seedEpisode: (userId, f) => api.__seed.episode(userId, f), seedDimensionAssessment: (userId, a) => api.__seed.dimensionAssessment(userId, a),
    seedIdentity: (userId, v) => api.__seed.identity(userId, v), seedPeriod: (userId, input) => api.__seed.period(userId, input),
    seedDecision: (userId, input) => api.__seed.decision(userId, input),
    seedNote: (userId, n) => api.__seed.note(userId, n), saveSourceText: (userId, id, text) => api['sources.saveText'](userId, id, text),
    seedPlanOutcome: (userId, id, outcome) => api.__seed.planOutcome(userId, id, outcome),
    seedSuperseded: (userId, id, byId) => api.__seed.superseded(userId, id, byId),
    seedReasons: (userId, rows) => api.__seed.reasons(userId, rows), decide: async (userId, decisions) => api.__seed.decide(userId, decisions) };
});
