# Gedo Memory

[English](README.md) · [简体中文](README.zh-CN.md) · 日本語

Gedo Memory は、あなたの人生を覚えておくために設計された記憶層です。[Gedo](https://gedo.ai) を支える記憶エンジンを、あなた自身のマシンで動かせるサービスとしてここで公開しています。

あなたが話したことをそのまま保存し、日付と出典をたどれる事実を取り出して、接続したどの AI からも 1 つの HTTP API で想起できるようにします。記憶はオープンな形式 Gedo Memory Pack（`.gmp`）に書き出せるので、いつでも持ち出せます。

Gedo Memory は総合スコア 62.28 で AML（Agent Memory Leaderboard）第 2 期テキスト記憶トラックのクローズドソース部門の三等賞を受賞し、2026 年 12 月 5 日の中国図像図形学会（CSIG）チャレンジ決勝の会場で発表・授与されました。この結果が何を測っているかは[ベンチマーク](docs/benchmarks.md)をご覧ください。

> このページ以外のドキュメントは、現在英語のみです。

## このリポジトリの中身

| パス | 内容 | ライセンス |
|---|---|---|
| [`core/memory`](core/memory) | 記憶エンジンと単体で動く `gedo-memory` サービス | AGPL-3.0-only |
| [`core/kernel`](core/kernel) | それが動くカーネル：ストレージ、認証、モデルのルーティング、ジョブ | AGPL-3.0-only |
| [`specs/gmp`](specs/gmp) | `.gmp` 形式の仕様と JSON Schema | Apache-2.0 |

これは Gedo アプリそのものではありません。チャット、分身、実行、コネクタ、各クライアント、Gedo 世界は今回の公開に含まれません。Gedo 自体は引き続き [gedo.ai](https://gedo.ai) のホスト型サービスです。

## しくみ

- **2 つの層。** 欠損のないアーカイブ層が発言をそのまま残し、事実層が出典と時刻つきの最小単位の事実を持ちます。事実で索引を引き、原文で答えます。
- **更新しても上書きしない。** 変わった事実は 2 つの時間軸をもつ置き換えの連鎖に加わり、古い値と、それがいつ成り立たなくなったかが記録に残ります。
- **書き込みの受け入れ制御。** すべての書き込みを、出所、確信度、矛盾の有無で振り分けます。訂正、確信度の低いもの、他人に関する材料は、持ち主が確認するまで確認待ちのキューに入ります。
- **3 つの時間軸での整理：** 書き込み時、セッションの終わり、毎晩。
- **上限のある読み出し。** 想起は両方の層を対象に（ベクトル、キーワード、エンティティ、時刻、原文の各経路を Reciprocal Rank Fusion で統合）、決まった予算の中で段階的にコンテキストを組み立てます。

設計ノート [Designed to remember your life](https://gedo.ai/labs/gedo-memory-design) で、それぞれの選択とその代償を説明しています。

モデルがなくてもサービスは動きます。その場合、抽出はルールに切り替わり、埋め込みのエンドポイントがなければ想起はキーワード検索に切り替わります。モデルを設定すると、抽出と整理にはそのモデル（Anthropic、OpenAI、OpenAI 互換の任意のエンドポイント、またはローカルの Ollama）を使います。

## クイックスタート

```bash
export GEDO_MEMORY_ADMIN_TOKEN="$(openssl rand -hex 24)"
docker run -d --name gedo-memory -p 127.0.0.1:8790:8790 \
  -e GEDO_MEMORY_ADMIN_TOKEN -v gedo-memory-data:/data \
  ghcr.io/gedolabs/gedo-memory:0.1
curl -s localhost:8790/healthz
```

続いて、アカウントを作り、トークンを発行し、記憶を書き込んで想起します。手順は [docs/quickstart.md](docs/quickstart.md) をご覧ください。同じページで、Docker Compose でソースからビルドする方法と、Node で直接動かす方法も説明しています。

## ドキュメント（英語）

- [Quickstart](docs/quickstart.md)：Docker または Node で、空のサーバーから最初の想起と `.gmp` の書き出しまで
- [Configuration](docs/configuration.md)：環境変数とコマンドラインオプション
- [Connecting an AI](docs/connecting-ai.md)：個人用アクセストークン、想起、セッションの取り込み
- [API reference](core/memory/openapi.yaml)：エンジンの全ルートを記述した OpenAPI 3
- [Benchmarks](docs/benchmarks.md)：Agent Memory Leaderboard での結果と、それが示す範囲
- [Gedo Memory Pack](specs/gmp)：書き出し形式（仕様は中国語と英語）

## あなたのデータ

- **データ管理者はあなたです。** Gedo Memory を自分で動かす場合、データはあなたのサーバーにとどまり、Gedo のプライバシーポリシーの対象外です。
- **テレメトリーはありません。** サービスは利用統計を送らず、更新の確認もしません。接続するのは、設定したモデル・埋め込み・リランクのエンドポイント（既定はローカルの Ollama）、取り込みを指示したウェブページ、設定した場合のメール配信サービスだけです。
- **ディスクを暗号化してください。** このバージョンは保存データを暗号化しません（`VAULT_MODE=off`）。データディレクトリやボリュームは暗号化したディスクに置いてください。
- **管理 API は既定で無効です。** `GEDO_MEMORY_ADMIN_TOKEN`（16 文字以上）が必要で、Compose ファイルはポートを `127.0.0.1` にだけ割り当てます。

## 現状

これは最初の公開バージョン（v0.1）です。エンジンは Gedo のホスト型サービスで動いているものと同じコードで、その外側の単体サービスは新しく作りました。この形で自動テストが確認している範囲は、JSON ファイルストア、単一プロセス、そしてモデルなしでのアカウント作成 → 書き込み → 想起 → 書き出し → 再起動 → 削除の一連の流れです。まだ確認していないのは、Postgres ストレージ、実際のモデルを使ったエンドツーエンドの実行、管理 API のレート制限です。

コードのコメントの多くは中国語です。質問は英語か中国語でお願いします。

## コントリビュート、セキュリティ、商標

- [CONTRIBUTING.md](CONTRIBUTING.md)：不具合の報告と変更の提案のしかた
- [SECURITY.md](SECURITY.md)：脆弱性を非公開で報告する方法
- [TRADEMARKS.md](TRADEMARKS.md)：Gedo の名称とロゴの使い方

## ライセンス

エンジン（`core/memory`）とカーネル（`core/kernel`）は [GNU Affero General Public License v3.0 only](LICENSE) でライセンスされています。改変したバージョンをネットワークサービスとして運用する場合、AGPL により、その利用者にソースコードを提供する必要があります。これらの条件のない商用ライセンスについては[お問い合わせ](https://gedo.ai/support)ください。

Gedo Memory Pack の仕様（`specs/gmp`）は [Apache License 2.0](specs/gmp/LICENSE) でライセンスされています。

Copyright (c) 2026 GEDO PTE. LTD. 詳しくは [NOTICE](NOTICE) と [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md) をご覧ください。
