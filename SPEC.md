# Ghost Launcher 仕様書

## 1. プロジェクト概要

Ghost Launcher は、**伺か/SSP ゴースト**を検出・一覧表示・検索・起動するための Windows 向けデスクトップランチャーアプリケーションである。

- **対象ユーザー**: 伺か/SSP を利用しているユーザー
- **動作環境**: Windows（WebView2 ランタイム + VC++ ランタイム + SSP 本体が必要）
  - ※ SSP自体がWindows専用であるため、本アプリのクロスプラットフォーム展開は想定せず、Windows限定とする。
- **技術構成**: Tauri 2（Rust バックエンド）+ React 19 / TypeScript フロントエンド + Fluent UI v9

---

## 2. 機能一覧

| ID   | 機能名                     | 概要                                                                                |
| ---- | -------------------------- | ----------------------------------------------------------------------------------- |
| F-01 | SSP フォルダ設定           | `ssp.exe` を含むフォルダをダイアログで選択・永続化                                  |
| F-02 | 追加フォルダ管理           | SSP 外のゴーストフォルダを追加・削除・永続化                                        |
| F-03 | ゴーストスキャン           | SSP フォルダ + 追加フォルダ内のゴーストを走査し `descript.txt` からメタデータを解析 |
| F-04 | フィンガープリント差分検知 | ディレクトリ構成・更新時刻のハッシュでスキャン結果の変化を検出                      |
| F-05 | ゴーストキャッシュ         | スキャン結果と fingerprint を SQLite に永続化して差分検知。世代数（最新 5 世代）と TTL（30 日）による寿命管理で肥大化を防止 |
| F-06 | ゴースト検索               | SQLite に対する部分一致検索（対象は §4.2 の検索用 `_lower` 列群。実行は連結生成列 `search_text` への `instr` リテラル一致・§4.3。キー入力はデバウンスで合流してから発行する） |
| F-07 | ゴースト起動               | SSP を `/g` オプション付きで起動（SSP 内: ディレクトリ名、外部: フルパス指定）      |
| F-08 | 仮想スクロール             | 80件以上で仮想化。全件数で固定スクロール空間を確保し、バッファマージ方式で先読み読込 |
| F-09 | テーマ追従                 | OS のライト/ダークテーマに自動追従（Fluent UI）                                     |
| F-10 | ウィンドウ状態保存         | `tauri-plugin-window-state` によるウィンドウ位置・サイズの永続化                    |
| F-11 | ソート順切替               | 名前順・最近起動順・起動回数順・ランダム順の切替。最近起動順・起動回数順は `ghosts` の非正規化集計列（`last_launched`/`launch_count`）を基盤とし、起動履歴の権威は `user-data.db`（永続）の `ghost_launches` が持つ |
| F-12 | ランダム起動               | 一覧から無作為に 1 体選んで起動するボタン                                           |
| F-13 | 起動履歴記録               | ゴースト起動時に ghost_identity_key と起動日時を永続記録                            |

---

## 3. アーキテクチャ

### 3.1 全体構成

```
┌───────────────────────────────────────────────────────┐
│                     Tauri Shell                        │
│  ┌──────────────────────┐  ┌────────────────────────┐ │
│  │  Rust バックエンド     │  │  React フロントエンド    │ │
│  │                      │  │                        │ │
│  │  commands/            │  │  App.tsx               │ │
│  │   ghost/             │◄─┤   hooks/               │ │
│  │     scan.rs          │  │   lib/                 │ │
│  │     fingerprint.rs   │  │   components/          │ │
│  │   ssp.rs             │  │                        │ │
│  │   locale.rs          │  │  Fluent UI v9          │ │
│  │  actor/ (DB writer)  │  │                        │ │
│  │                      │  │  @tauri-apps/api       │ │
│  └──────────┬───────────┘  └────────────────────────┘ │
│             │                                         │
│  ┌──────────▼───────────┐                             │
│  │  crates/ghost-meta/  │  ← ワークスペースクレート     │
│  │   descript / ghost   │                             │
│  │   thumbnail          │                             │
│  └──────────────────────┘                             │
│                                                       │
│  Plugins: dialog, store, window-state, sql            │
└───────────────────────────────────────────────────────┘
         │                           │
         ▼                           ▼
   ファイルシステム         ghosts.db（揮発キャッシュ）+ user-data.db（永続）
   (ghost/ ディレクトリ)   （ゴースト一覧 + fingerprint / 起動履歴）+ localStorage
```

### 3.2 バックエンド（Rust）構成

**`src-tauri/src/`（Tauri コマンド層）**

| モジュール          | 責務                                                                                     |
| ------------------- | ---------------------------------------------------------------------------------------- |
| `lib.rs`            | Tauri アプリビルダー。コマンド・プラグイン・サムネイル用プロトコルの登録。setup 内で DB アクター起動配線（`actor::bootstrap`）を実行し、失敗時は起動中止（fail-fast）。sql プラグインは bootstrap の後に setup 内で登録する（§8.1.1） |
| `actor/`            | ghosts.db/user-data.db への全書き込みを直列化する単一 writer アクター。`mod.rs`: `Job` enum（Scan/RecordLaunch/CleanupCaches/Maintenance）と受信ループ、`db_path.rs`: ghosts.db パス解決の単一権威（アクター専有可視性） |
| `cache_schema.rs`   | ghosts.db の使い捨てスキーマ管理。`CACHE_SCHEMA` が単一権威で、そのハッシュを `PRAGMA user_version` に刻み、不一致時は起動時に単一トランザクションで自動リビルドする |
| `commands/ghost/`   | ゴーストスキャン一式: 走査と型変換・差分検知（scan）・差分 delta 書込とキャッシュ寿命管理（store）・二層フィンガープリント（fingerprint）・パス正規化（path_utils）・型定義（types） |
| `commands/ssp.rs`   | SSP 連携: ゴースト起動（launch_ghost）・SSP パス検証（validate_ssp_path）                 |
| `commands/launch_history.rs` | 起動履歴記録の本体（アクター RecordLaunch ジョブから呼ばれる `record_launch_inner`）と user-data.db 管理: 履歴 INSERT ＋ ghosts 集計列 bump・キャッシュ再構築（cache miss）後の集計列 backfill・旧 ghosts.db 履歴の移送 |
| `commands/locale.rs`| ユーザー言語ファイル読込                                                                  |
| `commands/error.rs` | UI へ届くコマンドエラー `CommandError`（種別 `kind` + 引数。ts-rs で TS 型を生成）。文言は持たず、フロントエンドが種別から i18n で組み立てる（§13） |
| `local_path.rs`     | webview から受け取ったパスを、ファイルシステムに触れる前に字句で絞る判定（`is_local_drive_path`: ドライブ文字で始まる絶対パスで `..` を含まない）。UNC は存在確認だけで SMB 接続を起こすため受けない。`commands/ssp.rs`（§6.2/§6.3）と `thumbnail_protocol.rs` が使う |
| `thumbnail_protocol.rs` | サムネイル画像を webview へ渡す読み取り専用プロトコル（`thumbnail:`）。ゴーストのサムネイルとして成り立つ形のパス（`ghost_meta::is_thumbnail_candidate`）だけを返し、それ以外は 404（無いファイルと区別しない）。読む大きさに上限を設ける。Tauri の asset プロトコルは使わない（場所で絞ると junction 越しのゴーストが読めず、許可範囲を足す前にキャッシュ表示が画像を要求するため、形で絞る） |

