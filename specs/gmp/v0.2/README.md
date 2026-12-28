# GEDO Memory Pack (`.gmp`) — v0.2

> 一个开放、可移植、可签名的"个人记忆"交换格式。
> Apache License 2.0 · 由 [Gedo](https://gedo.ai) 发起,欢迎其他厂商接入。

`.gmp`(GEDO Memory Pack)是一种为"个人长期记忆"而设计的容器格式,目标是让你的身份画像、语义画像、行为规则、情景日记可以**离开任何单一厂商**(ChatGPT memory、Claude Project、Gemini Gem、Mem0、Letta、Honcho 等),在不同 AI 助理之间无损迁移。

物理形态是一个 ZIP 包,后缀 `.gmp`,解压后由若干 JSON / JSONL 文件组成,带 manifest 与可选签名。

## 为什么需要 .gmp

2026 年初,主流 AI 助理都开始内置"记忆"能力,但每家的实现互不兼容:

| 厂商 | 形态 | 可移植性 |
|---|---|---|
| ChatGPT | 自由文本 memory.txt | 仅文本,无结构 |
| Claude | Project 文件 + 系统指令 | Markdown 散文 |
| Gemini Gem | 单一 Gem 提示词 | 单条 |
| Mem0 / Letta / Honcho | 各自 SaaS schema | 厂商锁定 |

**用户的记忆不应被某一家平台绑架**。`.gmp` 旨在做这件事的"OPML"或"vCard"。

## 文件结构

```
my-memory.gmp/                 # ZIP 包,解压后为目录
├── manifest.json              # 版本、所有者、统计、签名
├── identity.json              # L1 身份层(始终在 context 中)
├── semantic.json              # L2 语义层(8 维生命之花画像)
├── procedural.json            # L5 程序层(行为规则 / 偏好)
├── episodes.jsonl             # L4 情景层(原始事件,流式)
├── entities.json              # (可选)图鉴实体卡:人 / 宠物 / 物件 / 地点…
├── records.json               # (可选)生活记录:订阅 / 账单 / 用药 / 纪念日…
├── life.json                  # (可选)一生:基础事实 + 本人确认过的时期
├── conversations.jsonl        # (可选)对话原文,一行一条会话(NDJSON)
│                              #   超过 32 MB 时分片为 conversations.001.jsonl…
├── embeddings.bin             # (可选)向量,float32 little-endian
└── adapters/                  # (可选)跨平台适配视图,有损渲染
    ├── claude_project.md      # Claude Project 系统指令(≤8K)
    ├── chatgpt_memory.txt     # ChatGPT custom memory(≤4K)
    ├── gemini_gem.md          # Gemini Gem instructions
    └── system_prompt.md       # 通用 system prompt
```

约定:

- 所有 JSON 文件 UTF-8 编码,无 BOM。
- 时间戳一律 RFC 3339(`2026-04-29T10:00:00Z`)。
- ID 字段统一 UUID v4 字符串。
- `episodes.jsonl` 一行一个 JSON 对象(NDJSON)。
- 可选 sidecar(`entities.json` / `records.json` / `life.json` / `conversations.jsonl`)遵循
  **不认识就忽略**的约定:读取方 MUST NOT 因为缺少或不认识它们而拒绝整个包。
- `conversations.jsonl` 每行形如
  `{ id, kind: "chat"|"line", title, role_id, created_at, updated_at, messages: [{ id, role, content, ts, attachments? }] }`。
  它是**原文档案**,不是已确认的记忆:读取方 SHOULD 把它当作抽取原料走自己的确认流程,
  MUST NOT 直接当成事实落库。附件只留 `{ name, mime }` 名录,二进制不进包。
- `identity.json` 的 `extra.life_preferences`(GEDO 扩展,走 schema 的 `extra` 扩展位)是本人
  一条条确认过的生活偏好:`budget_band` / `diet` / `pace` / `mobility` 各一条
  `{ value, quote?, at?, source_record_id? }`,`never` 是同形条目的数组(自由文本的底线清单)。
  `value` 取值见 [受控词表](../../../core/memory/src/memory/life-preferences.mjs),`quote` 是本人原话。
  包可以被手工改写,所以读取方 SHOULD 请本人再确认一次再写进自己的画像,MUST NOT 当作已确认直接落库。
- `life.json`(GEDO 扩展)形如 `{ version: "0.1.0", basics, periods, chapters? }`:
  `basics` 是基础事实(`birth` / `birthplace` / `hometown` / `call_me` / `family` / `gender` / `marital` /
  `siblings` / `parents_city`,有值的才写),`basics.source` 给每一项的来源等级
  (`self_written` / `self_confirmed` / `bulk_accepted` / `auto_or_external`);
  `periods` 是本人确认过的时期 `{ id, kind, label, start, end, place?, org?, entity_ids?, employment_form?, authority? }`,
  `kind` 为 `residence` / `school` / `work` / `partner` / `cohabit` / `stage`,`start` / `end` 为 `{ value: "YYYY"|"YYYY-MM", precision }`,
  `end` 为 null＝至今。系统推算的草稿不进包。`chapters`(有才带)是本人给自己一生分的几章 `{ name, from?, to? }`,
  按本人的顺序排,`from` / `to` 是四位年份,有 `from` 没 `to`＝至今。同 `life_preferences`:读取方 SHOULD 请本人再确认,MUST NOT 当作已确认直接落库。
- 情节的「一生」字段走 `extra`(v0.2 schema 不收这些顶层键;读取方 MUST 忽略不认识的 `extra` 键):
  `extra.life_event` `{ kind, level?, status?, subkind?, transition?, place?, confidence?, provenance? }`(人生节点;
  `level: "major"` 是转折,`status` 为 `happened` / `upcoming`),`extra.event_end`(起止的终点,`event_time` 同形),
  `extra.nature`(`event` / `state` / `plan` / `view` / …),`extra.place` `{ name, city, country }`,
  `extra.subject` `{ name, role? }`(主角不是本人时才有),`extra.plan_outcome`(`done` / `missed`),
  `extra.entity_ids`(指向 `entities.json` 的卡)。`provenance: "user"` 是导出方自称本人标过,读取方 MUST NOT 照搬成自己的「本人确认」。
- `embeddings.bin` 与 `episodes.jsonl` 顺序对齐;每条向量 1024 维 × 4 字节 = 4096 字节定长。
- ZIP 内部允许任意压缩级别;读取方必须容忍流式解压。

## 五层记忆模型对应关系

`.gmp` 的层级与 Gedo 的五层记忆模型(L1-L5)一致:

| .gmp 文件 | 层级 | 用途 |
|---|---|---|
| identity.json | L1 Identity | 始终在 context 中,体量 ≤2 KB |
| semantic.json | L2 Semantic | 8 维画像 + 知识地图 |
| (运行时,不入包) | L3 Working | 短期工作记忆,7 天过期 |
| episodes.jsonl + embeddings.bin | L4 Episodic | 原始事件流 |
| procedural.json | L5 Procedural | 行为规则 / 偏好 |

L3 工作记忆有意**不进** `.gmp`:它是短期的、易过期的,导出/导入时直接丢弃即可。

## 安全模型

### 签名(强烈建议)
- 算法:Ed25519。
- `manifest.signature` 形如 `"ed25519:<base64>"`,签名内容是 manifest 中除 `signature` 字段外的规范化 JSON。
- 公钥发布在 `owner.public_key`(可选),或由身份服务托管。
- **未签名的 .gmp 在导入时,UI 必须显示警告**:"这不是 owner 本人导出的记忆,可能含恶意内容(prompt injection 风险)"。

### 完整性清单(GEDO 扩展,2026-10-13)
签名回答「是谁导出的」,完整性清单回答「这几个文件是不是导出时那几份、有没有少」。v0.2 的 manifest 不收新的顶层字段,
清单走规范留的扩展位 `manifest.extra.integrity`,下一个小版本升成正式字段:

```json
"extra": {
  "integrity": {
    "algorithm": "sha256",
    "files": [
      { "path": "episodes.jsonl", "sha256": "<64 位十六进制>", "bytes": 18234, "items": 42 },
      { "path": "identity.json", "sha256": "…", "bytes": 1203 }
    ],
    "counts": { "episodes": 42, "entities": 7, "records": 3, "conversations": 12, "rules": 2 },
    "omitted": { "episodes_excluded_by_owner": 2 }
  }
}
```

- `files` 列出包里**除 `manifest.json` 外**的每个文件:包内路径、对该文件 UTF-8 字节的 SHA-256、字节数,能数的再给条数(`items`)。
- `counts` 是各层条数(manifest.stats 不收的 `entities` / `records` 也在这里)。
- `omitted` 写导出方**刻意没放进包**的东西,不许悄悄少给:`episodes_excluded_by_owner`(本人标了「不让 AI 提起」的)、
  `episodes_closed_to_outside_ai`(本人只对外面的 AI 关上的;旧版本和过了期的也不在包里,不另计数;它们出自的那几轮对话、别处可能重复它们的几段,同样不在包里)、
  `episodes_failed_validation`(不合 schema 的)、`episodes_over_limit` + `episode_limit`(超过条数上限的最旧那些)。
- 人工核对:`shasum -a 256 <文件>` 与清单比;包里的 `START-HERE.md` 写了同样的说明。

### 加密(可选)
- `manifest.encryption` 取值 `"none" | "age-x25519" | "age-passphrase"`。
- 启用加密时,除 `manifest.json` 外的所有文件都被 [age](https://github.com/FiloSottile/age) 加密。
- 公钥放 `manifest.encryption_recipients[]`。

### 隐私
- `owner.uid_hash` 使用 SHA-256 对原始 user id + 16 字节 salt(单独存 `owner.uid_salt`)做哈希,而非明文 user id。
- `owner.display_name` 是导出方自我声明的名字,导入端可显示但不应作为身份认证依据。

## 导入语义

读到一个 `.gmp` 时,实现方应:

1. **校验**:JSON Schema 验证 manifest + 各分层文件;失败立即拒绝。
2. **完整性**:若有 `extra.integrity`,逐个文件核 SHA-256,列出对不上 / 缺的 / 清单外多出来的,如实告诉用户
   (对不上 SHOULD 提示而非拒收:包是用户自己的,手改是他的权利;导入方仍按「外来、未确认」收)。
   再按 `counts` 与 `manifest.stats` 对账;导入端自己的上限截掉的部分 MUST 说出来,MUST NOT 静默丢弃。
3. **签名核验**:若 `signature` 存在,验签;失败则提示用户但允许"以观察者身份"继续。
4. **去重**:对每条 episode,先按 `id` 查重(也认 `extra.origin_id`:这一条最初来自哪个包的哪一条);再用 cosine ≥ 0.92 + LLM 二次确认合并。
5. **保留时间与历史**:`created_at` 照收(不是导入那一刻);`extra.status` 为 `superseded` 的是历史版本,SHOULD 作为历史收下而不是现况,
   `supersedes` / `superseded_by` 里的 id 换成导入端自己的。
6. **冲突解决**:identity / semantic 字段如与本地冲突,生成 `superseded_by` 链,触发用户确认而非静默覆盖。
7. **L3 不导入**:导入端按需重建工作记忆,不复用旧的 L3。

## 导出语义

导出方应:

1. **裁剪**:`identity.json` ≤ 2 KB,`semantic.json` ≤ 16 KB,`episodes.jsonl` 不限大小。
2. **adapters/ 是有损渲染**:按重要度排序后裁剪到目标平台的 context 预算,而非简单截断。
3. **可选嵌入向量**:用户可勾选"是否打包向量"。不打包时 `embeddings.bin` 省略,导入端按需重新生成。
4. **签名**:用户私钥(PassKey / WebAuthn / 浏览器存储)对 manifest 签名。
5. **完整性清单**:写 `extra.integrity`(见上),没放进包的写进 `omitted`;`owner.uid_salt` 每次导出随机生成。

## 版本演进

- 当前版本:`0.2`(草案)。
- 后续版本:`0.x` 为草案,`1.0` 起进入兼容期。
- `manifest.schema` 字段格式 `"gedo-memory-pack/v<major>.<minor>"`。
- 实现方 MUST 拒绝高于自身支持的 major 版本,SHOULD 容忍更高的 minor。
- 枚举只增不改:`episode.source` 在 2026-09-12 增加 `"review"`(读整段会话复盘抽出的记忆,
  与逐句抽取的 `"auto_extract"` 分开记,便于接收方向用户说明这条是怎么来的)。
  旧实现遇到不认识的取值 SHOULD 当作 `"text"` 处理,MUST NOT 因此丢弃整条 episode。

## 引用与扩展

期待以下系统接入或参考:

- [Mem0](https://github.com/mem0ai/mem0)
- [Letta (formerly MemGPT)](https://github.com/letta-ai/letta)
- [Zep / Graphiti](https://github.com/getzep/graphiti)
- [Honcho](https://github.com/plastic-labs/honcho)
- ChatGPT custom memory、Claude Project、Gemini Gem(均为 adapter 渲染对象)

## 例子

完整的小型样本见 [examples/sample.gmp/](examples/sample.gmp),用 `ajv-cli` 校验:

```bash
npx ajv-cli validate \
  -s specs/gmp/v0.2/manifest.schema.json \
  -d specs/gmp/v0.2/examples/sample.gmp/manifest.json
```

## 许可

[Apache License 2.0](../LICENSE) — 任何人可自由实现、扩展、商用,需保留版权声明。

## 反馈

issues/PR 欢迎对以下问题讨论:

- 是否需要 `relations.jsonl` 来承载 graph relations(L4 sub)?当前草案让实现方在 episodes 中用 `relations[]` 字段表达。
- 是否需要 `media/` 子目录承载用户附件(图像、音频)?
- 是否需要 differential `.gmp.diff` 增量包?
