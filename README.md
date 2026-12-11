# Gedo Memory

English · [简体中文](README.zh-CN.md) · [日本語](README.ja.md)

Gedo Memory is a memory layer designed to remember your life. It is the memory engine behind [Gedo](https://gedo.ai), released here as a service you can run on your own machine.

It keeps what you said verbatim, extracts dated facts that point back to their source, and lets any AI you connect recall them through one HTTP API. Your memory exports to an open format, the Gedo Memory Pack (`.gmp`), so it can leave with you.

With an overall score of 62.28, Gedo Memory received third prize on the Closed-Source leaderboard of the Text Memory track in Cycle 2 of the Agent Memory Leaderboard (AML), announced and awarded at the finals of the China Society of Image and Graphics (CSIG) challenge on December 5, 2026. [Benchmarks](docs/benchmarks.md) explains what that result measures.

## What's in this repository

| Path | What it is | License |
|---|---|---|
| [`core/memory`](core/memory) | The memory engine and the standalone `gedo-memory` service | AGPL-3.0-only |
| [`core/kernel`](core/kernel) | The runtime it runs on: storage, auth, model routing, jobs | AGPL-3.0-only |
| [`specs/gmp`](specs/gmp) | The `.gmp` format specification and its JSON Schemas | Apache-2.0 |

This isn't the Gedo app. Chat, avatars, tasks, connectors, the clients and Gedo World aren't part of this release. Gedo itself stays a hosted service at [gedo.ai](https://gedo.ai).

## How it works

- **Two layers.** A lossless archive layer keeps the verbatim record. A fact layer keeps atomic facts with provenance and time. Facts index, and the verbatim record answers.
- **Updates don't overwrite.** A changed fact joins a supersession chain on two time axes, so the old value and when it stopped being true stay on record.
- **Admission control.** Every write is triaged on source, confidence and conflict. Corrections, low-confidence items and other people's material wait in a review queue until the owner confirms them.
- **Organizing on three timescales:** on write, at the end of a session and overnight.
- **A bounded read path.** Recall runs over both layers (vector, keyword, entity, time and verbatim routes, fused with reciprocal rank fusion) and assembles context in tiers within a fixed budget.

The design note [Designed to remember your life](https://gedo.ai/labs/gedo-memory-design) explains each choice and what it costs.

The service runs without any model. Extraction then falls back to rules, and without an embedding endpoint recall falls back to keyword search. With a model, extraction and organizing use the one you configure (Anthropic, OpenAI, any OpenAI-compatible endpoint, or a local Ollama).

## Quickstart

```bash
export GEDO_MEMORY_ADMIN_TOKEN="$(openssl rand -hex 24)"
docker run -d --name gedo-memory -p 127.0.0.1:8790:8790 \
  -e GEDO_MEMORY_ADMIN_TOKEN -v gedo-memory-data:/data \
  ghcr.io/gedolabs/gedo-memory:0.1
curl -s localhost:8790/healthz
```

Then create an account, issue tokens, write a memory and recall it: see [docs/quickstart.md](docs/quickstart.md). The same page covers building from source with Docker Compose or running it with Node.

## Documentation

- [Quickstart](docs/quickstart.md): Docker or Node, from an empty server to a first recall and a `.gmp` export
- [Configuration](docs/configuration.md): environment variables and command-line options
- [Connecting an AI](docs/connecting-ai.md): personal access tokens, recall and session ingest
- [API reference](core/memory/openapi.yaml): OpenAPI 3 description of every route the engine serves
- [Benchmarks](docs/benchmarks.md): results on the Agent Memory Leaderboard and what they cover
- [Gedo Memory Pack](specs/gmp): the export format

## Your data

- **You are the data controller.** When you run Gedo Memory yourself, the data stays on your server and Gedo's privacy policy doesn't cover it.
- **No telemetry.** The service sends no analytics and doesn't check for updates. It connects only to the model, embedding and rerank endpoints you configure (by default a local Ollama), to web pages you ask it to import, and to an email provider if you set one.
- **Encrypt the disk.** This release doesn't encrypt data at rest (`VAULT_MODE=off`). Put the data directory or volume on an encrypted disk.
- **The admin API is off by default.** It needs `GEDO_MEMORY_ADMIN_TOKEN` (at least 16 characters), and the Compose file binds the port to `127.0.0.1` only.

## Status

This is the first public release (v0.1). The engine is the same code that runs in Gedo's hosted service; the standalone service around it is new. What the automated tests cover in this form: the JSON file store, a single process, and the full account → write → recall → export → restart → delete chain without a model. Not covered yet: the Postgres storage backend, end-to-end runs against real models, and rate limiting on the admin API.

Most code comments are in Chinese. Questions in English are welcome.

## Contributing, security and trademarks

- [CONTRIBUTING.md](CONTRIBUTING.md): how to report bugs and propose changes
- [SECURITY.md](SECURITY.md): how to report a vulnerability privately
- [TRADEMARKS.md](TRADEMARKS.md): how you may use the Gedo name and logo

## License

The engine (`core/memory`) and the kernel (`core/kernel`) are licensed under the [GNU Affero General Public License v3.0 only](LICENSE). If you run a modified version as a network service, the AGPL requires you to offer its source to the people who use it. For a commercial license without these terms, [contact us](https://gedo.ai/support).

The Gedo Memory Pack specification (`specs/gmp`) is licensed under the [Apache License 2.0](specs/gmp/LICENSE).

Copyright (c) 2026 GEDO PTE. LTD. See [NOTICE](NOTICE) and [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md).