**`crates/ghost-meta/`（ゴーストメタデータ解析クレート）**

descript.txt のパース（文字コード判定含む）・単体ゴースト読込・サムネイル解決（と、サムネイルとして成り立つ形のパスかの判定）を提供する。
ファイル構成と公開 API はクレートのソースを権威とする。

### 3.3 フロントエンド（React/TypeScript）構成

| レイヤー      | 責務                                                                                       |
| ------------- | ------------------------------------------------------------------------------------------ |
| `lib/`        | Tauri IPC ラッパー（スキャン・起動・検証・cleanup）・SQLite 読み取り専用アクセス（SQL 書込は行わず、書込は全て IPC 経由で Rust の DB アクターへ委譲）・キャッシュ判定と寿命管理・設定ストア・i18n 初期化・DB 監視ログ |
| `hooks/`      | React 状態と lib の橋渡し（設定・スキャン・検索・仮想スクロール・テーマ・シェル状態）        |
| `components/` | 表示のみ。IPC を直接呼ばず、lib / hooks 経由でデータを受け取る                              |
| `types/`      | TS 専用型（GhostView・SortOrder 等）と ts-rs 生成型（types/generated/、手書き禁止）         |

依存方向は `components → hooks → lib → IPC` の一方向。ファイル毎の関数名は列挙しない
（実装事実はコードと `src/CLAUDE.md` が権威）。

---

## 4. データモデル

### 4.1 Ghost（Rust 内部型）

| フィールド                   | 型        | 説明                                                                            |
| ---------------------------- | --------- | ------------------------------------------------------------------------------- |
| `name`                       | `String`  | `descript.txt` の `name` フィールド（未定義時はディレクトリ名にフォールバック） |
| `sakura_name`                | `String`  | `descript.txt` の `sakura.name`（\0 キャラ名）。未設定時は空文字列             |
| `kero_name`                  | `String`  | `descript.txt` の `kero.name`（\1 キャラ名）。未設定時は空文字列               |
| `craftman`                   | `String`  | `descript.txt` の `craftman`（作者名）。未設定時は空文字列                      |
| `craftmanw`                  | `String`  | `descript.txt` の `craftmanw`（作者名 URL）。未設定時は空文字列                 |
| `directory_name`             | `String`  | ゴーストのディレクトリ名                                                        |
| `path`                       | `String`  | ゴーストのフルパス                                                              |
| `source`                     | `String`  | `"ssp"`（SSP 内ゴースト）またはフォルダのフルパス（追加フォルダ）               |
| `thumbnail_path`             | `String`  | サムネイル画像のフルパス。存在しない場合は空文字列                              |
| `thumbnail_use_self_alpha`   | `bool`    | `true` = PNG アルファチャンネル透過、`false` = 左上ピクセルをキーカラーとして透過。判定は実画像の color type を優先し、アルファチャンネルを持つ（RGBA / グレースケール+アルファ）場合は descript の `seriko.use_self_alpha` 宣言に関わらず `true`。持たない場合のみ宣言に従う。加えてフロントは `false` でも左上ピクセルが不透明でなければキー色抜きを行わず native alpha を尊重する（黒消え防止の多層防御） |
| `thumbnail_kind`             | `String`  | `"surface"` / `"thumbnail"` / `""`（サムネイルなし）                            |
| `diff_fingerprint`           | `String`  | 差分更新判定用の軽量フィンガープリント（メタデータ全フィールドの SHA-256）       |

IPC を渡らない走査結果の内部表現。DB への書き込みは rusqlite がフィールド単位で行う。

### 4.2 GhostView（フロントエンド表示型）

SQLite `ghosts` テーブルからの SELECT 結果を表す型（`diff_fingerprint` 等の内部カラムは含まない）。
選択列は `src/test/fixtures/ghost-view-columns.json` を単一権威として、TS 型・SELECT 文・DB スキーマの
三者が機械照合される（TS コンパイル時検査 + vitest + cargo test）。

一覧の描画と起動に使う列だけを持つ（`name` / `craftman` / `directory_name` / `path` / `source` /
`thumbnail_path` / `thumbnail_use_self_alpha` / `thumbnail_kind` と、永続参照キー `ghost_identity_key`）。
検索用の `_lower` 列群やキャラ名（`sakura_name` / `kero_name`）・`craftmanw` は WHERE・ORDER BY が
DB 内で参照するだけで、SELECT しない。1 ページ 500 行を JSON で IPC へ載せるため、表示に使わない列は
そのまま毎ページの直列化・転送・解析のコストになる（計測は `docs/perf/` を参照）。列を足すのは UI が
読むようになったときだけにする。

### 4.3 ghosts テーブル（SQLite 揮発キャッシュ）

| カラム名                 | 型        | 説明                                                     |
| ------------------------ | --------- | -------------------------------------------------------- |
| `id`                     | `INTEGER` | PRIMARY KEY AUTOINCREMENT                                |
| `name`                   | `TEXT`    | ゴースト名                                               |
| `directory_name`         | `TEXT`    | ゴーストのディレクトリ名                                 |
| `path`                   | `TEXT`    | ゴーストのフルパス                                       |
| `source`                 | `TEXT`    | `"ssp"` またはフォルダフルパス                           |
| `name_lower`             | `TEXT`    | `name` の NFKC 正規化・小文字版（検索用）                |
| `directory_name_lower`   | `TEXT`    | `directory_name` の NFKC 正規化・小文字版（検索用）      |
| `request_key`            | `TEXT`    | SSP パスと追加フォルダからフロントエンドが生成した識別子  |
| `craftman`               | `TEXT`    | 作者名                                                   |
| `thumbnail_path`         | `TEXT`    | サムネイル画像パス                                       |
| `thumbnail_use_self_alpha` | `INTEGER` | 透過方式（1 = SelfAlpha, 0 = KeyColor）               |
| `thumbnail_kind`         | `TEXT`    | サムネイル種別（`"surface"` / `"thumbnail"` / `""`）     |
| `ghost_identity_key`     | `TEXT`    | ゴースト一意キー（差分更新用）                           |
| `row_fingerprint`        | `TEXT`    | 行レベルフィンガープリント（差分更新判定用）             |
| `sakura_name`            | `TEXT`    | \0 キャラ名                                              |
| `kero_name`              | `TEXT`    | \1 キャラ名                                              |
| `craftmanw`              | `TEXT`    | 作者名 URL                                               |
| `sakura_name_lower`      | `TEXT`    | `sakura_name` の NFKC 正規化・小文字版（検索用）         |
| `kero_name_lower`        | `TEXT`    | `kero_name` の NFKC 正規化・小文字版（検索用）           |
| `craftman_lower`         | `TEXT`    | `craftman` の NFKC 正規化・小文字版（検索用）            |
| `craftmanw_lower`        | `TEXT`    | `craftmanw` の NFKC 正規化・小文字版（検索用）           |
| `last_launched`          | `TEXT`    | 最終起動日時（非正規化集計列。`user-data.db` の `ghost_launches` から導出）|
| `launch_count`           | `INTEGER` | 起動回数（非正規化集計列。同上）                          |
| `search_text`            | `TEXT`    | 検索用 6 列（`_lower` 群）を `\x1f` 区切りで連結した**生成列**（`GENERATED ALWAYS … VIRTUAL`。導出式は `CACHE_SCHEMA` が単一権威・書込側は関与しない）。検索述語 `instr(search_text, ?)` と search_text 同乗の複合 index 群が参照する |

