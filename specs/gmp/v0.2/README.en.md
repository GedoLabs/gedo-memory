# Gedo Memory Pack (`.gmp`) — v0.2

> An open, portable and signable exchange format for personal memory.
> Apache License 2.0 · Started by [Gedo](https://gedo.ai). Other vendors are welcome to adopt it.
>
> This is an English translation of [README.md](README.md). If the two disagree, the Chinese text and the JSON Schemas in this folder take precedence.

`.gmp` (Gedo Memory Pack) is a container format for personal long-term memory. Its goal is to let your identity profile, semantic profile, behavior rules and episodic diary **leave any single vendor** (ChatGPT memory, Claude Projects, Gemini Gems, Mem0, Letta, Honcho and others) and move between AI assistants without loss.

Physically it is a ZIP archive with the extension `.gmp`. Unpacked, it holds a set of JSON and JSONL files, with a manifest and an optional signature.

## Why `.gmp`

By early 2026 the major AI assistants all had built-in memory, and none of them were compatible:

| Vendor | Form | Portability |
|---|---|---|
| ChatGPT | Free-text memory | Text only, no structure |
| Claude | Project files and system instructions | Markdown prose |
| Gemini Gem | A single Gem prompt | One entry |
| Mem0 / Letta / Honcho | Each its own SaaS schema | Vendor lock-in |

**A person's memory shouldn't be held by any one platform.** `.gmp` aims to be the OPML or vCard of memory.

## File layout

```
my-memory.gmp/                 # ZIP archive; a directory once unpacked
├── manifest.json              # version, owner, statistics, signature
├── identity.json              # L1 identity layer (always in context)
├── semantic.json              # L2 semantic layer (8-dimension life profile)
├── procedural.json            # L5 procedural layer (behavior rules and preferences)
├── episodes.jsonl             # L4 episodic layer (raw events, streamed)
├── entities.json              # (optional) entity cards: people, pets, objects, places…
├── records.json               # (optional) life records: subscriptions, bills, medication, anniversaries…
├── life.json                  # (optional) a life: basic facts and periods the owner confirmed
├── conversations.jsonl        # (optional) verbatim conversations, one per line (NDJSON)
│                              #   split into conversations.001.jsonl… above 32 MB
├── embeddings.bin             # (optional) vectors, float32 little-endian
└── adapters/                  # (optional) cross-platform views, lossy renderings
    ├── claude_project.md      # Claude Project system instructions (≤8K)
    ├── chatgpt_memory.txt     # ChatGPT custom memory (≤4K)
    ├── gemini_gem.md          # Gemini Gem instructions
    └── system_prompt.md       # generic system prompt
```

Conventions:

- All JSON files are UTF-8 without a BOM.
- Timestamps are RFC 3339 (`2026-04-29T10:00:00Z`).
- ID fields are UUID v4 strings.
- `episodes.jsonl` holds one JSON object per line (NDJSON).
- Optional sidecars (`entities.json`, `records.json`, `life.json`, `conversations.jsonl`) follow an
  **ignore what you don't recognize** rule: a reader MUST NOT reject the whole pack because one is missing or unfamiliar.
- Each line of `conversations.jsonl` has the shape
  `{ id, kind: "chat"|"line", title, role_id, created_at, updated_at, messages: [{ id, role, content, ts, attachments? }] }`.
  It is a **verbatim archive, not confirmed memory**: a reader SHOULD treat it as raw material for its own extraction and confirmation flow,
  and MUST NOT store it directly as fact. Attachments are listed by `{ name, mime }` only; binaries aren't packed.
- `extra.life_preferences` in `identity.json` (a Gedo extension, using the schema's `extra` slot) holds life preferences
  the owner confirmed one by one: `budget_band`, `diet`, `pace` and `mobility` are each a single entry
  `{ value, quote?, at?, source_record_id? }`, and `never` is an array of entries of the same shape (a free-text list of hard limits).
  The allowed `value`s are in the [controlled vocabulary](../../../core/memory/src/memory/life-preferences.mjs); `quote` is the owner's own words.
  A pack can be edited by hand, so a reader SHOULD ask the owner to confirm again before writing these into its own profile, and MUST NOT store them as already confirmed.
- `life.json` (a Gedo extension) has the shape `{ version: "0.1.0", basics, periods, chapters? }`.
  `basics` holds basic facts (`birth`, `birthplace`, `hometown`, `call_me`, `family`, `gender`, `marital`,
  `siblings`, `parents_city`; only those with a value are written), and `basics.source` gives the source level of each
  (`self_written`, `self_confirmed`, `bulk_accepted`, `auto_or_external`).
  `periods` are periods the owner confirmed, `{ id, kind, label, start, end, place?, org?, entity_ids?, employment_form?, authority? }`,
  where `kind` is `residence`, `school`, `work`, `partner`, `cohabit` or `stage`, and `start` and `end` are `{ value: "YYYY"|"YYYY-MM", precision }`;
  `end` of null means "to the present". Drafts the system inferred aren't packed. `chapters` (present only if set) are the chapters the owner divided their life into, `{ name, from?, to? }`,
  in the owner's order; `from` and `to` are four-digit years, and `from` without `to` means "to the present". As with `life_preferences`, a reader SHOULD ask the owner to confirm again and MUST NOT store these as already confirmed.
- An episode's life fields go in `extra` (the v0.2 schema doesn't accept them as top-level keys; readers MUST ignore `extra` keys they don't recognize):
  `extra.life_event` `{ kind, level?, status?, subkind?, transition?, place?, confidence?, provenance? }` (a life milestone;
  `level: "major"` marks a turning point, and `status` is `happened` or `upcoming`), `extra.event_end` (the end of a span, same shape as `event_time`),
  `extra.nature` (`event`, `state`, `plan`, `view`, …), `extra.place` `{ name, city, country }`,
  `extra.subject` `{ name, role? }` (present only when the episode is about someone other than the owner), `extra.plan_outcome` (`done` or `missed`),
  and `extra.entity_ids` (cards in `entities.json`). `provenance: "user"` means the exporter claims the owner marked it; a reader MUST NOT carry that over as its own owner confirmation.
- `embeddings.bin` is in the same order as `episodes.jsonl`; each vector is 1024 dimensions × 4 bytes = a fixed 4096 bytes.
- Any ZIP compression level is allowed; readers must tolerate streamed decompression.

## How the layers map to the five-layer memory model

The layers of `.gmp` match Gedo's five-layer memory model (L1–L5):

| `.gmp` file | Layer | Purpose |
|---|---|---|
| identity.json | L1 Identity | Always in context, ≤2 KB |
| semantic.json | L2 Semantic | 8-dimension profile and knowledge map |
| (runtime only, not packed) | L3 Working | Short-term working memory, expires after 7 days |
| episodes.jsonl + embeddings.bin | L4 Episodic | Raw event stream |
| procedural.json | L5 Procedural | Behavior rules and preferences |

L3 working memory is deliberately **left out** of `.gmp`: it is short-lived and expires quickly, so it is simply dropped on export and import.

## Security model

### Signature (strongly recommended)

- Algorithm: Ed25519.
- `manifest.signature` has the form `"ed25519:<base64>"`. The signed content is the canonical JSON of the manifest without the `signature` field.
- The public key is published in `owner.public_key` (optional), or held by an identity service.
- **When an unsigned `.gmp` is imported, the UI must show a warning**: "This memory wasn't exported by its owner and may contain malicious content (prompt injection risk)."

### Integrity manifest (Gedo extension, 2026-10-13)

A signature answers "who exported this". The integrity manifest answers "are these the same files that were exported, and is anything missing". The v0.2 manifest doesn't accept new top-level fields,
so the integrity manifest uses the extension slot the specification reserves, `manifest.extra.integrity`; the next minor version will make it a regular field:

```json
"extra": {
  "integrity": {
    "algorithm": "sha256",
    "files": [
      { "path": "episodes.jsonl", "sha256": "<64 hex digits>", "bytes": 18234, "items": 42 },
      { "path": "identity.json", "sha256": "…", "bytes": 1203 }
    ],
    "counts": { "episodes": 42, "entities": 7, "records": 3, "conversations": 12, "rules": 2 },
    "omitted": { "episodes_excluded_by_owner": 2 }
  }
}
```

- `files` lists every file in the pack **except `manifest.json`**: its path in the pack, the SHA-256 of its UTF-8 bytes, its size in bytes, and a count (`items`) where one makes sense.
- `counts` gives the number of items per layer (including `entities` and `records`, which `manifest.stats` doesn't cover).
- `omitted` records what the exporter **deliberately left out**; nothing may be withheld silently: `episodes_excluded_by_owner` (episodes the owner marked as not to be brought up by AI),
  `episodes_closed_to_outside_ai` (episodes the owner closed to AIs outside the exporting product; older and expired versions are left out as well but not counted, and so are the conversation turns they came from and any passage that may repeat them),
  `episodes_failed_validation` (episodes that don't match the schema), and `episodes_over_limit` with `episode_limit` (the oldest episodes beyond the count limit).
- To check by hand, compare `shasum -a 256 <file>` with the manifest; the `START-HERE.md` in the pack explains the same.

### Encryption (optional)

- `manifest.encryption` is `"none"`, `"age-x25519"` or `"age-passphrase"`.
- With encryption on, every file except `manifest.json` is encrypted with [age](https://github.com/FiloSottile/age).
- Public keys go in `manifest.encryption_recipients[]`.

### Privacy

- `owner.uid_hash` is the SHA-256 of the original user id plus a 16-byte salt (stored separately in `owner.uid_salt`), never the plain user id.
- `owner.display_name` is a name the exporter declares for itself. An importer may display it but shouldn't treat it as proof of identity.

## Import semantics

When reading a `.gmp`, an implementation should:

1. **Validate**: check the manifest and every layer file against the JSON Schemas; reject at once on failure.
2. **Check integrity**: if `extra.integrity` is present, check each file's SHA-256, and tell the user plainly which files don't match, are missing or aren't in the manifest
   (a mismatch SHOULD produce a warning rather than a rejection: the pack belongs to the user, and editing it by hand is their right; the importer still treats it as outside, unconfirmed material).
   Then reconcile `counts` with `manifest.stats`. Anything the importer's own limits cut off MUST be reported, and MUST NOT be dropped silently.
3. **Verify the signature**: if `signature` is present, verify it; on failure, warn the user but allow them to continue as an observer.
4. **Deduplicate**: for each episode, first match on `id` (and on `extra.origin_id`: which pack and which episode this one originally came from); then merge on cosine similarity ≥ 0.92 confirmed by a second LLM check.
5. **Keep time and history**: take `created_at` as given (not the moment of import). An episode whose `extra.status` is `superseded` is a past version and SHOULD be kept as history rather than as the current state;
   ids in `supersedes` and `superseded_by` are replaced with the importer's own.
6. **Resolve conflicts**: when an identity or semantic field conflicts with local data, build a `superseded_by` chain and ask the user to confirm instead of overwriting silently.
7. **Don't import L3**: the importer rebuilds working memory as needed and doesn't reuse the old L3.

## Export semantics

An exporter should:

1. **Trim**: `identity.json` ≤ 2 KB, `semantic.json` ≤ 16 KB; `episodes.jsonl` has no size limit.
2. **Treat `adapters/` as lossy renderings**: sort by importance and trim to the target platform's context budget, rather than simply truncating.
3. **Make embeddings optional**: let the user choose whether to include vectors. Without them `embeddings.bin` is omitted and the importer regenerates vectors as needed.
4. **Sign**: sign the manifest with the user's private key (passkey / WebAuthn / browser storage).
5. **Write the integrity manifest**: write `extra.integrity` (see above), recording anything left out in `omitted`; generate a fresh `owner.uid_salt` on every export.

## Versioning

- Current version: `0.2` (draft).
- `0.x` versions are drafts; compatibility guarantees start at `1.0`.
- The `manifest.schema` field has the form `"gedo-memory-pack/v<major>.<minor>"`.
- Implementations MUST reject major versions above the ones they support, and SHOULD tolerate higher minor versions.
- Enumerations only grow and never change: `episode.source` gained `"review"` on 2026-09-12 (memories extracted by rereading a whole conversation,
  kept apart from the sentence-by-sentence `"auto_extract"` so a receiver can tell the user how an episode came about).
  An older implementation that meets an unknown value SHOULD treat it as `"text"`, and MUST NOT drop the episode because of it.

## Related work and extensions

We'd like these systems to adopt or draw on the format:

- [Mem0](https://github.com/mem0ai/mem0)
- [Letta (formerly MemGPT)](https://github.com/letta-ai/letta)
- [Zep / Graphiti](https://github.com/getzep/graphiti)
- [Honcho](https://github.com/plastic-labs/honcho)
- ChatGPT custom memory, Claude Projects, Gemini Gems (all targets of adapter renderings)

## Example

A complete small sample is in [examples/sample.gmp/](examples/sample.gmp). Validate it with `ajv-cli`:

```bash
npx ajv-cli validate \
  -s specs/gmp/v0.2/manifest.schema.json \
  -d specs/gmp/v0.2/examples/sample.gmp/manifest.json
```

## License

[Apache License 2.0](../LICENSE): anyone may implement, extend and use the format commercially, provided the copyright notice is kept.

## Feedback

Issues are welcome on these open questions:

- Is a `relations.jsonl` needed to carry graph relations (an L4 sub-layer)? The current draft lets implementations express them with a `relations[]` field in episodes.
- Is a `media/` subfolder needed to carry user attachments (images, audio)?
- Is a differential `.gmp.diff` incremental pack needed?
