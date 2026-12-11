# Gedo Memory

[English](README.md) · 简体中文 · [日本語](README.ja.md)

Gedo Memory 是为记住你的人生而设计的记忆层。它是 [Gedo](https://gedo.ai) 背后的记忆引擎，在这里作为一项可以在你自己的机器上运行的服务发布。

它原样保存你说过的话，从中提取带日期、能追溯到出处的事实，并让你接入的任何 AI 通过同一套 HTTP API 召回它们。你的记忆可以导出为开放格式 Gedo Memory Pack（`.gmp`）记忆包，随你带走。

Gedo Memory 以综合得分 62.28 获 AML（Agent Memory Leaderboard，记忆之巅排行榜）第二期文本记忆赛道闭源榜三等奖，2026 年 12 月 5 日在中国图像图形学会（CSIG）挑战赛总决赛现场公布并颁奖。这个成绩衡量的是什么，见[评测结果](docs/benchmarks.md)。

> 除本页外，文档目前只有英文。

## 仓库里有什么

| 路径 | 是什么 | 许可 |
|---|---|---|
| [`core/memory`](core/memory) | 记忆引擎与独立的 `gedo-memory` 服务 | AGPL-3.0-only |
| [`core/kernel`](core/kernel) | 它运行所依赖的内核：存储、鉴权、模型路由、定时任务 | AGPL-3.0-only |
| [`specs/gmp`](specs/gmp) | `.gmp` 格式规范及其 JSON Schema | Apache-2.0 |

这不是 Gedo 应用本身。对话、分身、任务、连接器、各个客户端和 Gedo 世界都不在这次发布里。Gedo 本身仍是 [gedo.ai](https://gedo.ai) 上的托管服务。

## 工作原理

- **两层。** 无损的存档层保存原话，事实层保存带出处和时间的原子事实。用事实做索引，用原话作答。
- **更新不覆盖。** 变了的事实进入一条双时间轴的替代链，旧值以及它从什么时候起不再成立都留在记录里。
- **准入控制。** 每次写入都按来源、置信度和冲突分流。更正、低置信度的条目和关于别人的材料先进待确认队列，等主人确认。
- **三个时间尺度上的整理：** 写入时、一次会话结束时、每天夜里。
- **有上限的读取路径。** 召回同时走两层（向量、关键词、实体、时间、原话几路，用倒数排名融合合并），在固定预算内分层组装上下文。

设计说明 [Designed to remember your life](https://gedo.ai/labs/gedo-memory-design) 讲了每个取舍和它的代价。

服务不配任何模型也能运行：提取退回规则，没有向量接口时召回退回关键词检索。配了模型，提取和整理就用你配置的那个（Anthropic、OpenAI、任何兼容 OpenAI 的接口，或本机的 Ollama）。

## 快速开始

```bash
export GEDO_MEMORY_ADMIN_TOKEN="$(openssl rand -hex 24)"
docker run -d --name gedo-memory -p 127.0.0.1:8790:8790 \
  -e GEDO_MEMORY_ADMIN_TOKEN -v gedo-memory-data:/data \
  ghcr.io/gedolabs/gedo-memory:0.1
curl -s localhost:8790/healthz
```

接着建账号、签令牌、写一条记忆再召回它：见 [docs/quickstart.md](docs/quickstart.md)。同一页也讲了用 Docker Compose 从源码构建，以及用 Node 直接运行。

## 文档（英文）

- [Quickstart](docs/quickstart.md)：用 Docker 或 Node，从一台空服务器到第一次召回和 `.gmp` 导出
- [Configuration](docs/configuration.md)：环境变量与命令行参数
- [Connecting an AI](docs/connecting-ai.md)：个人访问令牌、召回与会话写入
- [API reference](core/memory/openapi.yaml)：引擎全部路由的 OpenAPI 3 描述
- [Benchmarks](docs/benchmarks.md)：在 Agent Memory Leaderboard 上的结果及其适用范围
- [Gedo Memory Pack](specs/gmp)：导出格式（规范有中文原文）

## 你的数据

- **你是数据控制者。** 你自己运行 Gedo Memory 时，数据留在你的服务器上，不受 Gedo 隐私政策约束。
- **没有遥测。** 服务不发送统计数据，也不检查更新。它只连接你配置的模型、向量与重排接口（默认是本机的 Ollama）、你让它导入的网页，以及你设置了的邮件服务。
- **给磁盘加密。** 这一版不做静态加密（`VAULT_MODE=off`）。把数据目录或数据卷放在加密磁盘上。
- **管理 API 默认关闭。** 需要设置 `GEDO_MEMORY_ADMIN_TOKEN`（至少 16 个字符），Compose 文件也只把端口绑定到 `127.0.0.1`。

## 现状

这是第一个公开版本（v0.1）。引擎与 Gedo 托管服务里运行的是同一份代码，外面这层独立服务是新写的。自动化测试在这种形态下覆盖了：JSON 文件存储、单进程，以及不配模型时完整的建号 → 写入 → 召回 → 导出 → 重启 → 删除链路。还没覆盖：Postgres 存储后端、对接真实模型的端到端运行，以及管理 API 的限流。

代码注释大多是中文。提问用中文或英文都可以。

## 参与、安全与商标

- [CONTRIBUTING.md](CONTRIBUTING.md)：怎么报告问题、提出修改
- [SECURITY.md](SECURITY.md)：怎么私下报告漏洞
- [TRADEMARKS.md](TRADEMARKS.md)：怎样使用 Gedo 的名称和标志

## 许可

引擎（`core/memory`）与内核（`core/kernel`）采用 [GNU Affero 通用公共许可证 v3.0（仅此版本）](LICENSE)。如果你把修改过的版本作为网络服务运行，AGPL 要求你向使用它的人提供源代码。如需不受这些条款约束的商业许可，请[联系我们](https://gedo.ai/support)。

Gedo Memory Pack 规范（`specs/gmp`）采用 [Apache License 2.0](specs/gmp/LICENSE)。

Copyright (c) 2026 GEDO PTE. LTD. 见 [NOTICE](NOTICE) 与 [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md)。