- `ghosts` テーブルはファイルシステム索引の揮発キャッシュであり、スキャンで完全再投入可能
- スキーマは `CACHE_SCHEMA`（使い捨てスキーマ、`src-tauri/src/cache_schema.rs`）が単一権威。スキーマ本文を変更すると、次回起動時に `ensure_cache_schema` が `PRAGMA user_version` の不一致を検知して全テーブルを自動的に作り直し、フルスキャンで再投入させる（手動でのバージョン番号管理は不要。§13 参照）
- `last_launched`/`launch_count` は `user-data.db`（永続）が権威を持つ起動履歴の導出キャッシュ。`record_launch` コマンドが起動の都度即時更新し、スキャンでのキャッシュ再構築後にバックフィルで再導出する（§4.4 参照）。`ghosts` の行削除・再投入があっても `ghost_identity_key` で再結合されるため値は失われない

### 4.4 設定ストア（settings.json）

| キー            | 型         | 説明                         |
| --------------- | ---------- | ---------------------------- |
| `ssp_path`      | `string`   | SSP インストールフォルダパス |
| `ghost_folders` | `string[]` | 追加ゴーストフォルダの配列   |

ゴーストキャッシュと fingerprint は SQLite（`ghosts.db`）に統合保存する。永続的な起動履歴は
Rust 専有の別ファイル `user-data.db` に分離されている（§4.4 の `ghost_launches` テーブルを参照）。

#### ghost_fingerprints テーブル

| カラム       | 型     | 説明                                   |
| ------------ | ------ | -------------------------------------- |
| `request_key`| `TEXT` | PRIMARY KEY。スキャン対象を識別するキー |
| `fingerprint`| `TEXT` | ディレクトリ構成のフィンガープリント     |
| `updated_at` | `TEXT` | その世代へ最後に書き込んだ日時（cache miss の書込ごとに更新。寿命管理の新しさ・TTL の基準、§8.5） |
| `parent_mtimes` | `TEXT` | 親ディレクトリ mtime のスナップショット（Layer 1 高速差分判定用、§7.4） |

#### ghost_scan_entries テーブル

Layer 2 の差分書込（delta・§7.4）で「前回の走査状態」を担う揮発キャッシュ。`ghosts` と運命共有し、
`request_key` で一括削除される（§8.1）。1 体増減時に、変化した子だけを再 parse するための土台。

| カラム               | 型     | 説明                                                             |
| -------------------- | ------ | ---------------------------------------------------------------- |
| `request_key`        | `TEXT` | スキャン対象を識別するキー（`scan_key` と複合 PRIMARY KEY）        |
| `scan_key`           | `TEXT` | 生の物理キー（`normalized_parent` + `\x1f` + 生 `directory_name`）。差分の主キー。NFKC 畳み込みを避け、物理的に別ディレクトリを別エントリに保つ |
| `token`              | `TEXT` | 変更検知シグナル（dir mtime + descript 状態/mtime。§7.1 のエントリトークン） |
| `ghost_identity_key` | `TEXT` | 畳み込み論理キー（`ghosts` の DELETE・一意性検証に使う）           |

- `WITHOUT ROWID`。`(request_key, scan_key, token, ghost_identity_key)` を単一 B-tree のカバリング構成にする
- `scan_key`（生キー）で差分し、`ghost_identity_key`（畳み込みキー）で `ghosts` を操作する二層を保つ（§7.4）

#### ghost_launches テーブル（永続・`user-data.db`）

ゴースト起動履歴の永続記録・権威データ。`ghosts.db` とは別ファイルの `user-data.db`
（Rust 専有、rusqlite 直接アクセス、`tauri-plugin-sql`/sqlx を経由しない）に住み、
ghosts.db の使い捨てスキーマ機構（`cache_schema.rs`、§13）の対象外である
（`ensure_schema` の追加式のみで運用し、自動リビルドの DROP 対象にならない）。
`ghosts` テーブルの非正規化集計列 `last_launched`/`launch_count`（§4.3）は本テーブルからの
導出キャッシュであり、`recent`/`frequency` ソート（§8.6）はその集計列を直接参照する
（cross-DB の JOIN は行わない）。

| カラム               | 型        | 説明                                             |
| -------------------- | --------- | ------------------------------------------------ |
| `id`                 | `INTEGER` | PRIMARY KEY AUTOINCREMENT（表固有の代理キー）     |
| `ghost_identity_key` | `TEXT`    | 起動されたゴーストの一意キー（`ghosts` への論理参照） |
| `launched_at`        | `TEXT`    | 起動日時（`datetime('now')`）                    |

- `ghosts.id` ではなく `ghost_identity_key` で `ghosts` 側の集計列と対応付ける（DB をまたぐため SQL の JOIN 自体は組めない。`record_launch` コマンドが両 DB を個別に UPDATE して同期する）
- `ghosts` が `DELETE FROM` で再投入されても `ghost_identity_key` は不変のため、キャッシュ再構築後のバックフィルで自動的に再結合する
- インデックス: `idx_ghost_launches_identity(ghost_identity_key)`・`idx_ghost_launches_at(launched_at DESC)`

### 4.5 永続テーブルのキー設計ルール

`ghosts` はファイルシステム索引の**揮発キャッシュ**で、スキーマ変更時に自動リビルド（§4.3）で全件削除・再投入される。一方 `ghost_launches` や将来の `favorites` 等は**永続テーブル**であり、ユーザーの蓄積データを保持する。`ghost_launches` は `ghosts.db` とは別ファイルの `user-data.db`（Rust 専有）に置かれ、`ghosts` 側は `last_launched`/`launch_count` という導出集計列（§4.3）だけを持つ。両者をまたぐ参照は以下のルールに従う。

- **`ghosts.id`（AUTOINCREMENT）を永続テーブルの外部参照に使わない**。`DELETE`/再 `INSERT` で値が変わり、参照が孤立する。10 万件規模では再投入のたびに大量の蓄積データが一瞬で無効化されうる
- **外部参照には `ghost_identity_key` を使う**。`NFKC(source) + \x1f + NFKC(directory_name)`（`source` は `"ssp"` または追加フォルダのフルパス）で構成され、`ssp_path`（`request_key`）を含まない。このため SSP パス変更やキャッシュ再投入後も参照が自動的に再結合する
- 同一ディレクトリ名のゴーストは `source` の違いで一意に区別される
- UNIQUE INDEX `idx_ghosts_request_key_identity(request_key, ghost_identity_key)` が `ghosts` 側の一意性を保証する
- 実装例: `ghost_launches.ghost_identity_key`（上記）

> マイグレーション作法（永続テーブルでは `DELETE FROM` 禁止・段階移行）は `src-tauri/CLAUDE.md` の SQLite 節を参照。

---

## 5. ゴーストディレクトリ構造

ゴーストは以下の規則に従って検出される:

```
{parent}/
  {ghost_name}/          ← ゴーストディレクトリ（directory_name）
    ghost/
      master/
        descript.txt     ← メタデータファイル
```

- **SSP 内ゴースト**: `{ssp_path}/ghost/{ghost_name}/ghost/master/descript.txt`
- **追加フォルダのゴースト**: `{additional_folder}/{ghost_name}/ghost/master/descript.txt`（UNC の追加フォルダも走査・一覧するが、起動とサムネイルの表示はドライブ文字で始まるパスに限る。§6.2）

### 5.1 descript.txt の解析（実装: `crates/ghost-meta/src/descript.rs`）

