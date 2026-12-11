# Third-party notices

Gedo Memory depends on the open-source packages below. They aren't included in this repository: npm installs them from each package's lockfile (`core/kernel/package-lock.json`, `core/memory/package-lock.json`). Every installed package carries its own license file, and the Docker image keeps them.

This list covers runtime dependencies only; tools used to develop and test Gedo Memory aren't listed. It's generated from the lockfiles each time the repository is exported.

## Licenses

| License | Packages |
|---|---|
| MIT | 72 |
| BSD-2-Clause | 12 |
| ISC | 8 |
| Apache-2.0 | 5 |
| BSD-3-Clause | 3 |
| (MIT OR GPL-3.0-or-later) | 2 |
| (MIT AND Zlib) | 1 |
| (MIT OR CC0-1.0) | 1 |
| BSD | 1 |
| MPL-2.0 | 1 |
| Python-2.0 | 1 |
| Unlicense | 1 |

## Packages

| Package | Version | License | Used by | Note |
|---|---|---|---|---|
| @anthropic-ai/sdk | 0.128.0 | MIT | `core/kernel` |  |
| @babel/runtime | 7.29.10 | MIT | `core/kernel` |  |
| @ioredis/commands | 1.10.0 | MIT | `core/kernel` |  |
| @mozilla/readability | 0.6.0 | Apache-2.0 | `core/memory` |  |
| @stablelib/base64 | 1.0.1 | MIT | `core/kernel` |  |
| @xmldom/xmldom | 0.8.15 | MIT | `core/memory` |  |
| agent-base | 7.1.4 | MIT | `core/kernel` |  |
| ajv | 8.20.0 | MIT | `core/kernel`, `core/memory` |  |
| ajv-formats | 3.0.1 | MIT | `core/memory` |  |
| argparse | 1.0.10 | MIT | `core/memory` |  |
| argparse | 2.0.1 | Python-2.0 | `core/memory` |  |
| asn1.js | 5.4.1 | MIT | `core/kernel` |  |
| base64-js | 1.5.1 | MIT | `core/memory` |  |
| bluebird | 3.4.7 | MIT | `core/memory` |  |
| bn.js | 4.12.5 | MIT | `core/kernel` |  |
| boolbase | 1.0.0 | ISC | `core/memory` |  |
| buffer-equal-constant-time | 1.0.1 | BSD-3-Clause | `core/kernel` |  |
| cluster-key-slot | 1.1.1 | Apache-2.0 | `core/kernel` |  |
| core-util-is | 1.0.3 | MIT | `core/kernel`, `core/memory` |  |
| cron-parser | 4.9.0 | MIT | `core/kernel` |  |
| css-select | 5.2.2 | BSD-2-Clause | `core/memory` |  |
| css-what | 6.2.2 | BSD-2-Clause | `core/memory` |  |
| cssom | 0.5.0 | MIT | `core/memory` |  |
| debug | 3.2.7 | MIT | `core/memory` |  |
| debug | 4.4.3 | MIT | `core/kernel` |  |
| denque | 2.1.0 | Apache-2.0 | `core/kernel` |  |
| dingbat-to-unicode | 1.0.2 | BSD-2-Clause | `core/memory` |  |
| dom-serializer | 2.0.0 | MIT | `core/memory` |  |
| domelementtype | 2.3.0 | BSD-2-Clause | `core/memory` |  |
| domhandler | 5.0.3 | BSD-2-Clause | `core/memory` |  |
| domutils | 3.2.2 | BSD-2-Clause | `core/memory` |  |
| duck | 0.1.12 | BSD | `core/memory` |  |
| ecdsa-sig-formatter | 1.0.11 | Apache-2.0 | `core/kernel` |  |
| entities | 4.5.0 | BSD-2-Clause | `core/memory` |  |
| entities | 7.0.1 | BSD-2-Clause | `core/memory` |  |
| fast-deep-equal | 3.1.3 | MIT | `core/kernel`, `core/memory` |  |
| fast-sha256 | 1.3.0 | Unlicense | `core/kernel` |  |
| fast-uri | 3.1.9 | BSD-3-Clause | `core/kernel`, `core/memory` |  |
| html-escaper | 3.0.3 | MIT | `core/memory` |  |
| htmlparser2 | 10.1.0 | MIT | `core/memory` |  |
| http_ece | 1.2.0 | MIT | `core/kernel` |  |
| https-proxy-agent | 7.0.6 | MIT | `core/kernel` |  |
| immediate | 3.0.6 | MIT | `core/kernel`, `core/memory` |  |
| inherits | 2.0.4 | ISC | `core/kernel`, `core/memory` |  |
| ioredis | 5.11.1 | MIT | `core/kernel` |  |
| isarray | 1.0.0 | MIT | `core/kernel`, `core/memory` |  |
| jose | 6.2.15 | MIT | `core/kernel` |  |
| js-yaml | 4.3.1 | MIT | `core/memory` |  |
| json-schema-to-ts | 3.1.1 | MIT | `core/kernel` |  |
| json-schema-traverse | 1.0.0 | MIT | `core/kernel`, `core/memory` |  |
| jszip | 3.10.1 | (MIT OR GPL-3.0-or-later) | `core/memory` | Used under MIT |
| jszip | 3.10.2 | (MIT OR GPL-3.0-or-later) | `core/kernel` | Used under MIT |
| jwa | 2.0.1 | MIT | `core/kernel` |  |
| jws | 4.0.1 | MIT | `core/kernel` |  |
| lie | 3.3.0 | MIT | `core/kernel`, `core/memory` |  |
| linkedom | 0.18.12 | ISC | `core/memory` |  |
| lop | 0.4.2 | BSD-2-Clause | `core/memory` |  |
| luxon | 3.7.2 | MIT | `core/kernel` |  |
| mammoth | 1.12.0 | BSD-2-Clause | `core/memory` |  |
| minimalistic-assert | 1.0.1 | ISC | `core/kernel` |  |
| minimist | 1.2.8 | MIT | `core/kernel` |  |
| ms | 2.1.3 | MIT | `core/kernel`, `core/memory` |  |
| node-cron | 3.0.3 | ISC | `core/kernel` |  |
| node-ensure | 0.0.0 | MIT | `core/memory` |  |
| nth-check | 2.1.1 | BSD-2-Clause | `core/memory` |  |
| openai | 6.49.0 | Apache-2.0 | `core/kernel` |  |
| option | 0.2.4 | BSD-2-Clause | `core/memory` |  |
| pako | 1.0.11 | (MIT AND Zlib) | `core/kernel`, `core/memory` |  |
| path-is-absolute | 1.0.1 | MIT | `core/memory` |  |
| pdf-parse | 1.1.1 | MIT | `core/memory` |  |
| pg | 8.23.1 | MIT | `core/kernel` |  |
| pg-boss | 10.4.2 | MIT | `core/kernel` |  |
| pg-cloudflare | 1.4.1 | MIT | `core/kernel` |  |
| pg-connection-string | 2.14.1 | MIT | `core/kernel` |  |
| pg-int8 | 1.0.1 | ISC | `core/kernel` |  |
| pg-pool | 3.14.0 | MIT | `core/kernel` |  |
| pg-protocol | 1.16.1 | MIT | `core/kernel` |  |
| pg-types | 2.2.0 | MIT | `core/kernel` |  |
| pgpass | 1.0.5 | MIT | `core/kernel` |  |
| postgres-array | 2.0.0 | MIT | `core/kernel` |  |
| postgres-bytea | 1.0.1 | MIT | `core/kernel` |  |
| postgres-date | 1.0.7 | MIT | `core/kernel` |  |
| postgres-interval | 1.2.0 | MIT | `core/kernel` |  |
| process-nextick-args | 2.0.1 | MIT | `core/kernel`, `core/memory` |  |
| readable-stream | 2.3.8 | MIT | `core/kernel`, `core/memory` |  |
| redis-errors | 1.2.0 | MIT | `core/kernel` |  |
| redis-parser | 3.0.0 | MIT | `core/kernel` |  |
| require-from-string | 2.0.2 | MIT | `core/kernel`, `core/memory` |  |
| safe-buffer | 5.1.2 | MIT | `core/kernel`, `core/memory` |  |
| safer-buffer | 2.1.2 | MIT | `core/kernel` |  |
| serialize-error | 8.1.0 | MIT | `core/kernel` |  |
| setimmediate | 1.0.5 | MIT | `core/kernel`, `core/memory` |  |
| split2 | 4.2.0 | ISC | `core/kernel` |  |
| sprintf-js | 1.0.3 | BSD-3-Clause | `core/memory` |  |
| standard-as-callback | 2.1.0 | MIT | `core/kernel` |  |
| standardwebhooks | 1.1.1 | MIT | `core/kernel` |  |
| string_decoder | 1.1.1 | MIT | `core/kernel`, `core/memory` |  |
| ts-algebra | 2.0.0 | MIT | `core/kernel` |  |
| type-fest | 0.20.2 | (MIT OR CC0-1.0) | `core/kernel` | Used under MIT |
| uhyphen | 0.2.0 | ISC | `core/memory` |  |
| underscore | 1.13.8 | MIT | `core/memory` |  |
| undici | 8.5.0 | MIT | `core/memory` |  |
| undici | 8.12.3 | MIT | `core/kernel` |  |
| util-deprecate | 1.0.2 | MIT | `core/kernel`, `core/memory` |  |
| uuid | 8.3.2 | MIT | `core/kernel` |  |
| web-push | 3.6.7 | MPL-2.0 | `core/kernel` |  |
| xmlbuilder | 10.1.1 | MIT | `core/memory` |  |
| xtend | 4.0.2 | MIT | `core/kernel` |  |
