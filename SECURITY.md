# Security

## Reporting a vulnerability

Report vulnerabilities privately through GitHub: open the repository's **Security** tab and choose **Report a vulnerability** ([direct link](https://github.com/GedoLabs/gedo-memory/security/advisories/new)). Please don't open a public issue, pull request or discussion about it.

Include what's affected, how to reproduce it and what an attacker could do with it. A minimal proof of concept helps. Don't use real people's memories in it.

We'll acknowledge your report, keep you posted while we work on a fix, and credit you in the advisory unless you'd rather stay anonymous. Please give us a reasonable time to release a fix before you publish details.

## Scope

In scope: the code in this repository, including the standalone `gedo-memory` service, its admin API, token handling, the recall and ingest routes, `.gmp` import and export, and the Docker image built from it.

For Gedo's hosted service at gedo.ai, use [Gedo support](https://gedo.ai/support) instead.

Out of scope: issues that need an already-leaked admin token or direct access to the data directory, and deployments that expose the admin API to the internet against the defaults.

## Supported versions

Security fixes go into the latest release. Update to it to receive them.

## Running it safely

- Keep `GEDO_MEMORY_ADMIN_TOKEN` secret and long. Leave the admin API unset if you don't need it.
- Keep the service behind a reverse proxy with TLS if anything other than the local machine talks to it.
- This release doesn't encrypt data at rest. Put the data directory on an encrypted disk.
- Give each connected AI its own personal access token with only the scopes it needs, and revoke tokens you no longer use.