- **フォーマット**: CSV ライク（`key,value` のカンマ区切り、1行1エントリ）
- **コメント**: `//` で始まる行は無視
- **空行**: 無視
- **文字コード判定順序**:
  1. UTF-8 BOM（`0xEF 0xBB 0xBF`）→ UTF-8
  2. 先頭 4096 バイト内の `charset` フィールド → 指定コードで全体デコード
  3. フォールバック → Shift_JIS

---

## 6. Tauri コマンド仕様

### 6.1 `scan_and_store`

| 項目   | 内容                                                                                             |
| ------ | ------------------------------------------------------------------------------------------------ |
| 引数   | `ssp_path: String`, `additional_folders: Vec<String>`, `request_key: String`, `cached_fingerprint: Option<String>` |
| 戻り値 | `ScanStoreResult { cache_hit: bool, total: usize, fingerprint: String, request_key: String }`（ts-rs により TS 型を自動生成・CI で照合） |
| 処理   | SSP の `ghost/` ディレクトリと追加フォルダを走査し、ゴーストをスキャンして SQLite に直接書き込む。`cached_fingerprint` が一致すれば `cache_hit: true` を返し書き込みをスキップ。`request_key` はフロントエンド（`ghostScanUtils.ts` の `requestKeyFromSettings`）が唯一計算し値として渡す（Rust は受領値をそのまま使う） |
| ソート | 表示順はフロントエンドの SQL `ORDER BY`（§8.6）が唯一の権威。scan 結果自体は順序を持たない。追加フォルダの正規化はロケール非依存のコードポイント順 |
| エラー | `CommandError`（§13）。SSP の `ghost/` フォルダの不在・非ディレクトリ・読取不能、ゴースト identity の衝突は種別つきで返す。追加フォルダの不在・読取不能は無視して続行 |

### 6.2 `launch_ghost`

