# Quickstart

From an empty server to a first recall and a `.gmp` export. Takes about five minutes.

## 1. Start the service

### With the published image

You need Docker.

```bash
export GEDO_MEMORY_ADMIN_TOKEN="$(openssl rand -hex 24)"
docker run -d --name gedo-memory -p 127.0.0.1:8790:8790 \
  -e GEDO_MEMORY_ADMIN_TOKEN -v gedo-memory-data:/data \
  ghcr.io/gedolabs/gedo-memory:0.1
curl -s localhost:8790/healthz
```

`/healthz` answers with `{"ok":true,"service":"gedo-memory","version":"0.1.0",…,"admin":true}`. The data lives in the `gedo-memory-data` volume and survives restarts and upgrades. To pass model keys or point at Ollama on the host, add `-e` options (see [configuration](configuration.md)) and, on Linux, `--add-host host.docker.internal:host-gateway`.

### With Docker Compose, from source

You need Docker with Compose v2.

```bash
git clone https://github.com/GedoLabs/gedo-memory.git
cd gedo-memory/core/memory
export GEDO_MEMORY_ADMIN_TOKEN="$(openssl rand -hex 24)"
docker compose up -d --build
curl -s localhost:8790/healthz
```

The Compose file builds the image from your checkout, passes the model and embedding variables through, and looks for Ollama on the host.

### With Node

You need Node.js 22.19 or later.

```bash
git clone https://github.com/GedoLabs/gedo-memory.git
cd gedo-memory
(cd core/kernel && npm ci --omit=dev)
(cd core/memory && npm ci --omit=dev)
export GEDO_MEMORY_ADMIN_TOKEN="$(openssl rand -hex 24)"
GEDO_DATA_DIR=./data node core/memory/scripts/serve.mjs --port 8790 --jobs
```

The two packages install separately, each from its own lockfile. `--jobs` turns on the scheduled jobs and the ingest queue.

### Pick a model (optional)

With no model configured, extraction is rule-based. To use a model, set one of these before starting (see [configuration](configuration.md) for the full list):

```bash
export ANTHROPIC_API_KEY=…                                  # Anthropic
# or
export LLM_PROVIDER=openai OPENAI_API_KEY=… OPENAI_MODEL=…    # OpenAI or any OpenAI-compatible endpoint
```

For semantic recall the service looks for a local [Ollama](https://ollama.com) with `qwen3-embedding:0.6b`. If it can't find one, recall uses keywords only.

## 2. Create an account and two tokens

Everything under `/admin/` takes the admin token. Here and below, `$BASE` is the service address:

```bash
BASE=http://localhost:8790
ADMIN="Authorization: Bearer $GEDO_MEMORY_ADMIN_TOKEN"

curl -s -X POST $BASE/admin/users -H "$ADMIN" -H 'Content-Type: application/json' \
  -d '{"email":"mina@example.com","display_name":"Mina","language":"en","timezone":"Europe/Lisbon"}'
# → {"user":{"id":"…", …}}
USER_ID=…   # the id from the response
```

Issue an owner token (a session token, for the owner's own routes) and a personal access token for an AI you connect:

```bash
curl -s -X POST $BASE/admin/users/$USER_ID/tokens -H "$ADMIN" -H 'Content-Type: application/json' \
  -d '{"kind":"session","label":"owner"}'
# → {"token":"gm_ses_…", …}

curl -s -X POST $BASE/admin/users/$USER_ID/tokens -H "$ADMIN" -H 'Content-Type: application/json' \
  -d '{"kind":"pat","scopes":["memory.read","memory.ingest"],"label":"My assistant"}'
# → {"token":"gm_pat_…","id":"pat_…", …}

OWNER="Authorization: Bearer gm_ses_…"
AGENT="Authorization: Bearer gm_pat_…"
```

The plain token comes back only this once; the service stores a hash. Revoke a token with `DELETE /admin/tokens/<id>`.

## 3. Write a memory

As the owner:

```bash
curl -s -X POST $BASE/v1/memory/capture -H "$OWNER" -H 'Content-Type: application/json' \
  -d '{"type":"important_info","content_raw":"I moved to Lisbon in March 2026 for a new job."}'

curl -s $BASE/v1/me/episodes -H "$OWNER"
```

## 4. Recall it from an AI

With the personal access token:

```bash
curl -s -X POST $BASE/v1/memory/recall -H "$AGENT" -H 'Content-Type: application/json' \
  -d '{"query":"Where did I move to?"}'
# → {"contract_version":"1.8","data":[{"id":"…","content_raw":"I moved to Lisbon in March 2026 for a new job.", …}], …}
```

An AI can also hand over whole conversations. See [Connecting an AI](connecting-ai.md).

## 5. Export a `.gmp`

```bash
curl -s $BASE/v1/memory/export.gmp -H "$OWNER" -o mina.gmp
unzip -l mina.gmp
```

The pack follows the [Gedo Memory Pack specification](../specs/gmp). To import it into another account, send the file as the request body:

```bash
curl -s -X POST $BASE/v1/memory/import -H "$OWNER" -H 'Content-Type: application/octet-stream' --data-binary @mina.gmp
```

## 6. Delete the account

```bash
curl -s -X DELETE $BASE/admin/users/$USER_ID -H "$ADMIN"
```

This removes the account, its tokens, settings, conversations and every memory, including vectors. Tokens stop working at once.

## Next

- [Configuration](configuration.md): models, embeddings, ports and storage
- [API reference](../core/memory/openapi.yaml): every route
