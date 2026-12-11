# Contributing

Thanks for taking an interest in Gedo Memory.

## How to help today

- **Bugs.** Open an issue with what you ran, what you expected and what happened. Include the service version (`GET /healthz`), your Node or Docker version, and whether a model was configured. Leave out tokens and real memories.
- **Questions and ideas.** Open an issue. Proposals for the API or the `.gmp` format are welcome; describe the use case first and the shape second.
- **Benchmarks.** If you run Gedo Memory against a public benchmark, an issue with your setup and numbers helps us and other readers. See [docs/benchmarks.md](docs/benchmarks.md).
- **Security problems** don't go in issues. See [SECURITY.md](SECURITY.md).

## Pull requests

We're not accepting pull requests yet. The engine is offered under both the AGPL and a commercial license, so we need a contributor agreement in place before we can merge outside code, and we'll open pull requests once it is. Until then, a pull request will be closed with a pointer back to an issue. Small fixes described in an issue are still very welcome: we'll make the change and credit you.

## How this repository is made

Gedo Memory is developed inside Gedo's main repository and exported here. The export keeps the engine (`core/memory`), the kernel it runs on (`core/kernel`), the `.gmp` specification (`specs/gmp`) and two test fakes from `core/testkit`. Other parts of Gedo, and tests that need them, are left out. Changes land in the main repository first and appear here with the next export.

## Running the tests

You need Node.js 22.19 or later. Each package installs from its own lockfile:

```bash
(cd core/kernel && npm ci && npm test)
(cd core/memory && npm ci && npm test)
```

The kernel uses the built-in `node --test` runner; the engine uses Vitest. Neither needs a model, a network connection or Docker.

## Style

- Plain ES modules (`.mjs`), no build step and no TypeScript.
- The engine uses the kernel only through its public entry points (each area's `index.mjs` and `contract/`), never through its internal files.
- Most code comments are in Chinese. Write new comments in English or Chinese, whichever explains the code better.
- User-facing English uses sentence case and American spelling.

## Conduct

Be kind and assume good faith. We'll remove comments and close issues that harass or demean anyone.
