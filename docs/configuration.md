# Configuration

`gedo-memory` reads its settings from environment variables and a few command-line options. Everything has a working default except the data directory and the admin token, which you should always set.

The kernel reads more variables than these. The others belong to parts of Gedo that aren't in this release, and the service doesn't need them.

With Docker Compose, only the variables listed in [`core/memory/docker-compose.yml`](../core/memory/docker-compose.yml) reach the container. To set any other variable on this page, add it to the `environment` section there.

## Service

| Variable | Option | Default | Meaning |
|---|---|---|---|
| `GEDO_DATA_DIR` | | (see below) | Where everything is stored: accounts, token hashes, settings, conversations and memories. **Always set it.** Without it the service writes to a temporary directory and the data is lost when the process exits. The Docker image sets `/data`. |
| `GEDO_MEMORY_PORT` | `--port` | `8790` | Port to listen on. `0` picks a free one. |
| `GEDO_MEMORY_HOST` | `--host` | `127.0.0.1` | Address to bind. The Docker image sets `0.0.0.0`; the Compose file still publishes the port on `127.0.0.1` only. |
| `GEDO_MEMORY_ADMIN_TOKEN` | | unset | Bearer token for `/admin/*`. Unset means the admin API is off (`403 admin_disabled`). Shorter than 16 characters and the service refuses to start. |
| `GEDO_MEMORY_ADMIN_TOKEN_FILE` | | unset | Read the admin token from a file instead (for Docker or Kubernetes secrets). |
| `GEDO_MEMORY_JOBS` | `--jobs` | off (`on` in the Docker image) | Run the scheduled jobs and the ingest queue: nightly, weekly and quarterly organizing, and source ingestion. Times use standard cron syntax and can be changed, for example `MEMORY_NIGHTLY_CRON` (default `0 3 * * *`). |
| `GEDO_MEMORY_CONFIG` | `--config` | unset | Optional JSON file with fixed users and tokens, for tests and scripted setups. Tokens from this file live in memory only and can't be revoked through the admin API. |
| `GEDO_MEMORY_TASKS` | `--tasks` | unset | Optional module that registers your own model tasks with the router. It exports `llmTasks` as `{ <owner>: { "<owner>.<task>": definition } }`. |
| `VAULT_MODE` | | `off` | The only mode in this release: data is stored unencrypted, so encrypt the disk. Encryption at rest lives in a part of Gedo that isn't released. |

## Models

With no model configured, no model provider is created and the service makes no outbound calls. Extraction falls back to rules and recall to keyword search.

| Variable | Meaning |
|---|---|
| `ANTHROPIC_API_KEY` | Use Anthropic. |
| `CLAUDE_FAST_LANE` | `on` lets extraction use a fast Claude model (needs `ANTHROPIC_API_KEY`). Off unless set; the Compose file sets `on`. |
| `LLM_PROVIDER` | `anthropic` (default) or `openai`. |
| `OPENAI_API_KEY`, `OPENAI_BASE_URL`, `OPENAI_MODEL` | OpenAI, or any OpenAI-compatible endpoint when `LLM_PROVIDER=openai`. |
| `CHEAP_MODEL`, `CHEAP_BASE_URL` | A cheaper model for high-volume extraction. The key defaults to `OPENAI_API_KEY`. |
| `GEDO_LLM_BASE_URL`, `GEDO_LLM_MODEL`, `GEDO_LLM_API_KEY` | A local OpenAI-compatible lane for extraction, such as Ollama. |
| `ENABLE_LLM` | `false` turns all model calls off even when keys are set. |
| `HTTPS_PROXY` | Send model traffic through a proxy. |

### Local models with Ollama

```bash
export LLM_PROVIDER=openai OPENAI_API_KEY=ollama \
  OPENAI_BASE_URL=http://localhost:11434/v1 OPENAI_MODEL=qwen3:8b \
  GEDO_LLM_BASE_URL=http://localhost:11434/v1 GEDO_LLM_MODEL=qwen3:8b
```

Inside Docker, use `http://host.docker.internal:11434` instead of `localhost`, or start the bundled Ollama container with `docker compose --profile ollama up -d` and point the URLs at `http://ollama:11434`.

## Embeddings

Vectors power semantic recall. If the embedding endpoint isn't reachable, recall falls back to keywords and nothing fails.

| Variable | Default | Meaning |
|---|---|---|
| `EMBEDDING_PROVIDER` | `ollama` | `ollama`, `openai`, `openai-compatible` or `qwen3-embedding` (Alibaba Cloud). |
| `EMBEDDING_MODEL` | `qwen3-embedding:0.6b` | Model name. |
| `EMBEDDING_DIM` | `1024` | Vector size. |
| `OLLAMA_BASE_URL` | `http://localhost:11434` | Where Ollama runs. |
| `EMBEDDING_BASE_URL`, `EMBEDDING_API_KEY` | | Endpoint and key for a hosted provider. |

Changing the embedding model means recomputing vectors: vectors from different models are never compared, even at the same size. The vector upkeep job treats old vectors as missing and fills them in again.

## Optional services

| Variable | Meaning |
|---|---|
| `COHERE_API_KEY`, `COHERE_RERANK_MODEL` | Rerank recall results with Cohere. Without it, results are reranked by the configured model or locally. |
| `RESEND_API_KEY`, `EMAIL_FROM` | Send the owner an email when a `.gmp` import finishes, through Resend. Without them, no email is sent. |

## Storage

The service stores everything as JSON files and JSONL logs under `GEDO_DATA_DIR`, in one process. Back up that directory to back up everything. The kernel also has a Postgres backend (`STORE_BACKEND=postgres`, `DATABASE_URL`); it runs in Gedo's hosted service but isn't covered by this release's tests.
