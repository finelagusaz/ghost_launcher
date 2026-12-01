# 1 ページの投影の削減と、walk の stat の置き換えの計測（10 万体規模）

- 目的: 読み取りと再走査の経路に残っているコストを探し、効果を実測で確かめてから入れる
- 実行環境: AMD Ryzen 7 9700X / Windows 11 Pro（10.0.26300）/ `bench` プロファイル / warm cache（`baseline-100k.md` と同じ条件）

## 1. 1 ページの投影（採用）

### 見つけたこと

- 一覧は 1 ページ 500 行を `tauri-plugin-sql` の `select` で読む。plugin は行ごとに「列名→値」の map を作って JSON で IPC へ載せ、webview が解析する
- 投影は 18 列だったが、UI が読むのはそのうち 9 列（`name`・`craftman`・`directory_name`・`path`・`source`・`thumbnail_*` 3 列・`ghost_identity_key`）。検索用の `_lower` 6 列と `sakura_name`・`kero_name`・`craftmanw` は、WHERE・ORDER BY が DB 内で参照するだけだった
- 既存の `search_bench` は行から列を取り出さない（`query_map` の closure が値を読まない）ため、投影の太さが生むコストが計器に映っていなかった。そこで `page_json/name` を足した。1 ページ分の SELECT に加え、列を取り出し、行オブジェクトの配列を JSON へ直列化するまでを測る

### 実行手順

同じ作業ツリーで共有 fixture（`ghost-view-columns.json`）を 18 列と 9 列で差し替えて、交互に 2 回ずつ測った。

```bash
cargo bench --manifest-path src-tauri/Cargo.toml --features bench --bench search_bench -- 'search_n(10000|100000)/(page_json|empty_sort/name)' --noplot
```

### 結果（中央値）

| 項目 | 18 列（1 回目 / 2 回目） | 9 列（1 回目 / 2 回目） |
|---|---|---|
| 1 ページの JSON（n=100k・500 件） | 231,823 バイト | 115,880 バイト（−50%） |
| page_json/name（n=100k） | 1.401 / 1.189 ms | 0.804 / 0.718 ms |
| page_json/name（n=10k） | 1.576 / 1.606 ms | 0.808 / 0.478 ms |

- ノイズの振れ幅: 同じ列数の 2 回の差は最大で約 41%（9 列・n=10k）。それでも 18 列の速い方の回（1.189 ms）が、9 列の遅い方の回（0.808 ms）より遅く、差はノイズを超える
- 最初の計測は、止めたはずの別のベンチの実行ファイルが裏で走り続けていたため捨て、片付けてから測り直した値を載せる（捨てた回も向きと大きさは同じだった）。バックグラウンドのベンチを止めるときは、cargo の子プロセス（`*_bench-*.exe`）まで止まったかを確かめる
- この計器が測るのは Rust 側（SQLite と JSON 化）だけである。plugin の sqlx デコード、IPC の転送、webview の `JSON.parse`、バッファ（最大 2000 行）に持つオブジェクトの大きさは、バイト数に比例して減ると見込むが、この記録では測っていない
- 合成データの `path` は短く、`thumbnail_path` は空である。実データではこの 2 列が長いので、削った割合は 50% より小さく出る。削ったバイト数そのもの（約 116 KB/ページ）は、主に名前の列なので、実データでも同程度と見込む

## 2. walk の stat を GetFileAttributesExW へ置き換える（不採用）

### 仮説

再走査（Layer 2）の walk は、エントリごとに `fs::metadata` を 2 回呼ぶ（ディレクトリと descript.txt）。Windows の `fs::metadata` はハンドルを開いて情報を読み、閉じる。ハンドルを作らない `GetFileAttributesExW` に置き換えれば、walk が速くなると考えた。返す値は `fs::metadata` と一致させ、reparse point と失敗時は `fs::metadata` に任せる形で実装し、値の一致はテストで確かめた。

### 結果（main との worktree ペア・1 回目・中央値）

| 形状 | main | 置き換え後 |
|---|---|---|
| walk_full_fidelity（n=10k） | 182.7 ms | 237.2 ms |
| walk_full_fidelity（n=100k） | 2119.9 ms | 1978.4 ms |
| rescan_one_change_delta（n=10k） | 186.1 ms | 200.9 ms |
| rescan_one_change_delta（n=100k） | 2096.3 ms | 2134.5 ms |

1 回だけの計測で、差の向きが規模によって揃わなかった（n=10k では遅く、n=100k の walk では速い）。同じバイナリを 2 回測ったノイズの幅は取っていない（2 回目の前に取り下げた）が、§1 の同一条件の 2 回で約 34% の振れが出ていることからも、この差を効果と読む根拠はない。効果が認められないため取り下げた（§1 で触れた取り残しのベンチは、この表の 2 回の後に始めた 2 回目の main 側で、表の値とは重なっていない）。`GetFileAttributesExW` もカーネルの中ではファイルを開いて問い合わせるため、ユーザー空間でハンドルを作らないことの得が出なかったと見ている。walk を速くするなら、stat の回数そのものを減らす方向（例: 変更の通知を受け取る仕組み）を考える。

## 3. シェルの大きさは parse のコストを増やさない（所見のみ）

### 仮説

初回スキャン（全件 parse）では parse が `full_scan` の約 7 割を占める。サムネイル解決の `resolve_surface0` は `shell/master` を全件列挙するが、`generate_ghost_tree` のシェルはファイルが高々 1 個なので、実データ（数百枚）でのコストが計器に映っていないと考えた。

### 計測

1,000 体の全ゴーストの `shell/master` に、1x1 の実 PNG を surface0〜surface{F-1} として F 枚と、descript.txt を置いたツリーで、同じバイナリを 2 回測った（形状は計測のあと撤去した）。

| 形状 | F=1（1 回目 / 2 回目） | F=300（1 回目 / 2 回目） |
|---|---|---|
| full_scan（walk + parse） | 81.2 / 81.6 ms | 63.8 / 64.5 ms |
| walk のみ | 20.4 / 19.1 ms | 21.2 / 20.2 ms |

### 読み

300 枚のほうが遅くならない（むしろ速く出た。逆転の原因は切り分けていない。先に作った F=1 のツリーを、作成直後にウイルス対策の監視が読んでいた影響などが考えられる）。`shell/master` の列挙は parse のコストの支配項ではない。1 体あたりの parse（約 45〜60 µs）は、descript.txt・シェルの descript.txt・サムネイルの PNG を開くファイルオープンの回数で決まっていると見ている。parse を速くするなら、列挙でなく開くファイルの数を減らす方向を測る。