| 項目   | 内容                                                                                                                                                            |
| ------ | --------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 引数   | `ssp_path: String`, `ghost_directory_name: String`, `ghost_source: String`                                                                                      |
| 戻り値 | `()`                                                                                                                                                            |
| 処理   | `ssp.exe /g {ghost_arg}` を起動。SSP 内ゴースト（`source == "ssp"`）はディレクトリ名のみ、外部ゴーストは `{source}/{directory_name}` のフルパスを渡す           |
| 非同期 | `Command::spawn()` で起動し、プロセス終了を待たず即座に処理を返す。複数インスタンスの起動制御や重複起動防止はランチャー側で行わず、SSP 側（本体機能）に一任する |
| 検証   | `ssp_path` はドライブ文字で始まる絶対パス（`C:\…`・`\\?\C:\…`）に限る。UNC（`\\server\share`・`\\?\UNC\…`）・デバイスパス・相対パス・ドライブ相対（`C:ssp`）・`..` を含むパスは、ファイルシステムに触れる前に拒否する（乗っ取られた webview からリモート共有上の exe を起動させない。UNC は存在確認だけで SMB 接続を起こすため）。割り当て済みのネットワークドライブ（`Z:` 等）は通す。ゴースト指定（`/g` の引数）も同じ理由で、`ssp.exe` の存在確認より前に字句で絞る（`/g` はフルパスも受けるため、UNC を渡されるとリモートのゴーストの SHIORI DLL を読ませられる）: `ghost_directory_name` は単一のフォルダ名に限り、区切り文字・`.`・`..`・ドライブや UNC のプレフィックスを含むものは拒否する（外部ゴーストでも、絶対パスを結合すると `source` が丸ごと置き換わるため）。外部ゴーストの `source`（追加フォルダ）は `ssp_path` と同じ判定に通す。このため UNC の追加フォルダのゴーストは、走査・一覧には出るが起動はできない（ネットワークドライブに割り当てて追加し直せば起動できる）。字句の検証を通した後、`ssp.exe` の存在確認に続けて、指定が実在するゴーストフォルダ（SSP 内は `{ssp_path}/ghost/{directory_name}`、外部ゴーストは `{source}/{directory_name}`）を指すことを確かめる。字句の検証が見る区切り文字は ASCII の `\`・`/` だけなので、SSP が受け取った文字列の解釈（コードページ変換で別の文字が区切りや引用符に化けうる）に依らず、利用者の手元にあるゴーストしか指せないようにするため。確かめるパスは検証を通した部品だけから組むので、ドライブ文字で始まり SMB 接続は起きない |
| エラー | `CommandError`（§13）。`ssp_path` が上記の検証を通らないときは `sspPathNotLocal`、`ghost_directory_name` が単一のフォルダ名でないときは `ghostDirectoryNameInvalid`、外部ゴーストの `source` が通らないときは `ghostSourceNotLocal`、`ssp.exe` 不在時は `sspExeNotFound`、ゴーストフォルダが無いときは `ghostDirectoryNotFound`、起動失敗時は `sspLaunchFailed`       |

### 6.3 `validate_ssp_path`

| 項目   | 内容                                                         |
| ------ | ------------------------------------------------------------ |
| 引数   | `ssp_path: String`                                           |
| 戻り値 | `()`                                                         |
| 処理   | `ssp_path` を §6.2 と同じ検証（ドライブ文字で始まる絶対パスに限る）にかけてから、`{ssp_path}/ssp.exe` の存在を検証する（設定ダイアログのフォルダ選択時） |
| エラー | 検証を通らないときは `sspPathNotLocal`、`ssp.exe` 不在時は `sspExeNotFound` を `CommandError` で返す（設定画面が UI の言語の文言にして表示） |

### 6.4 `read_user_locale`

実行ファイル横の `locales/{lang}.json` を読み込む（docs/locale-customization.md 参照）。

### 6.5 `record_launch`

| 項目   | 内容                                                                                     |
| ------ | ----------------------------------------------------------------------------------------- |
| 引数   | `ghost_identity_key: String`                                                              |
| 戻り値 | `()`                                                                                      |
| 処理   | 起動履歴を記録する。DB アクターの `RecordLaunch` ジョブとして実行され、`user-data.db`（永続、権威）へ `ghost_launches` 行を INSERT した後、`ghosts.db` の該当行の `last_launched`/`launch_count`（導出集計列、§4.3）を UPDATE する。user-data 側を先に書くため、ghosts 側更新が失敗しても権威データは残り、次回のキャッシュ再構築（cache miss）後のバックフィルで整合する（cache hit 経路ではバックフィルは走らない。集計列は導出キャッシュのため、それまでのズレの実害は並び順のみ）。ghosts.db への全書き込み（scan・cleanup を含む）は単一 writer アクターが直列実行するため、cache miss スキャン終了時のバックフィル（SELECT→絶対値 UPDATE）と自動的に相互排他される（集計列の巻き戻り防止） |
| エラー | いずれかの DB への書込失敗時にエラーを返す（フロントエンドはログのみで UI をブロックしない） |

### 6.6 `cleanup_ghost_caches`

| 項目   | 内容                                                                                     |
| ------ | ----------------------------------------------------------------------------------------- |
| 引数   | `currentRequestKey: string`（→ `current_request_key`）                                    |
| 戻り値 | `number`（削除した `request_key` の世代数。JS はログにのみ使用）                          |
| 処理   | 世代超過・TTL 超過の `request_key` を `ghosts`・`ghost_fingerprints`・`ghost_scan_entries` から一括削除する寿命管理（§8.5 のポリシー）。DB アクターの `CleanupCaches` ジョブとして実行される |
| エラー | 呼び出し元（`ghostCatalogService.ts`）は fire-and-forget + catch でログのみ、UI をブロックしない |

---

## 7. フィンガープリント仕様

### 7.1 トークン構成

フィンガープリントは以下のトークン文字列の集合から計算される:

| トークン形式                                                                                           | 説明                           |
| ------------------------------------------------------------------------------------------------------ | ------------------------------ |
| `fingerprint-version\|1`                                                                               | バージョンヘッダ               |
| `parent\|{label}\|{normalized_path}\|{modified_nanos}`                                                 | 親ディレクトリの更新時刻       |
| `parent\|{label}\|{normalized_path}\|missing`                                                          | 存在しない追加フォルダ         |
| `parent\|{label}\|{normalized_path}\|not-directory`                                                    | ディレクトリでない追加フォルダ |
| `entries\|{label}\|{normalized_path}\|unreadable`                                                      | 読取不能なディレクトリ         |
| `entry\|{label}\|{normalized_path}\|{dir_name}\|{dir_modified}\|{descript_state}\|{descript_modified}` | 個別ゴーストエントリ           |

### 7.2 ハッシュ計算

1. 全トークンをソート
2. SHA-256 でトークンを順番に update（トークン間に `\n` を挿入して境界混同を防止）
3. 64桁16進数文字列（SHA-256）として出力

### 7.3 追加フォルダの正規化

- パスの `\` を `/` に統一し小文字化
- 重複排除後、正規化パスのコードポイント順でソート（順序非依存性を保証）
- `request_key` はフロントエンド（`ghostScanUtils.ts` の `requestKeyFromSettings`）が唯一計算し、`scan_and_store` に値として渡す。Rust は受領値をそのまま使う（不透明トークン）。ソートはロケール非依存のコードポイント順（`localeCompare` ではない）

### 7.4 二層フィンガープリント

`scan_and_store` はフル走査の前に軽量な事前判定を行う。

- **Layer 1（親 mtime 判定, < 1ms）**: 親ディレクトリ（SSP の `ghost/` と各追加フォルダ）の
  mtime スナップショットを `ghost_fingerprints.parent_mtimes` と比較し、一致すれば走査せず
  `cache_hit: true` を返す。NTFS では直下のエントリ追加・削除でのみ親 mtime が変化するため、
  ゴーストの増減はこの層で検出できる。既存ゴースト内の descript.txt 編集は検出できない
  （「再読込」の強制フルスキャンで対応）
- **Layer 2（フル fingerprint + 差分書込）**: §7.1〜7.2 のトークンハッシュ。Layer 1 不一致時に
  全エントリを走査して計算し、`cached_fingerprint` と一致すれば書込をスキップして `parent_mtimes`
  のみ更新する。不一致なら差分書込（delta）へ進む: 前回の走査エントリ（`ghost_scan_entries`）と
  トークンを比較し、**変化した子だけを再 parse** して `store_ghosts_delta` で UPSERT/DELETE する
  （1 体増減で 10 万体を再 parse しない）。fidelity は full を維持する（トークンは §7.1 のまま・
  descript_mtime 込み）。walk の子ディレクトリ絞り込みは find-data の file_type で行い（reparse point
  のみ `fs::metadata` へフォールバック）、10 万体規模の逐次 is_dir stat を消す。書込前に走査エントリの
  `ghost_identity_key` 一意性を検証し、NFKC 畳み込みによる別ディレクトリの衝突を loud に弾く。
  前回エントリが空の初回/移行時は、既存 ghosts のうち今回の走査に現れない identity を DELETE して
  取り残しを消す

---

## 8. キャッシュ戦略

### 8.1 キャッシュフロー

1. **refresh 開始**: `requestKey` を生成。同一 `inFlightKey` が処理中なら即リターンし重複を防ぐ
2. **キャッシュ判定**（`forceFullScan` でない場合）:
   1. SQLite に該当 `requestKey` のデータが存在するか確認（`hasGhosts`）
   2. DB にデータがあれば SQLite から fingerprint を取得（`getCachedFingerprint`）→ `cachedFingerprint` として Rust に送る
   3. DB が空なら `cachedFingerprint=null` → Rust は必ず全件を返す
3. **Rust スキャン**: `scan_and_store(requestKey, cachedFingerprint)` を実行。fingerprint 一致なら `cache_hit: true` を返し SQLite 書き込みをスキップ
4. **キャッシュヒット時**: `cache_hit=true` → 即リターン（`skipped: true`）。SQLite 更新なし
5. **キャッシュミス時**: Rust 側が走査結果を rusqlite の差分書込（delta）で直接書き込み、
   変化した子だけを再 parse して UPSERT/DELETE し、fingerprint・parent_mtimes・`ghost_scan_entries`
   を同一トランザクションで更新する（JS は Ghost 配列を受け取らない）
6. **寿命管理**: 世代超過・TTL 超過の `request_key` を `cleanup_ghost_caches` コマンド（§6.6）の invoke で削除。`ghosts`・`ghost_fingerprints`・`ghost_scan_entries` の各テーブルから一括削除

### 8.1.1 DB 初期化（`getDb` → `loadDb`）

JS は自分で接続を開かない。Rust が `sqlite:ghosts.db?mode=ro`（読み取り専用）を事前接続し（`tauri.conf.json` の `plugins.sql.preload`）、JS は `Database.get` で事前接続を取得する。PRAGMA は実行しない。

- webview の sql 権限は `sql:allow-select` だけで、`load` と `execute` は渡さない
  - `load` は「`sqlite:` 以降をデータ置き場へ push したパス」を開くため、絶対パスで任意の場所の SQLite ファイルを作成・読み書きでき、永続データの user-data.db にも届く
  - `select` も任意の文を流せるため、事前接続の側で `mode=ro` にして書き込みを止める
- sql プラグインは、アプリの setup で DB アクターの起動（データ置き場と ghosts.db の作成）の後に登録する。プラグインは登録時に事前接続を開くため、ビルダーで先に登録すると、初回起動ではまだ無い ghosts.db を開くことになる。IPC は setup が返るまで処理されないので、JS が事前接続より先に接続を取得することはない
- `busy_timeout` は設定しない。sqlx-sqlite が接続確立ごとに既定 5 秒を当てる

- `journal_mode=WAL` はファイル永続属性のため、rusqlite 書き込み接続側の設定で足りる（JS 側で再設定不要）
- `PRAGMA optimize` と条件付き VACUUM は Rust 側 DB アクターの `Job::Maintenance`（起動直後の自己投入ジョブ）へ移動済み。webview ロードも setup もブロックしない（§2.1/§5.2、失敗時はログのみで続行）

**rusqlite 書き込み接続（`configure_connection`）** は sqlx とは独立して以下の PRAGMA を設定する:

| PRAGMA | 値 | 目的 |
|--------|-----|------|
| `journal_mode` | WAL | 並行読み取り性能向上（sqlx 側の読み取りもこの WAL に乗る） |
| `busy_timeout` | 5000 | sqlx 側の既定（5 秒）と同じ |
| `journal_size_limit` | 4194304 | WAL ファイルを 4MB 以下に制限（旧 JS `loadDb` から移設） |
| `synchronous` | NORMAL | WAL モードでの書き込み高速化（キャッシュ DB のため許容） |
| `cache_size` | -65536 | 64MB ページキャッシュ（10 万行の作業セットを収容） |
| `temp_store` | MEMORY | 一時 B-tree をメモリ上に配置 |
| `mmap_size` | 134217728 | 128MB メモリマップ I/O |

**`Job::Maintenance`**（アクター起動直後の自己投入ジョブ）: `PRAGMA optimize=0x10002`（全テーブルのクエリプラン統計を更新）を実行後、未使用率 ≥ 25% かつ未使用サイズ ≥ 1MB の場合のみ `VACUUM` を実行する。失敗してもログのみで続行し、アクターや後続ジョブを阻害しない。

### 8.2 責務分離方針

- `hooks/useGhosts.ts`
  - React 状態（loading / error）と画面からの `refresh` トリガのみを担当
- `lib/ghostCatalogService.ts`
  - キャッシュ判定と scan_and_store 呼び出し（走査・書込・fingerprint 更新は Rust 側が一括実行）、寿命管理のユースケース手順を担当
- `lib/ghostDatabase.ts`
  - SQLite の読み取り（検索・件数・fingerprint 取得）と寿命管理削除の抽象化を担当

### 8.3 強制リフレッシュ

ヘッダーの「再読込」ボタンはキャッシュ検証をスキップし、即座にフルスキャンを実行する。

### 8.4 重複排除

同一 `requestKey` に対する並行スキャンリクエストは共有される（`pendingScans` Map）。

### 8.5 寿命管理

スキャン結果の書込み完了後（`cache_hit=false` 時）に、不要な `request_key` キャッシュを削除する（JS 側で fire-and-forget、失敗許容）。

| 項目                          | 仕様                                                       |
| ----------------------------- | ---------------------------------------------------------- |
| 世代保持数                    | 最新 5 世代                                                |
| TTL                           | 30 日                                                      |
| 新しさ・TTL の基準            | `ghost_fingerprints.updated_at`（その世代へ最後に書き込んだ日時）。世代の台帳は `ghost_fingerprints` で、ゴースト 0 体の世代も 1 世代として数える。cache hit（Layer 1/2）は書込を伴わないため基準を更新しない |
| 削除条件                      | 世代超過 **または** TTL 超過                               |
| `currentRequestKey` の保護    | TTL 切れでも削除対象から除外し、戻り値に必ず含める          |
| fingerprint の同期削除        | `ghost_fingerprints` テーブルからも同一 `request_key` を削除 |
| 失敗時の挙動                  | 警告ログのみ。UI への影響なし                              |

### 8.6 表示ソート

一覧の表示順は SQLite の `ORDER BY` が唯一の権威。名前順（NFKC 小文字）・最近起動順・
起動回数順（いずれも `ghosts` の非正規化集計列 `last_launched`/`launch_count` を単一 DB で
`ORDER BY` する。cross-DB JOIN は行わない）・ランダム順を提供する。集計列は `record_launch`
コマンドの即時更新と、スキャンでのキャッシュ再構築後のバックフィルで `user-data.db` の
`ghost_launches`（権威）と整合を保つ（§4.4・§6.5）。
ランダム順はセッション毎のシードで `ORDER BY (id * seed) % 素数` を固定し、仮想スクロールの
ページングとバッファマージに対して順序整合を保つ。「ランダム」再選択でシードを引き直す
（シード変更は sortEpoch として検索フックのリセット判定に配線され、全置換再取得を強制する）。

**起動後の並びの更新**: 最近起動順・起動回数順の表示中にゴーストを起動すると、並びを取り直す。
最近起動順では起動したゴーストが先頭へ上がり、起動回数順では増えた回数に応じて並びが変わる
（順位が変わらないこともある）。その手順は次のとおり。

- 起動履歴の記録（集計列の更新を含む）が成功した時点で sortEpoch を進め、並びを取り直す
- 合図は起動の成功時ではなく、記録の完了後に出す。起動の成功時に出すと、集計列が更新される前に
  一覧を読み直し、古い並びを取得するため
- 記録に失敗したときは取り直さない
- 名前順・ランダム順では取り直さない（起動で並びが変わらないため）

**並びの更新時の取り直し**: sortEpoch だけが進んだ場合（同じ集合・同じソートのまま、並び順だけが
変わった場合）は、次のように取り直す。

- 取得範囲は読込済みの範囲そのままとする（offset の窓には縮めない）
- 取り直した結果が現在の並びと同じなら、一覧を置き換えない
- 総数を保ち、COUNT を発行しない。総数は requestKey・検索クエリ・再スキャンだけで決まるため、
  ソートの切替でも COUNT を再発行しない

---

## 9. 状態遷移図

### 9.1 アプリケーション全体の状態遷移

```mermaid
stateDiagram-v2
    [*] --> SettingsLoading : アプリ起動

    SettingsLoading --> NoSspPath : SSP パス未設定
    SettingsLoading --> GhostScanFlow : SSP パス設定済み

    NoSspPath --> SettingsDialogOpen : 自動的に設定ダイアログ表示
    SettingsDialogOpen --> GhostScanFlow : SSP パス保存

    state GhostScanFlow {
        [*] --> CheckCache

        CheckCache --> ShowCachedGhosts : キャッシュあり
        CheckCache --> FullScan : キャッシュなし

        ShowCachedGhosts --> ValidateFingerprint : バックグラウンド検証
        ValidateFingerprint --> Ready : 一致（変更なし）
        ValidateFingerprint --> FullScan : 不一致（変更あり）

        FullScan --> Ready : スキャン成功
        FullScan --> ScanError : スキャン失敗

        ScanError --> FullScan : 再読込
    }

    GhostScanFlow --> Ready

    state Ready {
        [*] --> GhostListDisplayed
        GhostListDisplayed --> FilteredList : 検索入力
        FilteredList --> GhostListDisplayed : 検索クリア
    }

    Ready --> GhostScanFlow : 再読込ボタン押下
    Ready --> GhostScanFlow : 設定変更（パス/フォルダ）
    Ready --> LaunchGhost : 起動ボタン押下

    state LaunchGhost {
        [*] --> Launching
        Launching --> LaunchSuccess : SSP 起動成功
        Launching --> LaunchError : SSP 起動失敗
        LaunchSuccess --> [*]
        LaunchError --> [*]
    }

    LaunchGhost --> Ready
