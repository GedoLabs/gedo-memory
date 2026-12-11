# Connecting an AI

An AI assistant, agent or app connects to Gedo Memory with a **personal access token** (PAT) and two HTTP calls: one to recall, one to hand over a conversation. Each token is one connection. Its scopes, its settings and everything it reads are tracked per token, so the owner can see and revoke each connection on its own.

This release has no MCP endpoint. Gedo's hosted service offers one; here, connect over the REST API below.

## Issue a token

```bash
curl -s -X POST $BASE/admin/users/$USER_ID/tokens -H "Authorization: Bearer $GEDO_MEMORY_ADMIN_TOKEN" \
  -H 'Content-Type: application/json' \
  -d '{"kind":"pat","scopes":["memory.read","memory.ingest"],"label":"My assistant","prefs":{"sessions":"candidates"}}'
```

| Scope | Allows |
|---|---|
| `memory.read` | `POST /v1/memory/recall` and reading back conversations this connection wrote |
| `memory.ingest` | `POST /v1/memory/sessions` and listing what this connection wrote |
| `sources.write` | Adding source documents (`POST /v1/memory/sources`) and listing collections |

A PAT can't call the owner's own routes (`/v1/me/*`, `/v1/memory/capture` and so on). Those take the owner's session token.

### Connection settings

`prefs` decides what happens to conversations this connection hands over. Change it any time with `PATCH /admin/tokens/<id>`; it applies to the next request.

| Setting | Values |
|---|---|
| `sessions` | `candidates` (default): facts extracted from the conversation wait in the owner's review queue. `as_own`: treated like the owner's own conversation and remembered directly. `off`: refused with `409 sessions_off`. |
| `assistant` | `adopted` (default): what the other AI said is kept as context. `none`: only the person's side is kept. |

Other options on the token: `redact_pii` (default `true`) masks personal identifiers in what the connection reads, and `share` narrows which kinds of memory it can see.

## Recall

```http
POST /v1/memory/recall
Authorization: Bearer gm_pat_…
Content-Type: application/json

{ "query": "What does she eat?", "top_k": 10 }
```

| Field | Meaning |
|---|---|
| `query` | Required. Natural-language question or keywords. |
| `top_k` | 1–100, default 10. |
| `render` | `gmp` (default) returns each memory in the `.gmp` episode shape, with the text in `content_raw`. `answer` adds `content` (the text prefixed with its date, ready to put in a prompt) and `score`. |
| `include_sessions` | `true` also searches the verbatim conversations this connection wrote. |
| `since` | ISO date; only memories from then on. |
| `purpose` | Short note on why the AI is reading, kept in the owner's access log. |

The response is `{ "contract_version": "…", "data": [ … ] }`. Where it's known, an item carries `authority`, so an AI can tell what the owner wrote from what a model inferred. Every read is logged against the token before the data goes out.

## Hand over a conversation

```http
POST /v1/memory/sessions
Authorization: Bearer gm_pat_…
Content-Type: application/json

{
  "request_id": "req-2026-12-11-001",
  "session_id": "trip-planning",
  "title": "Trip planning",
  "messages": [
    { "id": "m1", "role": "user", "content": "We're going to Kyoto in April.", "timestamp": "2026-12-11T09:00:00Z" },
    { "id": "m2", "role": "assistant", "content": "Sounds great." }
  ]
}
```

- `request_id` makes the call idempotent: send the same one again after a timeout and it joins the batch already in flight.
- `session_id` is your own id for the conversation. Later batches with the same id extend it.
- `role` is `user`, `assistant`, or `human` (another person, with a `name`).
- By default the call returns once the text is stored and extraction is queued. Pass `"wait": "extracted"` to wait until extraction has finished.

Read back what you wrote with `GET /v1/memory/sessions`, `GET /v1/memory/sessions/<session_id>` and `GET /v1/memory/sessions/<session_id>/messages`.

## Limits

Each connection has its own rate limits on recall and on conversation batches; going over returns `429` with `Retry-After`. Messages and batches have size caps, reported in the error's `detail`.

The full request and response shapes are in the [API reference](../core/memory/openapi.yaml).
