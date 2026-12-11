# Gedo Memory Pack (`.gmp`)

An open, portable and signable exchange format for personal memory. A `.gmp` file is a ZIP archive of JSON and JSONL files that carries a person's identity, profile, rules and episodes from one AI assistant to another.

| Version | Status | Specification |
|---|---|---|
| v0.2 | Current draft | [English](v0.2/README.en.md) · [中文](v0.2/README.md) · [JSON Schemas and sample](v0.2) |
| v0.1 | Superseded | [中文](v0.1/README.md) · [JSON Schemas and sample](v0.1) |

`0.x` versions are drafts; compatibility guarantees start at `1.0`. Each version's folder holds its JSON Schemas and a sample pack you can validate.

The specification is licensed under the [Apache License 2.0](LICENSE): anyone may implement, extend and use it commercially. Gedo Memory reads and writes `.gmp` (`GET /v1/memory/export.gmp`, `POST /v1/memory/import`).