```

> 起動結果のフィードバック面:
> - **カード個別起動**: ボタン状態（`起動中...`）、成功時はトースト通知（`useLauncherToasts`）、失敗時はカード内 `role="alert"`（インライン・非破壊）。
> - **ランダム起動**: 成功/失敗/対象なしをトースト通知（`useLauncherToasts`）で伝え、ゴースト一覧（主要コンテンツ）を破壊しない。
>
> 補間値のエスケープ: i18next は `escapeValue: false`（React が描画時に自動エスケープするため）。ゴースト名等に含まれる `&`/`<`/`>` が二重エスケープで `&amp;` 等に化けるのを防ぐ。

### 9.2 ゴーストスキャンの詳細状態遷移

```mermaid
stateDiagram-v2
    [*] --> CheckInFlight : refresh() 呼び出し

    CheckInFlight --> [*] : 同一リクエスト処理中（スキップ）
    CheckInFlight --> CheckForceFullScan : 新規リクエスト

    CheckForceFullScan --> CheckSQLiteExists : 通常スキャン
    CheckForceFullScan --> ExecuteScan : 強制フルスキャン（cachedFingerprint=null）

    CheckSQLiteExists --> ExecuteScan : DB 空（cachedFingerprint=null）
    CheckSQLiteExists --> CheckFingerprintCache : DB にデータあり

    CheckFingerprintCache --> ExecuteScan : fingerprint なし（cachedFingerprint=null）
    CheckFingerprintCache --> ExecuteScan : fingerprint あり（cachedFingerprint=値）

    ExecuteScan --> Done : cache_hit=true（スキップ）
    ExecuteScan --> LifecycleCleanup : cache_hit=false（Rust が差分 UPSERT と fingerprint 更新まで完了）
    ExecuteScan --> HandleError : スキャン失敗

    LifecycleCleanup --> Done : 世代超過・TTL 超過キャッシュを削除

    HandleError --> Done : エラー表示

    Done --> [*]
