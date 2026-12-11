# Benchmarks

## Agent Memory Leaderboard, Cycle 2

In the second Agent Memory Challenge, organized by the China Society of Image and Graphics (CSIG), Gedo Memory placed **3rd on the [AML Commercial Products leaderboard for Text Memory](https://agentmemories.ai/leaderboard/industry/textual?board=commercial&lang=en), with an overall score of 62.28**, and 5th on the [Closed-Source Methods leaderboard](https://agentmemories.ai/leaderboard/industry/textual?lang=en). Results were announced on November 19, 2026. On the Closed-Source leaderboard, Gedo Memory received **third prize** in the Text Memory track, awarded at the CSIG Challenge finals on December 5, 2026. The cycle published 292 valid leaderboard records; the text track covers more than 6,000 evaluation instances.

| Capability | Gedo Memory | Rank (commercial) | Top score |
|---|---|---|---|
| A Explicit fact recall | 66.27 | 3 | 70.85 |
| B Relational / multi-hop reasoning | 58.23 | 3 | 64.40 |
| C Time and event sequences | 62.65 | 4 | 67.05 |
| D Memory governance | 73.20 | 12 | 78.10 |
| S Streaming memory | 52.29 | 12 | 63.11 |
| G In-context learning, rules and procedures | 58.65 | 15 | 61.78 |
| E Personalization and care | 41.58 | 18 | 54.70 |
| H Epistemic safety and privacy | 62.77 | 49 | 81.98 |

*Source: AML Cycle 2 Commercial Products leaderboard, Text Memory, public table. Ranks taken column by column.*

Fact recall, multi-hop reasoning and time sequences ranked in the top four. Epistemic safety and privacy is where the gap to the leaders is widest. The write-up [Gedo Memory places 3rd on the AML Cycle 2 Commercial Products leaderboard](https://gedo.ai/labs/aml-cycle-2) covers the benchmark and each capability in more detail.

## What was evaluated

Be precise about what this score measures before comparing it with your own runs.

- **The hosted engine, not this exact build.** The submission ran Gedo's engine at a fixed version, inside Gedo's own backend rather than the standalone service released here. The memory code is the code in this repository.
- **Through an evaluation adapter.** AML calls an Add / Search API. The adapter gave each AML user its own account and personal access token, and passed Add to `POST /v1/memory/sessions` (with `"wait": "extracted"`). Search used the engine's recall chain, the one behind `POST /v1/memory/recall` described in [Connecting an AI](connecting-ai.md).
- **With choices an owner would normally make.** The connection was set to treat conversations as the owner's own (`as_own`) and to share every kind of memory, and every extracted candidate was accepted without review. That is an upper-bound setting.
- **With a contest layer on top.** For this benchmark the adapter added an extra extraction pass per Add, query planning, reranking and evidence formatting tuned to the AML interface. That layer isn't part of this release.
- **Models.** Extraction and reranking used Claude Haiku 5.5; embeddings used `qwen3.7-text-embedding` (1,024 dimensions). The answering and judging models are fixed by the platform.

## Reproducing

The result can't yet be reproduced from this repository alone, because the evaluation adapter and its contest layer aren't released.

You can run the same harness against your own `gedo-memory`: the [AML evaluation protocol](https://github.com/AML-memory/agent-memory-leaderboard) is public, and the two calls above are all an adapter needs. Expect different numbers: without the contest layer, with different models, and with the standalone service's defaults. If you do, we'd like to hear how it went. Open an issue with your setup and results.