```

### 9.3 GhostList コンポーネントの表示状態

```mermaid
stateDiagram-v2
    [*] --> Loading : loading=true

    Loading --> ErrorState : エラー発生
    Loading --> EmptyState : ゴースト 0 件
    Loading --> DisplayList : ゴースト 1 件以上

    ErrorState --> Loading : 再読込
    EmptyState --> Loading : 再読込 / 設定変更
    DisplayList --> Loading : 再読込 / 設定変更

    state DisplayList {
        [*] --> CheckThreshold
        CheckThreshold --> NormalRendering : total 80 件未満
        CheckThreshold --> VirtualizedRendering : total 80 件以上

        state VirtualizedRendering {
            [*] --> RenderVisible
            RenderVisible --> GhostCard : 読込済み範囲内
            RenderVisible --> SkeletonCard : 読込済み範囲外
            RenderVisible --> PrefetchTrigger : 読込済み範囲の端に接近
            PrefetchTrigger --> DebounceFetch : 80ms 後に fetch
            SkeletonCard --> DebounceFetch : 80ms 後に fetch
            DebounceFetch --> GhostCard : 読込完了（バッファマージ）
        }
    }
```

> **EmptyState の描き分け**: 検索クエリの有無で 2 通りに分ける。
>
> - クエリなし（ゴースト 0 体）: `list.empty`「ゴーストが見つかりません」
> - クエリあり（検索 0 件）: `list.emptySearch`「「{{query}}」に一致するゴーストがありません」＋「検索をクリア」ボタン（`list.clearSearch`。押下で検索をクリアして全件表示へ戻る）
>
> 検索の解決中（`searchLoading`）は「一致なし」を早合点して見せないよう、スピナーで待つ。

---

## 10. UI 構成

### 10.1 画面構成

```
┌──────────────────────────────────────┐
│ AppHeader                            │
│  「Ghost Launcher」  [再読込] [設定]  │
├──────────────────────────────────────┤
│ GhostContent                         │
│  ┌──────────────────────┐            │
│  │ SearchBox             │            │
│  │ [🔍 ゴースト名・作者名で検索]  │    │
│  └──────────────────────┘            │
│  「N 体のゴースト」                    │
│  ┌──────────────────────────────────┐│
│  │ GhostCard                        ││
│  │  ゴースト名        [起動]         ││
│  │  directory_name [ソースバッジ]     ││
│  ├──────────────────────────────────┤│
│  │ GhostCard                        ││
│  │  ...                             ││
│  └──────────────────────────────────┘│
└──────────────────────────────────────┘

        設定ダイアログ（モーダル）
┌──────────────────────────────────────┐
│ 設定                                  │
│  SSP フォルダ: [         ] [選択]      │
│                                      │
│  追加ゴーストフォルダ           [追加]  │
│  ┌──────────────────────────────────┐│
│  │ C:\Ghosts\Extra        [削除]    ││
│  │ D:\MyGhosts            [削除]    ││
│  └──────────────────────────────────┘│
│                             [閉じる]  │
└──────────────────────────────────────┘
```

> **Note (ウィンドウ初期表示タイミング):**
> 起動時の目障りなチラつき（デフォルト位置に表示された直後に保存された位置へジャンプする現象）を防止するため、`tauri.conf.json` では `"visible": false` を設定している。ウィンドウは表示状態・位置を復元する `tauri-plugin-window-state` の処理が完了したタイミングで自動的に可視化される。

### 10.2 レスポンシブ対応

- 最大幅: 960px（中央寄せ）
- ウィンドウ最小幅: 520px、最小高: 560px
- 600px 以下でグリッドを 1 カラムに崩す

### 10.3 テーマ

- OS の `prefers-color-scheme` に追従
- Fluent UI の `webLightTheme` / `webDarkTheme` を切り替え

### 10.4 キーボード操作

launcher の速さを支えるため、検索欄を起点にキーボードだけでゴーストを探して起動できる。

| キー | 動作 |
| ---- | ---- |
| （起動時） | 検索欄へオートフォーカス。すぐに打鍵で検索できる |
| 文字入力 | 検索。先頭候補を既定でハイライトする |
| `↑` / `↓` | 選択行を移動（`[0, 件数-1]` にクランプ）。選択行は viewport 内へスクロールする |
| `Enter` | 選択中のゴーストを起動（トースト通知）。読込済み範囲外（SkeletonCard）の行は no-op |
| `Esc` | 検索をクリア |
| `×` ボタン | 検索をクリア（`Input` の `contentAfter` スロット、`search.clear` の aria-label） |

- **有効範囲**: `↑↓` / `Enter` は検索欄がフォーカスされている間に効く。オートフォーカスにより起動直後から使え、Tab で他コントロールへ移ると効かなくなる（主要導線は検索欄起点で完結する）。**起動対象のハイライトも検索欄フォーカス中のみ表示**し、フォーカスが外れたら消す（効かない操作を予告しない）。
- **IME 対応**: 変換中（composition）の `Esc`（変換取消）・`Enter`（確定）・`↑↓`（候補移動）は検索操作に流用しない。
- **選択スクロール**: 仮想化時は選択行が DOM に無いことがあり `scrollIntoView` が使えないため、選択 index から `scrollTop` を算出して代入する（`GhostList`。行高は推定 108px）。
- **状態の所在**: 選択 index は `GhostContent` が保持し、検索クエリの変更・ソートの切替・並びの更新（§8.6 の sortEpoch）で先頭へリセットする。並びが更新されると選択 index の位置に別のゴーストが来て、Enter で意図しないゴーストを起動しかねないため。起動は共有ランチャ `useGhostLauncher`（ランダム起動と共有）経由。
- **hover と selected の区別**: hover（マウス）は「操作できる合図」で中立・一時的、selected（キーボードの起動対象）はブランド印で持続的。両者は種類が違い、ブランド印は起動対象専用。詳細は `docs/ui-guidelines.md` の「インタラクション状態」。
- **既知の制限（a11y）**: 選択ハイライトは視覚的なもので、`aria-activedescendant` 等の combobox セマンティクスは未実装。仮想化リストでは未描画行を activedescendant として参照できない制約があり、将来対応とする。

---

## 11. CI/CD

### 11.1 CI ビルド（`ci-build.yml`）

- トリガー: `main` への push・PR
- 実行環境: `windows-latest`
- ステップ: `.github/workflows/ci-build.yml` が単一権威（ここに列挙を複製しない。フロントエンド系ゲート・Rust テスト・ts-rs 生成型照合・bench ハーネスガード・clippy ガードを含む）
- 備考: E2E テストはリリースビルドと tauri-driver が必要なため CI には含まない。ローカルで手動実行する。

### 11.2 リリース（`release.yml`）

- トリガー: `v*` タグ push
- 実行環境: `windows-latest`
- ステップ: タグとアプリの版の照合（`npm run check:version -- --tag <タグ>`）→ 試験（`npm test`・`cargo test --workspace`）→ `npx tauri build --no-bundle` → ポータブル ZIP 作成 → GitHub Release 作成（自動リリースノート）。照合か試験が落ちたら公開しない
- アプリの版: `package.json`・`package-lock.json`・`src-tauri/tauri.conf.json`・`src-tauri/Cargo.toml` が同じ版を持つ（`scripts/check-version.mjs` が対象の単一権威。CI が PR ごとに一致を確かめる）。リリースの手順は `docs/development.md`

### 11.3 E2E テスト（ローカル手動実行）

| 項目         | 内容                                                                                 |
| ------------ | ------------------------------------------------------------------------------------ |
| フレームワーク | Playwright（テストランナー） + selenium-webdriver（WebDriver クライアント） + tauri-driver |
| 対象環境     | Windows ローカル。識別子を `com.ghost-launcher.e2e` に差し替えた E2E 専用ビルド（`target/e2e/`）を使い、利用者の本物の設定・DB に触れない。本番ビルドを指すと起動前に拒否する |
| 実行コマンド | `npm run e2e:setup`（初回のみ）→ `npm run e2e`（E2E 専用ビルド → テスト）。テストだけの変更は `npm run e2e:test` |
| 設定ファイル | `playwright.tauri.config.ts`（testDir: `e2e/`, testMatch: `**/*.e2e.ts`）           |
| テストファイル | `e2e/ghost-list.e2e.ts`（起動・設定・検索・スクロール）、`e2e/i18n.e2e.ts`（言語切り替え・NFKC 正規化・Shift_JIS・スキャン失敗の文言）、`e2e/security.e2e.ts`（webview の権限・CSP）、`e2e/thumbnail.e2e.ts`（サムネイルの表示と、構造外の画像を読ませないこと） |
| テストの前提 | テストごとに E2E 用のデータ置き場を消し、開始時の設定（試験用 SSP を設定した日本語の状態、または設定なしの初回起動）を書いてから起動する。試験用 SSP は実行ごとに 1 回、一時ディレクトリへ作る（本番の 1 ページ（`src/config/ghost-list.json` の `pageLimit`）を超える件数と、検索・文字コードの検証用ゴーストを含む） |
| スキップ方針 | skip しない。前提は開始時の設定と試験用 SSP で作る（環境依存の skip は、検証していないのに通ったように見えるため） |
| セレクタ方針 | 日英両言語対応（XPath で `text()='起動' or text()='Launch'` のように `or` で結合）  |

---

## 12. 設定ファイル仕様

### 12.1 永続化方法

`@tauri-apps/plugin-store` の `LazyStore` を使用。ファイルは Tauri のアプリデータディレクトリ内の `settings.json` に保存される。

### 12.2 設定保存のタイミング

- SSP パス変更: 即時 `set` + `save`。保存に失敗したら値を変えず、設定画面に知らせる
- 追加フォルダ追加/削除: 楽観的 UI 更新 → 永続化失敗時はロールバックし、設定画面に知らせる
- 追加フォルダとして登録しないもの（設定画面に理由を知らせる）
  - 登録済みのフォルダと、正規化（§7.3 と同じ `normalizePathKey`）した値が同じフォルダ
  - SSP の `ghost` フォルダ自体（SSP のゴーストとして既に一覧に入り、同じゴーストが 2 体並ぶため）

---

## 13. エラーハンドリング方針

エラー文言の定型文（スキャン失敗・起動失敗など）は、UI の言語の i18n リソースから組み立てる。

- Rust のコマンドは、利用者が対処できる失敗を、文言でなく `CommandError` の種別（`kind`）と引数（パス・OS のエラー文）で返す。フロントエンドが `error.{kind}` キーで文言にする
- 種別を持たない内部失敗（DB エラー・DB アクターの停止や panic・空の request_key 等）は、`internal` に生の詳細を載せ、定型文の「詳細」欄へそのまま出す。この詳細は翻訳しない。利用者が取れる手が無く、開発者向けの手がかりとして残すため
- 検索時の DB 読み取りの失敗は、SQL プラグインのエラー文をそのまま出す（翻訳しない）
- スキャン失敗・カード内の起動失敗・SSP フォルダの検証エラーは、捕まえた値を state に持ち、描画時に文言にする。そのため、言語を切り替えると表示中のエラーも切り替わる

| 場面                                 | 挙動                                                     |
| ------------------------------------ | -------------------------------------------------------- |
| SSP の `ghost/` フォルダ不在         | Rust 側でエラー返却 → フロントエンドでエラー表示         |
| 追加フォルダ不在・読取不能           | 無視して続行（フィンガープリントにはトークンとして記録） |
| `descript.txt` 不在                  | そのゴーストをスキップ                                   |
| `descript.txt` に `name` 未定義      | ディレクトリ名をフォールバック表示名とする               |
| `ssp.exe` 不在（カード個別起動）     | 起動時エラー表示（カード内 `role="alert"`・インライン）   |
| SSP フォルダがドライブ文字で始まらない（UNC 等） | ファイルシステムに触れる前に `sspPathNotLocal` で拒否（§6.2/§6.3）。表示は `ssp.exe` 不在と同じ経路 |
| 起動するゴーストの追加フォルダがドライブ文字で始まらない（UNC 等） | ファイルシステムに触れる前に `ghostSourceNotLocal` で拒否（§6.2）。一覧には出るが起動できず、カード内の起動失敗と同じ経路で表示 |
| 起動するゴーストのフォルダ名が単一のフォルダ名でない | ファイルシステムに触れる前に `ghostDirectoryNameInvalid` で拒否（§6.2）。正規の画面操作からは起きない |
| 起動するゴーストのフォルダが無い（一覧の表示後に消された等） | SSP を起動せず `ghostDirectoryNotFound` を返す（§6.2）。カード内の起動失敗と同じ経路で表示し、再読込を促す |
| ランダム起動の成功/失敗/対象なし     | トースト通知（成功/エラー/警告）。ゴースト一覧は破壊しない |
| スキャンエラー（キャッシュ表示済み） | キャッシュ表示を維持し、エラーを抑制                     |
| スキャンエラー（キャッシュなし）     | エラーメッセージ表示 + ゴーストリストクリア              |
| 設定保存失敗                         | 設定画面に知らせる（`role="alert"`）+ UI ロールバック    |
| キャッシュ書き込み失敗               | コンソールエラーのみ（UI 影響なし）                      |
| スキーマ世代不一致（起動時）         | `ensure_cache_schema` が `PRAGMA user_version` の不一致を検知し、単一トランザクションで ghosts.db を自動リビルド（DROP+CREATE）してから続行。対象は揮発キャッシュの ghosts.db のみで、永続データ（`user-data.db` の `ghost_launches`）は対象外のため失われない。ゴースト一覧・集計列は再スキャンで復元される（バックフィルで `last_launched`/`launch_count` を再導出） |
| 初回起動（データ置き場が未作成）     | 起動配線の最初にデータ置き場（app_config_dir）を作成してから、user-data.db と ghosts.db を開く。作成に失敗した場合（権限等）はアプリ起動自体を中止する（fail-fast） |
| ghosts.db 破損（起動時 open 不能）   | 起動時 sanitize が ghosts.db と WAL/SHM を fs 削除して 1 回だけ作り直す。`ensure_cache_schema` 自体の失敗も同じ fs 削除リトライを 1 回試行し、2 回目の失敗（disk full・権限等）はアプリ起動自体を中止する（fail-fast、§3.2 参照） |

---
